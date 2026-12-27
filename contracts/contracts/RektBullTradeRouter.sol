// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/// @dev Chainlink's aggregator interface, the part used here.
interface IPriceFeed {
    function decimals() external view returns (uint8);
    function latestRoundData()
        external
        view
        returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound);
}

/// @dev Coinbase's Spend Permission Manager, the part used here (Coinbase Smart Wallet).
interface ISpendPermissionManager {
    struct SpendPermission {
        address account;
        address spender;
        address token;
        uint160 allowance;
        uint48 period;
        uint48 start;
        uint48 end;
        uint256 salt;
        bytes extraData;
    }

    /// @dev Moves `value` of the permission's token from its account to its spender (msg.sender).
    function spend(SpendPermission calldata spendPermission, uint160 value) external;
}

/**
 * @title RektBull Trade Router
 * @notice The only contract a RektBull trading permission may call. It makes
 *         one swap for the caller (the user's own account) through an allowed
 *         exchange, and enforces onchain, on every trade:
 *           - the bought tokens go to the caller, and nowhere else;
 *           - the fee is FEE_BPS (at most 1%), paid only to FEE_WALLET;
 *           - the output is no worse than the Chainlink reference price by
 *             more than MAX_SLIPPAGE_BPS, so a bad price can't move value out;
 *           - the trade fits the caller's own limits (per trade, per period,
 *             expiry), which only the caller can set. While the grant lasts,
 *             selling tokens this router bought for the caller doesn't count
 *             toward the per-trade and period limits (up to the amount
 *             bought), so they don't block an exit then. Once the grant has
 *             ended nothing trades, exits included, until the caller sets new
 *             limits (second Opus audit, TS2-7).
 *
 *         There is no owner, no admin and no upgrade path: every setting is
 *         fixed at deployment.
 *
 *         Two ways in, one set of rules:
 *           - swap(): the trading account is msg.sender, and funds are pulled
 *             only from it. Used by a MetaMask smart account (through a
 *             delegation, so msg.sender is the user's EIP-7702 account) and by
 *             a Safe (through the RektBull Safe Module).
 *           - swapWithSpendPermission(): for a Coinbase Smart Wallet. The
 *             wallet has granted this router (not RektBull) a Coinbase spend
 *             permission, and has named an operator allowed to start trades
 *             for it. The router pulls the input through the permission and
 *             sends the output back to the wallet in the same transaction.
 *         Either way, the trade's input leaves the trading account only for
 *         the fee and the exchange, the output comes back to it in the same
 *         transaction, and one account's approval or permission can never be
 *         used for another account's trade.
 */
contract RektBullTradeRouter is ReentrancyGuard {
    using SafeERC20 for IERC20;

    // ── Fixed at deployment ───────────────────────────────────────────────

    uint16 public constant MAX_FEE_BPS = 100; // 1%: the most this router can ever charge
    uint16 public constant MAX_SLIPPAGE_CAP_BPS = 500; // the widest price bound it can be deployed with
    uint256 public constant SEQUENCER_GRACE_PERIOD = 3600;
    uint256 private constant USD_DECIMALS = 8; // limits and values are in USD with 8 decimals

    address public immutable FEE_WALLET;
    uint16 public immutable FEE_BPS;
    uint16 public immutable MAX_SLIPPAGE_BPS;
    /// @notice Chainlink L2 sequencer uptime feed, or address(0) on L1.
    IPriceFeed public immutable SEQUENCER_UPTIME_FEED;
    /// @notice Coinbase's Spend Permission Manager, or address(0) where it isn't used.
    ISpendPermissionManager public immutable SPEND_PERMISSION_MANAGER;

    mapping(address => bool) public isVenue; // exchange contracts a swap may call or approve
    mapping(address => IPriceFeed) public priceFeed; // token => Chainlink TOKEN/USD feed
    mapping(address => uint256) public maxPriceAge; // token => seconds before its price is stale

    // ── Set by each user, for themselves only ─────────────────────────────

    struct Limits {
        uint128 perTradeUsd; // 8 decimals
        uint128 perPeriodUsd; // 8 decimals
        uint32 periodSeconds;
        uint64 validUntil; // unix time; 0 means off
    }

    mapping(address => Limits) public limits;
    mapping(address => uint256) public periodStartedAt;
    mapping(address => uint256) public spentThisPeriodUsd;
    /// @dev account => token => how much of it this router bought for the account under its current epoch and
    ///      hasn't sold back. Selling up to this amount is exempt from the limits. revoke(), setLimits() once the
    ///      grant has ended, and setLimits() with a lower per-trade or period limit move the account's epoch on, and
    ///      older credits stop counting (second AI audit, M-1: a stale credit could otherwise cover tokens the user
    ///      got elsewhere; second Opus audit, TS2-3). Renewing while the grant is still live, at the same or higher
    ///      limits, keeps the credits, so the positions it opened can still be closed in one sale (re-review, N-3):
    ///      credits then add up across the renewals.
    struct Credit {
        uint64 epoch;
        uint192 amount;
    }
    mapping(address => mapping(address => Credit)) internal credits;
    mapping(address => uint64) public creditEpoch;
    /// @notice The longest a grant may run (setLimits' validUntil), as the permissions themselves.
    uint256 public constant MAX_GRANT = 30 days;
    /// @notice account => who may start trades for it through swapWithSpendPermission.
    ///         Set only by the account itself; cleared by revoke().
    mapping(address => address) public operatorOf;

    struct SwapParams {
        address tokenIn;
        address tokenOut;
        uint256 amountIn; // pulled from msg.sender, fee included
        uint256 minAmountOut; // from the quote; the oracle bound applies as well
        address venue; // the contract called
        address spender; // the contract approved to take tokenIn (often the venue itself)
        bytes venueCalldata;
        uint256 deadline;
    }

    event LimitsSet(address indexed account, uint128 perTradeUsd, uint128 perPeriodUsd, uint32 periodSeconds, uint64 validUntil);
    event Revoked(address indexed account);
    event OperatorSet(address indexed account, address indexed operator);
    event Swapped(
        address indexed account,
        address indexed tokenIn,
        address indexed tokenOut,
        uint256 amountIn,
        uint256 fee,
        uint256 amountOut,
        uint256 valueUsd,
        uint256 countedUsd
    );

    error BadConfig();
    error NotAllowed();
    error LimitsOff();
    error OverTradeLimit(uint256 valueUsd, uint256 limitUsd);
    error OverPeriodLimit(uint256 spentUsd, uint256 limitUsd);
    error NoPrice(address token);
    error StalePrice(address token);
    error SequencerDown();
    error Expired();
    error BelowMinimum(uint256 amountOut, uint256 minimum);
    error VenueFailed(bytes reason);

    constructor(
        address feeWallet,
        uint16 feeBps,
        uint16 maxSlippageBps,
        address sequencerUptimeFeed,
        address spendPermissionManager,
        address[] memory venues,
        address[] memory tokens,
        address[] memory feeds,
        uint256[] memory maxAges
    ) {
        if (feeWallet == address(0) || feeBps > MAX_FEE_BPS) revert BadConfig();
        if (maxSlippageBps == 0 || maxSlippageBps > MAX_SLIPPAGE_CAP_BPS) revert BadConfig();
        if (tokens.length != feeds.length || tokens.length != maxAges.length || venues.length == 0) revert BadConfig();
        FEE_WALLET = feeWallet;
        FEE_BPS = feeBps;
        MAX_SLIPPAGE_BPS = maxSlippageBps;
        SEQUENCER_UPTIME_FEED = IPriceFeed(sequencerUptimeFeed);
        SPEND_PERMISSION_MANAGER = ISpendPermissionManager(spendPermissionManager);
        for (uint256 i; i < tokens.length; ++i) {
            if (tokens[i] == address(0) || feeds[i] == address(0) || maxAges[i] == 0) revert BadConfig();
            if (address(priceFeed[tokens[i]]) != address(0)) revert BadConfig(); // listed twice
            priceFeed[tokens[i]] = IPriceFeed(feeds[i]);
            maxPriceAge[tokens[i]] = maxAges[i];
        }
        // A venue is called with calldata the trader chooses, so it must never be a token users approve to the
        // router (second AI audit, I-2), nor the spend-permission manager, through which anyone could spend another
        // wallet's permission (re-review, I-2).
        for (uint256 i; i < venues.length; ++i) {
            if (venues[i] == address(0) || address(priceFeed[venues[i]]) != address(0) || venues[i] == spendPermissionManager) revert BadConfig();
            isVenue[venues[i]] = true;
        }
    }

    // ── The user's own limits ─────────────────────────────────────────────

    /// @notice Sets the caller's limits. A RektBull permission must not allow this method.
    function setLimits(uint128 perTradeUsd, uint128 perPeriodUsd, uint32 periodSeconds, uint64 validUntil) external {
        // Exact calldata: a call forwarded by a Safe's fallback handler carries 20 extra bytes (the original caller), so
        // a Safe that made this router its fallback handler can't be given limits by an outsider (second Opus audit,
        // TS2-5, as the Safe Module's L-2).
        if (msg.data.length != 4 + 4 * 32) revert NotAllowed();
        if (perTradeUsd == 0 || perPeriodUsd < perTradeUsd || periodSeconds == 0 || validUntil <= block.timestamp) revert BadConfig();
        if (validUntil > block.timestamp + MAX_GRANT) revert BadConfig();
        // A new grant after the last one ended (or was revoked), or lower limits: earlier sell exemptions end. A renewal
        // while it is still live, at the same or higher limits, keeps them, so credits can carry across renewals
        // (second Opus audit, TS2-3: lowering the limits otherwise kept every credit).
        Limits memory old = limits[msg.sender];
        if (old.validUntil <= block.timestamp || perTradeUsd < old.perTradeUsd || perPeriodUsd < old.perPeriodUsd) {
            creditEpoch[msg.sender] += 1;
        }
        limits[msg.sender] = Limits(perTradeUsd, perPeriodUsd, periodSeconds, validUntil);
        periodStartedAt[msg.sender] = block.timestamp;
        spentThisPeriodUsd[msg.sender] = 0;
        emit LimitsSet(msg.sender, perTradeUsd, perPeriodUsd, periodSeconds, validUntil);
    }

    /// @notice Names who may start trades for the caller through swapWithSpendPermission.
    function setOperator(address operator) external {
        if (msg.data.length != 4 + 32) revert NotAllowed(); // exact calldata, as setLimits (TS2-5)
        operatorOf[msg.sender] = operator;
        emit OperatorSet(msg.sender, operator);
    }

    /// @notice Stops all trading for the caller at once.
    function revoke() external {
        if (msg.data.length != 4) revert NotAllowed(); // exact calldata, as setLimits (TS2-5)
        delete limits[msg.sender];
        delete operatorOf[msg.sender];
        creditEpoch[msg.sender] += 1; // sell exemptions end with the grant
        emit Revoked(msg.sender);
    }

    /// @notice How much of `token` the router bought for `account` under its current epoch and hasn't sold back.
    function boughtByRouter(address account, address token) public view returns (uint256) {
        Credit memory c = credits[account][token];
        return c.epoch == creditEpoch[account] ? c.amount : 0;
    }

    // ── Prices ────────────────────────────────────────────────────────────

    /// @notice The USD value (8 decimals) of amount of token, from its Chainlink feed.
    function valueUsd(address token, uint256 amount) public view returns (uint256) {
        (uint256 price, uint8 feedDecimals) = _price(token);
        uint8 tokenDecimals = IERC20Metadata(token).decimals();
        // amount * price, scaled from (tokenDecimals + feedDecimals) to 8 decimals
        return _scale(amount * price, uint256(tokenDecimals) + feedDecimals, USD_DECIMALS);
    }

    /// @notice How much of token is worth usd (8 decimals), from its Chainlink feed.
    function amountForUsd(address token, uint256 usd) public view returns (uint256) {
        (uint256 price, uint8 feedDecimals) = _price(token);
        uint8 tokenDecimals = IERC20Metadata(token).decimals();
        // tokens = usd / price, with usd at 8 decimals and price at feedDecimals
        return usd * (10 ** (uint256(tokenDecimals) + feedDecimals)) / (price * (10 ** USD_DECIMALS));
    }

    function _price(address token) internal view returns (uint256 price, uint8 feedDecimals) {
        IPriceFeed feed = priceFeed[token];
        if (address(feed) == address(0)) revert NoPrice(token);
        _checkSequencer();
        (, int256 answer,, uint256 updatedAt,) = feed.latestRoundData();
        if (answer <= 0) revert NoPrice(token);
        if (updatedAt == 0 || block.timestamp - updatedAt > maxPriceAge[token]) revert StalePrice(token);
        return (uint256(answer), feed.decimals());
    }

    function _checkSequencer() internal view {
        if (address(SEQUENCER_UPTIME_FEED) == address(0)) return;
        (, int256 answer, uint256 startedAt,,) = SEQUENCER_UPTIME_FEED.latestRoundData();
        // 0 = up, 1 = down; prices right after a restart aren't trusted yet.
        if (answer != 0 || startedAt == 0 || block.timestamp - startedAt <= SEQUENCER_GRACE_PERIOD) revert SequencerDown();
    }

    function _scale(uint256 v, uint256 fromDecimals, uint256 toDecimals) internal pure returns (uint256) {
        if (fromDecimals == toDecimals) return v;
        if (fromDecimals > toDecimals) return v / (10 ** (fromDecimals - toDecimals));
        return v * (10 ** (toDecimals - fromDecimals));
    }

    // ── The swap ──────────────────────────────────────────────────────────

    /// @notice One swap for msg.sender, which is the trading account.
    function swap(SwapParams calldata p) external nonReentrant returns (uint256 amountOut) {
        address account = msg.sender;
        (uint256 counted, uint256 exempt) = _check(account, p);
        uint256 inBefore = IERC20(p.tokenIn).balanceOf(address(this));
        IERC20(p.tokenIn).safeTransferFrom(account, address(this), p.amountIn);
        return _trade(account, p, inBefore, counted, exempt);
    }

    /// @notice One swap for a Coinbase Smart Wallet, paid through its spend permission to this router.
    function swapWithSpendPermission(ISpendPermissionManager.SpendPermission calldata sp, SwapParams calldata p)
        external
        nonReentrant
        returns (uint256 amountOut)
    {
        address account = sp.account;
        if (address(SPEND_PERMISSION_MANAGER) == address(0)) revert NotAllowed();
        address operator = operatorOf[account];
        if (operator == address(0) || msg.sender != operator) revert NotAllowed();
        if (sp.spender != address(this) || sp.token != p.tokenIn || p.amountIn > type(uint160).max) revert NotAllowed();
        (uint256 counted, uint256 exempt) = _check(account, p);
        uint256 inBefore = IERC20(p.tokenIn).balanceOf(address(this));
        SPEND_PERMISSION_MANAGER.spend(sp, uint160(p.amountIn));
        return _trade(account, p, inBefore, counted, exempt);
    }

    /// @dev Everything checked before any funds move: deadline, venue, and the account's limits.
    function _check(address account, SwapParams calldata p) internal returns (uint256 countedUsd, uint256 exempt) {
        if (block.timestamp > p.deadline) revert Expired();
        if (!isVenue[p.venue] || !isVenue[p.spender] || p.tokenIn == p.tokenOut) revert NotAllowed();

        // The account's limits, valued at the reference price. Selling what this router
        // bought for the account is exempt, up to the amount bought; the rest counts.
        if (p.amountIn == 0) revert NotAllowed();
        uint256 bought = boughtByRouter(account, p.tokenIn);
        exempt = p.amountIn < bought ? p.amountIn : bought;
        credits[account][p.tokenIn] = Credit(creditEpoch[account], uint192(bought - exempt));
        countedUsd = exempt == p.amountIn ? 0 : valueUsd(p.tokenIn, p.amountIn - exempt);
        _spend(account, countedUsd);
    }

    /// @dev The input has arrived; take the fee, trade, check the price, pay the account.
    function _trade(address account, SwapParams calldata p, uint256 inBefore, uint256 countedUsd, uint256 exempt)
        internal returns (uint256 amountOut)
    {
        IERC20 tokenIn = IERC20(p.tokenIn);
        IERC20 tokenOut = IERC20(p.tokenOut);
        uint256 received = tokenIn.balanceOf(address(this)) - inBefore;
        uint256 fee = received * FEE_BPS / 10_000;
        if (fee > 0) tokenIn.safeTransfer(FEE_WALLET, fee);
        uint256 toTrade = received - fee;

        // Trade through the allowed venue, with an approval for exactly this trade.
        uint256 outBefore = tokenOut.balanceOf(address(this));
        tokenIn.forceApprove(p.spender, toTrade);
        (bool ok, bytes memory reason) = p.venue.call(p.venueCalldata);
        if (!ok) revert VenueFailed(reason);
        tokenIn.forceApprove(p.spender, 0);
        amountOut = tokenOut.balanceOf(address(this)) - outBefore;

        // The output must be near the reference price, and at least the quote's minimum.
        // A trade too small to have a reference value (under 1e-8 USD) has no price floor: refused (second AI audit, L-2).
        uint256 inUsd = valueUsd(p.tokenIn, toTrade);
        if (inUsd == 0) revert NotAllowed();
        uint256 fair = amountForUsd(p.tokenOut, inUsd);
        uint256 minimum = fair * (10_000 - MAX_SLIPPAGE_BPS) / 10_000;
        if (p.minAmountOut > minimum) minimum = p.minAmountOut;
        if (amountOut < minimum) revert BelowMinimum(amountOut, minimum);

        // Everything goes back to the account: the output, and any input the venue didn't use.
        // Only the part of the trade that counted toward the limits earns an exemption for selling it
        // back. Crediting the output of an exempt sale would let sell-and-buy-back loop forever,
        // each round exempt (audit finding H-1, November 2026).
        if (exempt < p.amountIn) {
            uint256 credit = boughtByRouter(account, p.tokenOut) + Math.mulDiv(amountOut, p.amountIn - exempt, p.amountIn);
            credits[account][p.tokenOut] = Credit(creditEpoch[account], uint192(credit));
        }
        tokenOut.safeTransfer(account, amountOut);
        uint256 leftover = tokenIn.balanceOf(address(this)) - inBefore;
        if (leftover > 0) tokenIn.safeTransfer(account, leftover);

        emit Swapped(account, p.tokenIn, p.tokenOut, p.amountIn, fee, amountOut, valueUsd(p.tokenIn, p.amountIn), countedUsd);
    }

    function _spend(address account, uint256 usd) internal {
        Limits memory l = limits[account];
        if (l.validUntil == 0 || block.timestamp > l.validUntil) revert LimitsOff();
        if (usd == 0) return;
        if (usd > l.perTradeUsd) revert OverTradeLimit(usd, l.perTradeUsd);
        if (block.timestamp >= periodStartedAt[account] + l.periodSeconds) {
            periodStartedAt[account] = block.timestamp;
            spentThisPeriodUsd[account] = 0;
        }
        uint256 spent = spentThisPeriodUsd[account] + usd;
        if (spent > l.perPeriodUsd) revert OverPeriodLimit(spent, l.perPeriodUsd);
        spentThisPeriodUsd[account] = spent;
    }
}
