// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {RektBullMemeHold} from "./RektBullMemeHold.sol";

interface IWrappedNativeB {
    function deposit() external payable;
    function withdraw(uint256 amount) external;
}

/// @dev four.meme's TokenManager2 (BNB Chain), the part used here. Checked on a copy of BNB Chain (docs/BUDGET_ORDERS.md).
interface IFourMemeManager {
    function buyTokenAMAP(address token, address to, uint256 funds, uint256 minAmount) external payable;
    function sellToken(uint256 origin, address token, uint256 amount, uint256 minFunds) external;
}

/// @dev A four.meme token: what it's priced in (WBNB for a coin priced in BNB).
interface IFourMemeToken {
    function quote() external view returns (address);
}

interface IV2Factory {
    function getPair(address a, address b) external view returns (address);
}

interface IV2Pair {
    function token0() external view returns (address);
    function getReserves() external view returns (uint112, uint112, uint32);
    function swap(uint256 amount0Out, uint256 amount1Out, address to, bytes calldata data) external;
}

/// @dev Virtuals' BondingV5 (Base), the part used here: a buy pulls VIRTUAL through FRouterV3 and pays the caller.
interface IVirtualsBonding {
    function buy(uint256 amountIn, address tokenAddress, uint256 amountOutMin, uint256 deadline) external payable returns (bool);
    function sell(uint256 amountIn, address tokenAddress, uint256 amountOutMin, uint256 deadline) external returns (bool);
}

/// @dev Clanker's v4 factory (Base): the public getter of deploymentInfoForToken (the struct's array is left out).
interface IClankerFactory {
    function deploymentInfoForToken(address token) external view returns (address token_, address hook, address locker);
}

/// @dev A Clanker hook: the locker Clanker's factory recorded for a pool it made (zero for any other pool on the hook,
///      including one opened with initializePoolOpen). Read on Base, 1 December 2026.
interface IClankerHook {
    function locker(bytes32 poolId) external view returns (address);
}

/// @dev Uniswap v4's PoolManager, the part used here (v4-core's IPoolManager).
interface IPoolManagerB {
    struct PoolKey {
        address currency0;
        address currency1;
        uint24 fee;
        int24 tickSpacing;
        address hooks;
    }

    struct SwapParams {
        bool zeroForOne;
        int256 amountSpecified;
        uint160 sqrtPriceLimitX96;
    }

    function unlock(bytes calldata data) external returns (bytes memory);
    function swap(PoolKey memory key, SwapParams memory params, bytes calldata hookData) external returns (int256);
    function sync(address currency) external;
    function settle() external payable returns (uint256);
    function take(address currency, address to, uint256 amount) external;
}

/**
 * @title RektBull Meme Budgets
 * @notice Automatic meme coin buys on BNB Chain and Base within a budget the user sets, with every limit enforced
 *         here, onchain: the EVM twin of the Solana order program's budgets (docs/BUDGET_ORDERS.md). The user opens a
 *         budget with their own transaction and approves this contract for its quote asset (WBNB, WETH or VIRTUAL).
 *         The budget's executor (RektBull's trade key) then chooses which coins to buy and when; this contract checks
 *         every buy against the budget:
 *           - at most `perTradeMax` a buy, `periodMax` and `maxBuys` buys in any rolling `periodSecs`, `totalMax`
 *             in all, until `validUntil` (at most 30 days after it was opened);
 *           - only a coin made by a launchpad fixed at deployment, read from that launchpad's own contracts
 *             (four.meme's token code; Virtuals' BondingV5; Clanker's factory and a reviewed hook), and only on
 *             that launchpad's own venues: four.meme's curve and its PancakeSwap v2 pool, Virtuals' curve and its
 *             Uniswap v2 pool, Clanker's Uniswap v4 pool. This contract builds every venue call itself. (On BNB
 *             Chain, VENUE_V2 checks only that four.meme lists the coin, not that it graduated: four.meme's token
 *             code keeps its pool empty until then, as read for the implementation fixed at deployment, so any
 *             implementation added later must be checked the same way.);
 *           - at a price no higher than the budget's market-cap ceiling: what left the user (the fee included),
 *             divided by the coins delivered, times the coin's supply, is at most `maxMcap`;
 *           - the coins only to the user's hold (RektBullMemeHold, a clone at an address derived from the user's
 *             address), never to an address RektBull controls.
 *         Each coin bought becomes a position. The position's executor can sell it, on the same venues, for the
 *         budget's quote asset to the user only, never for less than what those coins cost less the budget's
 *         `maxLossBps` (the exit rule), until SELL_GRACE after the budget's end or until the user ends the
 *         position; when to sell is the trade service's choice. The user withdraws any coin from
 *         their hold at any time, here or on the hold itself, and nothing RektBull does can stop that. A coin's
 *         own code still can: four.meme's sets a transfer mode before graduation, and Virtuals' token code lets its
 *         owner and its factory, before and after graduation, refuse transfers to an address (a blacklist) and tax a
 *         contract's transfers at any rate (a hold's included), so a Virtuals coin in a hold could be frozen there
 *         or taken by that tax (docs/BUDGET_ORDERS.md, "the launchpads' own controls").
 *
 *         The fee is FEE_BPS (at most 1%), paid only to FEE_WALLET, in the quote asset: on what a buy used, and on
 *         what a sale brought.
 *
 *         The worst a hacked RektBull can do with a budget is spend it, within its limits, on coins of those
 *         launchpads at prices under the ceiling, and sell positions at their floor while they may be sold (which
 *         gives away any gain above the floor).
 *
 *         There is no owner, no admin and no upgrade path: every setting is fixed at deployment.
 */
contract RektBullMemeBudgets is ReentrancyGuard {
    using SafeERC20 for IERC20;

    // ── Fixed at deployment ───────────────────────────────────────────────

    uint16 public constant MAX_FEE_BPS = 100; // 1%
    uint256 public constant MAX_BUYS = 32; // the most buys a rolling period can hold
    uint256 public constant MAX_TERM = 30 days;
    uint256 public constant MIN_PERIOD = 1 hours;
    uint256 public constant MAX_PERIOD = 7 days;
    /// @notice How long after its budget ends a position may still be sold by the executor (its exit rule), unless the
    ///         owner ends it sooner (endPosition). After that only the owner moves the coins (third AI audit L-1).
    uint256 public constant SELL_GRACE = 30 days;
    /// @notice The highest market-cap ceiling a budget may set: the ceiling check multiplies it by what was delivered.
    uint256 public constant MAX_MCAP = type(uint128).max;

    uint8 public constant VENUE_FOURMEME_CURVE = 1; // four.meme's bonding curve (BNB Chain)
    uint8 public constant VENUE_V2 = 2; // the coin's v2 pool with the quote asset: PancakeSwap (BNB Chain), Uniswap (Base)
    uint8 public constant VENUE_VIRTUALS_CURVE = 3; // Virtuals' BondingV5 curve (Base)
    uint8 public constant VENUE_CLANKER_V4 = 4; // a Clanker coin's Uniswap v4 pool with WETH (Base)

    /// @dev Clanker's pools use the dynamic-fee flag and this tick spacing (130 of the 132 pools read on Base,
    ///      29 November 2026; a pool with another tick spacing isn't supported).
    uint24 public constant CLANKER_FEE = 0x800000;
    int24 public immutable CLANKER_TICK_SPACING;
    uint160 private constant MIN_SQRT_PRICE_PLUS_ONE = 4295128740;
    uint160 private constant MAX_SQRT_PRICE_MINUS_ONE = 1461446703485210103287273052203988822378723970341;

    address public immutable FEE_WALLET;
    uint16 public immutable FEE_BPS;
    /// @notice WBNB or WETH: a quote asset, and what four.meme's curve is paid in (sent as native).
    address public immutable WRAPPED;
    address public immutable HOLD_IMPLEMENTATION;

    address public immutable FOURMEME_MANAGER; // zero where there is no four.meme
    address public immutable V2_FACTORY; // PancakeSwap v2 (BNB Chain) or Uniswap v2 (Base); zero for none
    uint16 public immutable V2_FEE_BPS; // the pool's own fee: 25 on PancakeSwap v2, 30 on Uniswap v2
    address public immutable VIRTUALS_BONDING; // zero where there is no Virtuals
    address public immutable VIRTUALS_ROUTER; // FRouterV3: approved for a Virtuals trade's input
    address public immutable VIRTUAL; // Virtuals' quote asset
    address public immutable CLANKER_FACTORY; // zero where there is no Clanker
    address public immutable POOL_MANAGER; // Uniswap v4

    /// @notice Code hashes of four.meme tokens: an EIP-1167 clone of one of the token implementations given at deployment.
    mapping(bytes32 => bool) public isFourMemeCode;
    /// @notice Clanker hooks reviewed at deployment: a Clanker coin is bought only through a pool on one of these.
    mapping(address => bool) public isClankerHook;

    struct Config {
        address feeWallet;
        uint16 feeBps;
        address wrapped;
        address fourMemeManager;
        address[] fourMemeTokenImplementations;
        address v2Factory;
        uint16 v2FeeBps;
        address virtualsBonding;
        address virtualsRouter;
        address virtualToken;
        address clankerFactory;
        address[] clankerHooks;
        int24 clankerTickSpacing;
        address poolManager;
    }

    // ── Budgets and positions ─────────────────────────────────────────────

    struct BudgetParams {
        address executor;
        address quote; // WRAPPED, or VIRTUAL where Virtuals is configured
        uint128 perTradeMax;
        uint128 periodMax;
        uint32 periodSecs;
        uint8 maxBuys;
        uint128 totalMax;
        uint256 maxMcap; // in the quote asset's smallest units, for the coin's whole supply
        uint64 validUntil;
        uint16 maxLossBps;
    }

    struct Budget {
        address owner;
        uint64 validUntil;
        uint16 maxLossBps;
        uint8 maxBuys;
        address executor;
        uint32 periodSecs;
        address quote;
        uint128 perTradeMax;
        uint128 periodMax;
        uint128 totalMax;
        uint128 totalUsed;
        uint256 maxMcap;
    }

    struct Mark {
        uint64 at;
        uint192 amount;
    }

    /// @notice A coin held in a user's hold under a budget: what it cost (the fee included) and how much there is.
    struct Position {
        uint256 budgetId;
        address executor;
        uint64 openedAt;
        uint16 maxLossBps;
        address quote;
        uint64 sellUntil; // the executor may sell until then: the budget's end plus SELL_GRACE
        uint128 cost;
        uint128 amount;
    }

    uint256 public budgetCount;
    mapping(uint256 => Budget) public budgets;
    mapping(uint256 => Mark[MAX_BUYS]) private _recent;
    mapping(address owner => mapping(address token => Position)) public positions;

    bool private _v4Swapping;

    event HoldCreated(address indexed owner, address hold);
    event BudgetOpened(
        uint256 indexed id, address indexed owner, address executor, address quote, uint256 perTradeMax, uint256 periodMax,
        uint256 periodSecs, uint256 maxBuys, uint256 totalMax, uint256 maxMcap, uint256 validUntil, uint256 maxLossBps
    );
    event BudgetCancelled(uint256 indexed id, address indexed owner);
    event BudgetBought(
        uint256 indexed id, address indexed owner, address indexed token, uint8 venue, uint256 amountIn, uint256 paid,
        uint256 fee, uint256 delivered, uint256 supply
    );
    event BudgetSold(
        address indexed owner, address indexed token, uint8 venue, uint256 sold, uint256 delivered, uint256 fee,
        uint256 cost, uint256 floor
    );
    event PositionWithdrawn(address indexed owner, address indexed token, uint256 amount);
    /// @notice A position ended without its coins moving: by its owner (endPosition), or when it gave way to a new
    ///         budget's buy (past its selling time, or its budget cancelled). The coins stay in the hold.
    event PositionEnded(address indexed owner, address indexed token);

    error BadConfig();
    error BadBudget();
    error NotOwner();
    error NotExecutor();
    error Expired();
    error NoMinimum();
    error OverTrade();
    error OverPeriod();
    error TooManyBuys();
    error OverTotal();
    error AboveMcap();
    error CoinNotAllowed();
    error VenueNotAllowed();
    error PositionElsewhere();
    error OverPosition();
    error BelowMinimum(uint256 delivered, uint256 minimum);
    error BelowFloor(uint256 delivered, uint256 floor);
    error NotAllowed();
    error SellEnded();

    constructor(Config memory c) {
        if (c.feeWallet == address(0) || c.feeBps > MAX_FEE_BPS || c.wrapped == address(0)) revert BadConfig();
        bool four = c.fourMemeManager != address(0);
        bool virtuals = c.virtualsBonding != address(0);
        bool clanker = c.clankerFactory != address(0);
        if (!four && !virtuals && !clanker) revert BadConfig();
        // A v2 pool is the venue a launchpad's coins graduate to: four.meme's or Virtuals', not both on one chain.
        if (c.v2Factory != address(0) && (four == virtuals || c.v2FeeBps == 0 || c.v2FeeBps >= 1_000)) revert BadConfig();
        if (four && c.fourMemeTokenImplementations.length == 0) revert BadConfig();
        if (virtuals && (c.virtualsRouter == address(0) || c.virtualToken == address(0) || c.virtualToken == c.wrapped)) revert BadConfig();
        if (clanker && (c.poolManager == address(0) || c.clankerHooks.length == 0 || c.clankerTickSpacing <= 0)) revert BadConfig();

        FEE_WALLET = c.feeWallet;
        FEE_BPS = c.feeBps;
        WRAPPED = c.wrapped;
        FOURMEME_MANAGER = c.fourMemeManager;
        V2_FACTORY = c.v2Factory;
        V2_FEE_BPS = c.v2FeeBps;
        VIRTUALS_BONDING = c.virtualsBonding;
        VIRTUALS_ROUTER = c.virtualsRouter;
        VIRTUAL = c.virtualToken;
        CLANKER_FACTORY = c.clankerFactory;
        CLANKER_TICK_SPACING = c.clankerTickSpacing;
        POOL_MANAGER = c.poolManager;
        for (uint256 i; i < c.fourMemeTokenImplementations.length; ++i) {
            address impl = c.fourMemeTokenImplementations[i];
            if (impl == address(0)) revert BadConfig();
            isFourMemeCode[keccak256(abi.encodePacked(hex"363d3d373d3d3d363d73", impl, hex"5af43d82803e903d91602b57fd5bf3"))] = true;
        }
        for (uint256 i; i < c.clankerHooks.length; ++i) {
            if (c.clankerHooks[i] == address(0)) revert BadConfig();
            isClankerHook[c.clankerHooks[i]] = true;
        }
        HOLD_IMPLEMENTATION = address(new RektBullMemeHold());
    }

    /// @dev Native coin arrives from the wrapped native contract (unwrapping) and from four.meme (a sale, a refund).
    receive() external payable {}

    // ── Views ─────────────────────────────────────────────────────────────

    /// @notice The user's hold: a clone of RektBullMemeHold whose code names the user, at an address only they derive.
    function holdOf(address owner) public view returns (address) {
        return Clones.predictDeterministicAddressWithImmutableArgs(HOLD_IMPLEMENTATION, abi.encodePacked(owner), bytes32(0));
    }

    /// @notice A budget's recent buys (the rolling period is measured over these).
    function recentOf(uint256 id) external view returns (Mark[MAX_BUYS] memory) {
        return _recent[id];
    }

    // ── The user's own controls ───────────────────────────────────────────

    /// @notice Opens a budget for the caller (creating their hold the first time). The caller also approves this
    ///         contract for the quote asset; only buys within this budget's limits can use that approval.
    function openBudget(BudgetParams calldata p) external nonReentrant returns (uint256 id) {
        if (p.executor == address(0) || p.executor == msg.sender) revert BadBudget();
        if (p.quote != WRAPPED && (VIRTUAL == address(0) || p.quote != VIRTUAL)) revert BadBudget();
        if (p.perTradeMax == 0 || p.perTradeMax > p.periodMax || p.periodMax > p.totalMax) revert BadBudget();
        if (p.periodSecs < MIN_PERIOD || p.periodSecs > MAX_PERIOD) revert BadBudget();
        if (p.maxBuys == 0 || p.maxBuys > MAX_BUYS) revert BadBudget();
        // A budget with no price ceiling could buy at any price.
        if (p.maxMcap == 0) revert NoMinimum();
        if (p.maxMcap > MAX_MCAP) revert BadBudget(); // "no ceiling" must still be a number the check can multiply
        if (p.validUntil <= block.timestamp || p.validUntil > block.timestamp + MAX_TERM) revert BadBudget();
        if (p.maxLossBps > 10_000) revert BadBudget();

        address hold = holdOf(msg.sender);
        if (hold.code.length == 0) {
            Clones.cloneDeterministicWithImmutableArgs(HOLD_IMPLEMENTATION, abi.encodePacked(msg.sender), bytes32(0));
            emit HoldCreated(msg.sender, hold);
        }
        id = ++budgetCount;
        budgets[id] = Budget({
            owner: msg.sender,
            validUntil: p.validUntil,
            maxLossBps: p.maxLossBps,
            maxBuys: p.maxBuys,
            executor: p.executor,
            periodSecs: p.periodSecs,
            quote: p.quote,
            perTradeMax: p.perTradeMax,
            periodMax: p.periodMax,
            totalMax: p.totalMax,
            totalUsed: 0,
            maxMcap: p.maxMcap
        });
        emit BudgetOpened(
            id, msg.sender, p.executor, p.quote, p.perTradeMax, p.periodMax, p.periodSecs, p.maxBuys, p.totalMax, p.maxMcap,
            p.validUntil, p.maxLossBps
        );
    }

    /// @notice Cancels one of the caller's budgets: no more buys. Its positions still sell by their exit rule until
    ///         SELL_GRACE after the budget's end, unless the caller ends them (endPosition) or withdraws them.
    ///         (Revoking the quote asset's approval stops every budget's buys at once.)
    function cancelBudget(uint256 id) external nonReentrant {
        if (budgets[id].owner != msg.sender) revert NotOwner();
        delete budgets[id];
        delete _recent[id];
        emit BudgetCancelled(id, msg.sender);
    }

    /// @notice Ends the caller's position in `token` without moving the coins: the executor can't sell them any more,
    ///         and they stay in the hold, the caller's to withdraw at any time the coin allows the transfer (a
    ///         Virtuals coin whose owner blacklisted the caller doesn't: see the header). Only the owner, at any time.
    function endPosition(address token) external nonReentrant {
        if (positions[msg.sender][token].budgetId == 0) revert OverPosition();
        delete positions[msg.sender][token];
        emit PositionEnded(msg.sender, token);
    }

    /// @notice Withdraws everything the caller's hold has of `token` to the caller, closing its position if there
    ///         is one. Only the owner, at any time: no budget, executor or pause can stop it, only the coin's own
    ///         code (see the header). (The hold's own `send` does the same without this contract.)
    function withdraw(address token) external nonReentrant {
        address hold = holdOf(msg.sender);
        uint256 amount = hold.code.length == 0 ? 0 : IERC20(token).balanceOf(hold);
        if (amount > 0) RektBullMemeHold(hold).send(token, msg.sender, amount);
        delete positions[msg.sender][token];
        emit PositionWithdrawn(msg.sender, token, amount);
    }

    // ── The executor's buys and sales ─────────────────────────────────────

    /// @notice The budget's executor buys `token` on `venue` with `amountIn` of the owner's quote asset (the fee
    ///         included), at least `minOut` of it to the owner's hold, within every limit of the budget. Returns the
    ///         coins delivered (so the service can price a buy by simulating it).
    function buy(uint256 id, address token, uint8 venue, uint256 amountIn, uint256 minOut)
        external
        nonReentrant
        returns (uint256 delivered)
    {
        Budget storage b = budgets[id];
        if (b.owner == address(0)) revert BadBudget();
        if (msg.sender != b.executor) revert NotExecutor();
        if (block.timestamp > b.validUntil) revert Expired();
        if (amountIn == 0 || amountIn > b.perTradeMax) revert OverTrade();
        if (minOut == 0) revert NoMinimum();
        uint256 total = uint256(b.totalUsed) + amountIn;
        if (total > b.totalMax) revert OverTotal();
        uint256 slot = _windowSlot(id, b, amountIn);
        address owner = b.owner;
        address quote = b.quote;
        uint256 supply = _checkCoin(venue, quote, token);

        Position storage p = positions[owner][token];
        address hold = holdOf(owner);
        uint256 heldBefore = IERC20(token).balanceOf(hold);
        if (p.budgetId != 0) {
            _sync(p, heldBefore);
            // Emptied straight from the hold, past its selling time, or its budget cancelled: the position is gone, and any of the owner's
            // budgets may buy the coin (third AI audit I-1). Coins left in the hold stay the owner's to withdraw.
            if (p.amount == 0 || block.timestamp > p.sellUntil || budgets[p.budgetId].owner == address(0)) {
                delete positions[owner][token];
                emit PositionEnded(owner, token); // its coins stay in the hold, outside any position (re-review, RR-1)
            }
        }
        bool fresh = p.budgetId == 0;
        if (!fresh && p.budgetId != id) revert PositionElsewhere();

        // The input, from the owner only.
        uint256 quoteBefore = IERC20(quote).balanceOf(address(this));
        IERC20(quote).safeTransferFrom(owner, address(this), amountIn);
        if (IERC20(quote).balanceOf(address(this)) - quoteBefore != amountIn) revert NotAllowed();
        uint256 feeReserved = amountIn * FEE_BPS / 10_000;
        uint256 toTrade = amountIn - feeReserved;

        _buyOn(venue, quote, token, toTrade, minOut, hold);

        // The fee, on what the venue used; what it didn't use goes back to the owner.
        uint256 left = IERC20(quote).balanceOf(address(this)) - quoteBefore;
        uint256 unused = left > feeReserved ? left - feeReserved : 0;
        uint256 fee = unused == 0 ? feeReserved : Math.min((toTrade - unused) * FEE_BPS / (10_000 - FEE_BPS), feeReserved);
        if (fee > 0) IERC20(quote).safeTransfer(FEE_WALLET, fee);
        uint256 refund = left - fee;
        if (refund > 0) IERC20(quote).safeTransfer(owner, refund);
        uint256 paid = amountIn - refund;

        delivered = IERC20(token).balanceOf(hold) - heldBefore;
        if (delivered == 0 || delivered < minOut) revert BelowMinimum(delivered, minOut);
        // The price ceiling, on what was paid and delivered: paid / delivered * supply <= maxMcap.
        if (paid * supply > b.maxMcap * delivered) revert AboveMcap();

        b.totalUsed = uint128(total);
        _recent[id][slot] = Mark({at: uint64(block.timestamp), amount: uint192(amountIn)});
        if (fresh) {
            p.budgetId = id;
            p.openedAt = uint64(block.timestamp);
            p.quote = quote;
        }
        p.executor = b.executor;
        p.maxLossBps = b.maxLossBps;
        p.sellUntil = SafeCast.toUint64(uint256(b.validUntil) + SELL_GRACE);
        p.cost = SafeCast.toUint128(uint256(p.cost) + paid);
        p.amount = SafeCast.toUint128(uint256(p.amount) + delivered);
        _returnStrayNative(owner);
        emit BudgetBought(id, owner, token, venue, amountIn, paid, fee, delivered, supply);
    }

    /// @notice The position's executor sells `amount` of the owner's `token` from their hold on `venue`, for the
    ///         quote asset to the owner only (at least `minOut`, after the fee), and never for less than those coins'
    ///         cost less the budget's maxLossBps. The budget may be cancelled or expired: positions still sell, until
    ///         the position's sellUntil (the budget's end plus SELL_GRACE) or the owner ends the position.
    ///         Returns what reached the owner.
    function sell(address owner, address token, uint8 venue, uint256 amount, uint256 minOut)
        external
        nonReentrant
        returns (uint256 delivered)
    {
        Position storage p = positions[owner][token];
        if (p.budgetId == 0) revert OverPosition();
        if (msg.sender != p.executor) revert NotExecutor();
        if (block.timestamp > p.sellUntil) revert SellEnded();
        if (minOut == 0) revert NoMinimum();
        address quote = p.quote;
        _checkCoin(venue, quote, token);
        address hold = holdOf(owner);
        uint256 held = IERC20(token).balanceOf(hold);
        _sync(p, held);
        if (amount == 0 || amount > p.amount) revert OverPosition();

        uint256 tokenBefore = IERC20(token).balanceOf(address(this));
        RektBullMemeHold(hold).send(token, address(this), amount);
        uint256 received = IERC20(token).balanceOf(address(this)) - tokenBefore;
        uint256 quoteBefore = IERC20(quote).balanceOf(address(this));

        _sellOn(venue, quote, token, received);

        // Whatever the venue didn't take goes back to the hold.
        uint256 leftover = IERC20(token).balanceOf(address(this)) - tokenBefore;
        if (leftover > 0) IERC20(token).safeTransfer(hold, leftover);
        uint256 sold = held - IERC20(token).balanceOf(hold);
        if (sold == 0 || sold > amount) revert OverPosition();

        uint256 out = IERC20(quote).balanceOf(address(this)) - quoteBefore;
        uint256 fee = out * FEE_BPS / 10_000;
        if (fee > 0) IERC20(quote).safeTransfer(FEE_WALLET, fee);
        delivered = out - fee;
        uint256 ownerBefore = IERC20(quote).balanceOf(owner);
        if (delivered > 0) IERC20(quote).safeTransfer(owner, delivered);
        delivered = IERC20(quote).balanceOf(owner) - ownerBefore;

        // The exit rule: what reached the owner is at least what those coins cost, less maxLossBps.
        uint256 costShare = Math.mulDiv(p.cost, sold, p.amount);
        uint256 floor = Math.mulDiv(costShare, 10_000 - p.maxLossBps, 10_000, Math.Rounding.Ceil);
        if (delivered < floor) revert BelowFloor(delivered, floor);
        if (delivered < minOut) revert BelowMinimum(delivered, minOut);

        if (sold == p.amount) {
            delete positions[owner][token];
        } else {
            p.amount -= SafeCast.toUint128(sold);
            p.cost -= SafeCast.toUint128(costShare);
        }
        _returnStrayNative(owner);
        emit BudgetSold(owner, token, venue, sold, delivered, fee, costShare, floor);
    }

    // ── Checks ────────────────────────────────────────────────────────────

    /// @dev The rolling period: the buys in the last periodSecs, their count and amount, and a free slot for this one.
    function _windowSlot(uint256 id, Budget storage b, uint256 amount) internal view returns (uint256 slot) {
        uint256 since = block.timestamp > b.periodSecs ? block.timestamp - b.periodSecs : 0;
        uint256 used = 0;
        uint256 count = 0;
        slot = type(uint256).max;
        Mark[MAX_BUYS] storage r = _recent[id];
        for (uint256 i; i < MAX_BUYS; ++i) {
            Mark memory m = r[i];
            if (m.amount > 0 && m.at >= since) {
                used += m.amount;
                ++count;
            } else if (slot == type(uint256).max) {
                slot = i;
            }
        }
        if (count >= b.maxBuys) revert TooManyBuys();
        if (used + amount > b.periodMax) revert OverPeriod();
        if (slot == type(uint256).max) revert TooManyBuys();
    }

    /// @dev A coin this budget may trade on `venue`, read from the launchpad's own contracts; returns its supply.
    function _checkCoin(uint8 venue, address quote, address token) internal view returns (uint256) {
        if (
            token == address(0) || token == quote || token == WRAPPED || token == VIRTUAL || token == FOURMEME_MANAGER
                || token == V2_FACTORY || token == VIRTUALS_BONDING || token == VIRTUALS_ROUTER || token == CLANKER_FACTORY
                || token == POOL_MANAGER || token == HOLD_IMPLEMENTATION || token.code.length == 0
        ) revert CoinNotAllowed();
        if (venue == VENUE_FOURMEME_CURVE) {
            if (FOURMEME_MANAGER == address(0)) revert VenueNotAllowed();
            if (quote != WRAPPED || !_isFourMeme(token)) revert CoinNotAllowed();
        } else if (venue == VENUE_V2) {
            if (V2_FACTORY == address(0)) revert VenueNotAllowed();
            if (FOURMEME_MANAGER != address(0)) {
                if (quote != WRAPPED || !_isFourMeme(token)) revert CoinNotAllowed();
            } else {
                (, bool onUniswap) = _virtualsState(token);
                if (quote != VIRTUAL || !onUniswap) revert CoinNotAllowed();
            }
        } else if (venue == VENUE_VIRTUALS_CURVE) {
            if (VIRTUALS_BONDING == address(0)) revert VenueNotAllowed();
            (bool onCurve,) = _virtualsState(token);
            if (quote != VIRTUAL || !onCurve) revert CoinNotAllowed();
        } else if (venue == VENUE_CLANKER_V4) {
            if (CLANKER_FACTORY == address(0)) revert VenueNotAllowed();
            if (quote != WRAPPED) revert CoinNotAllowed();
            _clankerKey(token);
        } else {
            revert VenueNotAllowed();
        }
        return IERC20(token).totalSupply();
    }

    /// @dev A four.meme token priced in BNB: one four.meme's TokenManager2 lists as its own (`_tokenInfos(token).base`
    ///      is the token itself; zero for a coin it never made, such as a stranger's clone of its token code: second
    ///      AI audit M-1), an EIP-1167 clone of a token implementation fixed at deployment, whose quote is WBNB.
    function _isFourMeme(address token) internal view returns (bool) {
        if (!isFourMemeCode[token.codehash]) return false;
        (bool ok, bytes memory out) = FOURMEME_MANAGER.staticcall(abi.encodeWithSignature("_tokenInfos(address)", token));
        if (!ok || out.length < 32 || abi.decode(out, (address)) != token) return false;
        try IFourMemeToken(token).quote() returns (address q) {
            return q == WRAPPED;
        } catch {
            return false;
        }
    }

    /// @dev Whether Virtuals' BondingV5 lists `token` as its own, on its curve or graduated to Uniswap. Read from
    ///      tokenInfo's head: word 1 is the token, 11 `trading`, 12 `tradingOnUniswap` (checked on Base).
    function _virtualsState(address token) internal view returns (bool onCurve, bool onUniswap) {
        if (VIRTUALS_BONDING == address(0)) return (false, false);
        (bool ok, bytes memory out) = VIRTUALS_BONDING.staticcall(abi.encodeWithSignature("tokenInfo(address)", token));
        if (!ok || out.length < 13 * 32) return (false, false);
        address listed;
        uint256 trading;
        uint256 uniswap;
        // Memory-safe (0.8.39's via-IR build needs the mark to fit its stack): it only reads words 1, 11 and 12 of a
        // return buffer whose length was checked above, and writes nothing.
        assembly ("memory-safe") {
            listed := mload(add(out, 64)) // word 1
            trading := mload(add(out, 384)) // word 11
            uniswap := mload(add(out, 416)) // word 12
        }
        if (listed != token) return (false, false);
        return (trading == 1 && uniswap == 0, uniswap == 1);
    }

    /// @dev A Clanker coin's own v4 pool with WETH: Clanker's factory lists the coin, through a hook reviewed at
    ///      deployment, and the hook records Clanker's locker for this very pool, so it is the pool Clanker's factory
    ///      made, never one anyone opened on the hook at their own price (third AI audit M-2).
    function _clankerKey(address token) internal view returns (IPoolManagerB.PoolKey memory key) {
        (address listed, address hook, address locker) = IClankerFactory(CLANKER_FACTORY).deploymentInfoForToken(token);
        if (listed != token || !isClankerHook[hook] || locker == address(0)) revert CoinNotAllowed();
        (address c0, address c1) = token < WRAPPED ? (token, WRAPPED) : (WRAPPED, token);
        key = IPoolManagerB.PoolKey(c0, c1, CLANKER_FEE, CLANKER_TICK_SPACING, hook);
        if (IClankerHook(hook).locker(keccak256(abi.encode(key))) != locker) revert CoinNotAllowed();
    }

    /// @dev Brings a position in line with its hold, when the owner took coins out through the hold directly.
    function _sync(Position storage p, uint256 held) internal {
        if (held < p.amount) {
            p.cost = SafeCast.toUint128(Math.mulDiv(p.cost, held, p.amount));
            p.amount = SafeCast.toUint128(held);
        }
    }

    // ── Venues: every call is built here ──────────────────────────────────

    function _buyOn(uint8 venue, address quote, address token, uint256 toTrade, uint256 minOut, address hold) internal {
        if (venue == VENUE_FOURMEME_CURVE) {
            IWrappedNativeB(WRAPPED).withdraw(toTrade);
            uint256 nativeBefore = address(this).balance - toTrade;
            IFourMemeManager(FOURMEME_MANAGER).buyTokenAMAP{value: toTrade}(token, hold, toTrade, minOut);
            uint256 back = address(this).balance - nativeBefore;
            if (back > 0) IWrappedNativeB(WRAPPED).deposit{value: back}();
        } else if (venue == VENUE_V2) {
            address pair = _pair(token, quote);
            IERC20(quote).safeTransfer(pair, toTrade);
            _v2Swap(pair, quote, hold);
        } else if (venue == VENUE_VIRTUALS_CURVE) {
            uint256 tokenBefore = IERC20(token).balanceOf(address(this));
            IERC20(quote).forceApprove(VIRTUALS_ROUTER, toTrade);
            if (!IVirtualsBonding(VIRTUALS_BONDING).buy(toTrade, token, minOut, block.timestamp)) revert NotAllowed();
            IERC20(quote).forceApprove(VIRTUALS_ROUTER, 0);
            uint256 got = IERC20(token).balanceOf(address(this)) - tokenBefore;
            if (got > 0) IERC20(token).safeTransfer(hold, got);
        } else {
            _v4Swap(token, quote, token, toTrade, hold);
        }
    }

    function _sellOn(uint8 venue, address quote, address token, uint256 amount) internal {
        if (venue == VENUE_FOURMEME_CURVE) {
            uint256 nativeBefore = address(this).balance;
            IERC20(token).forceApprove(FOURMEME_MANAGER, amount);
            IFourMemeManager(FOURMEME_MANAGER).sellToken(0, token, amount, 0);
            IERC20(token).forceApprove(FOURMEME_MANAGER, 0);
            uint256 got = address(this).balance - nativeBefore;
            if (got > 0) IWrappedNativeB(WRAPPED).deposit{value: got}();
        } else if (venue == VENUE_V2) {
            address pair = _pair(token, quote);
            IERC20(token).safeTransfer(pair, amount);
            _v2Swap(pair, token, address(this));
        } else if (venue == VENUE_VIRTUALS_CURVE) {
            IERC20(token).forceApprove(VIRTUALS_ROUTER, amount);
            if (!IVirtualsBonding(VIRTUALS_BONDING).sell(amount, token, 0, block.timestamp)) revert NotAllowed();
            IERC20(token).forceApprove(VIRTUALS_ROUTER, 0);
        } else {
            _v4Swap(token, token, quote, amount, address(this));
        }
    }

    /// @dev The coin's own pool with the quote asset, as the v2 factory records it (never one a caller names).
    function _pair(address token, address quote) internal view returns (address pair) {
        pair = IV2Factory(V2_FACTORY).getPair(token, quote);
        if (pair == address(0)) revert VenueNotAllowed();
    }

    /// @dev A v2 swap of what was just sent to the pair (measured, so a coin that taxes transfers is priced right),
    ///      out to `to`: the same arithmetic as the v2 router's fee-on-transfer swaps.
    function _v2Swap(address pair, address tokenIn, address to) internal {
        (uint256 r0, uint256 r1,) = IV2Pair(pair).getReserves();
        bool inIs0 = IV2Pair(pair).token0() == tokenIn;
        (uint256 rIn, uint256 rOut) = inIs0 ? (r0, r1) : (r1, r0);
        uint256 amountIn = IERC20(tokenIn).balanceOf(pair) - rIn;
        uint256 inWithFee = amountIn * (10_000 - V2_FEE_BPS);
        uint256 out = inWithFee * rOut / (rIn * 10_000 + inWithFee);
        (uint256 o0, uint256 o1) = inIs0 ? (uint256(0), out) : (out, uint256(0));
        IV2Pair(pair).swap(o0, o1, to, "");
    }

    /// @dev An exact-input swap on the Clanker coin's own v4 pool with WETH (its key rebuilt and checked here from
    ///      Clanker's factory and hook), paying `to`.
    function _v4Swap(address token, address tokenIn, address tokenOut, uint256 amountIn, address to) internal {
        IPoolManagerB.PoolKey memory key = _clankerKey(token);
        _v4Swapping = true;
        IPoolManagerB(POOL_MANAGER).unlock(abi.encode(key, tokenIn == key.currency0, tokenIn, tokenOut, amountIn, to));
        _v4Swapping = false;
    }

    /// @notice Uniswap v4's callback, only from the PoolManager and only during this contract's own swap.
    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != POOL_MANAGER || !_v4Swapping) revert NotAllowed();
        (IPoolManagerB.PoolKey memory key, bool zeroForOne, address tokenIn, address tokenOut, uint256 amountIn, address to) =
            abi.decode(data, (IPoolManagerB.PoolKey, bool, address, address, uint256, address));
        int256 delta = IPoolManagerB(POOL_MANAGER).swap(
            key,
            IPoolManagerB.SwapParams({
                zeroForOne: zeroForOne,
                amountSpecified: -int256(amountIn),
                sqrtPriceLimitX96: zeroForOne ? MIN_SQRT_PRICE_PLUS_ONE : MAX_SQRT_PRICE_MINUS_ONE
            }),
            ""
        );
        int128 a0 = int128(delta >> 128);
        int128 a1 = int128(delta);
        (int128 dIn, int128 dOut) = zeroForOne ? (a0, a1) : (a1, a0);
        if (dIn > 0 || dOut < 0) revert NotAllowed();
        uint256 owed = uint256(uint128(-dIn));
        if (owed > amountIn) revert NotAllowed();
        IPoolManagerB(POOL_MANAGER).sync(tokenIn);
        IERC20(tokenIn).safeTransfer(POOL_MANAGER, owed);
        IPoolManagerB(POOL_MANAGER).settle();
        if (dOut > 0) IPoolManagerB(POOL_MANAGER).take(tokenOut, to, uint256(uint128(dOut)));
        return "";
    }

    /// @dev Native coin left over (a venue's refund or rebate) goes to the owner, wrapped: this contract holds nothing.
    function _returnStrayNative(address owner) internal {
        uint256 stray = address(this).balance;
        if (stray > 0) {
            IWrappedNativeB(WRAPPED).deposit{value: stray}();
            IERC20(WRAPPED).safeTransfer(owner, stray);
        }
    }
}
