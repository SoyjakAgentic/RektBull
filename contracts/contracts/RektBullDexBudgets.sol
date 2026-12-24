// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {RektBullMemeHold} from "./RektBullMemeHold.sol";

interface IWrappedNativeD {
    function deposit() external payable;
    function withdraw(uint256 amount) external;
}

/// @dev The pools this contract trades in, the parts it uses. A v2 pair (Uniswap, SushiSwap, PancakeSwap), a Solidly-style
///      pool that prices itself (Aerodrome's classic pools, Camelot v2), a v3-style pool (Uniswap v3, PancakeSwap v3,
///      Aerodrome Slipstream; Camelot v3, an Algebra pool, has the same swap call under other names).
interface IPairD {
    function token0() external view returns (address);
    function swap(uint256 amount0Out, uint256 amount1Out, address to, bytes calldata data) external;
}

interface ISolidlyPairD {
    function getAmountOut(uint256 amountIn, address tokenIn) external view returns (uint256);
}

interface IV3PoolD {
    function token0() external view returns (address);
    function liquidity() external view returns (uint128);
    function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96, bytes calldata data)
        external
        returns (int256, int256);
}

/// @dev Uniswap v4's PoolManager, the part used here (v4-core's IPoolManager and IExtsload).
interface IPoolManagerD {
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
    function extsload(bytes32 slot) external view returns (bytes32);
}

/// @dev 0x's AllowanceHolder (the part used here): lends `operator` an allowance of `amount` of `token` from the caller,
///      for this call only, and calls `target` with `data` (the caller appended).
interface IAllowanceHolderD {
    function exec(address operator, address token, uint256 amount, address payable target, bytes calldata data)
        external
        payable
        returns (bytes memory);
}

/// @dev 0x's Settler registry (its Deployer): the current Settler for a feature, one an owner can pause but never point
///      at anything but a Settler 0x deployed through it.
interface ISettlerRegistryD {
    function ownerOf(uint256 feature) external view returns (address);
}

/**
 * @title RektBull DEX Budgets
 * @notice Automatic coin buys on ordinary DEX pools (copy trading, docs/BUDGET_ORDERS.md "DEX pools"), on Ethereum,
 *         Arbitrum, Base, BNB Chain and Robinhood Chain, within a budget the user sets, every limit enforced here, onchain. The twin of
 *         RektBullMemeBudgets (launchpads only) for pools anyone can open. The user opens a budget with their own
 *         transaction and approves this contract for its quote asset (the chain's wrapped native coin, or a stablecoin
 *         fixed at deployment). The budget's executor (RektBull's trade key) then chooses which coins to buy and when;
 *         this contract checks every buy against the budget:
 *           - at most `perTradeMax` a buy, `periodMax` and `maxBuys` buys in any rolling `periodSecs`, `totalMax` in all,
 *             until `validUntil` (at most 30 days after it was opened);
 *           - only in a pool a DEX factory fixed at deployment records for the coin and the quote asset (a v4 pool: one
 *             with no hook, on the PoolManager fixed at deployment). This contract finds the pool and builds every call;
 *             or, for a coin none of those has (venue ZEROEX), through 0x: only by 0x's AllowanceHolder (fixed at
 *             deployment), lent exactly what the trade spends for that call only, to the Settler 0x's registry (fixed at
 *             deployment) names at that moment, with calldata the checker signed. Then the pool's depth and the price
 *             impact are the checker's to vouch for (its signed least out), not this contract's: what it measures is
 *             what was spent and what reached the hold;
 *           - only a coin the budget's `checker` signed for, for this budget, venue and pool, minutes before (an EIP-712
 *             signature that expires): RektBull's checks key, a key apart from the executor's, in a service of its own.
 *             A stolen executor key alone can't buy a coin the checks didn't pass;
 *           - only in a pool with at least `minLiquidity` of the quote asset (at its current price), at no worse than
 *             `maxImpactBps` from the pool's price before the buy (the pool's own fee included);
 *           - at a price no higher than the budget's market-cap ceiling: what left the user (the fee included), divided
 *             by the coins delivered, times the coin's supply, is at most `maxMcap`;
 *           - in a pool, the coins only to the user's hold (RektBullMemeHold, a clone at an address derived from the
 *             user's address, created by this contract), never to an address RektBull controls. Through 0x, this
 *             contract doesn't limit where the signed calldata pays: it measures that at least the least out reached the
 *             hold (a buy), or itself (a sale, which it then pays to the user), and refuses the trade otherwise.
 *         Each coin bought becomes a position. The position's executor can sell it, in a pool found the same way, for
 *         the quote asset to the user only, never for less than what those coins cost less the budget's `maxLossBps`
 *         (the exit rule), until SELL_GRACE after the budget's end or until the user ends the position. A sale isn't
 *         checked for price impact here: its price is bounded only by that floor and the checker's signed least out.
 *         The user withdraws any coin from their hold at any time, here or on the hold itself, and nothing RektBull
 *         does can stop that (a coin's own code can still block its own transfers, if it can pause or blacklist).
 *
 *         The fee is FEE_BPS (at most 1%), paid only to FEE_WALLET, in the quote asset: on what a buy used, and on what
 *         a sale brought.
 *
 *         The worst a hacked RektBull (both keys) can do with a budget is spend it, within its limits, in pools it set
 *         up, at prices under the ceiling, and sell positions at their floor while they may be sold. Anyone can open a
 *         pool for any coin at any price on these DEXes, so the most a user can lose is the budget.
 *
 *         There is no owner, no admin and no upgrade path: every setting is fixed at deployment.
 */
contract RektBullDexBudgets is ReentrancyGuard, EIP712 {
    using SafeERC20 for IERC20;

    // ── Fixed at deployment ───────────────────────────────────────────────

    uint16 public constant MAX_FEE_BPS = 100; // 1%
    uint256 public constant MAX_BUYS = 32;
    uint256 public constant MAX_TERM = 30 days;
    uint256 public constant MIN_PERIOD = 1 hours;
    uint256 public constant MAX_PERIOD = 7 days;
    uint256 public constant SELL_GRACE = 30 days;
    uint256 public constant MAX_MCAP = type(uint128).max;
    /// @notice The most a budget may allow a buy to move away from the pool's price (its fee included): 20%.
    uint16 public constant MAX_IMPACT_BPS = 2_000;
    /// @notice How long a checker's signature may be good for, at most.
    uint256 public constant MAX_CHECK_TTL = 15 minutes;
    uint256 public constant MAX_VENUES = 16;
    uint256 public constant MAX_QUOTES = 4;
    /// @notice The venue id of a trade through 0x (AllowanceHolder and Settler), on chains deployed with them.
    uint8 public constant ZEROEX = 255;
    /// @dev The registry's feature for the Settler an AllowanceHolder call reaches (0x's "taker submitted" Settler).
    uint256 private constant SETTLER_FEATURE = 2;

    /// @notice How a venue finds a coin's pool with the quote asset, from its factory.
    uint8 public constant LOOKUP_GET_PAIR = 1; // getPair(a, b): Uniswap/SushiSwap/PancakeSwap v2, Camelot v2
    uint8 public constant LOOKUP_GET_POOL_VOLATILE = 2; // getPool(a, b, false): Aerodrome's classic volatile pools
    uint8 public constant LOOKUP_GET_POOL_FEE = 3; // getPool(a, b, fee): Uniswap v3, PancakeSwap v3
    uint8 public constant LOOKUP_GET_POOL_TICK = 4; // getPool(a, b, tickSpacing): Aerodrome Slipstream
    uint8 public constant LOOKUP_POOL_BY_PAIR = 5; // poolByPair(a, b): Camelot v3 (Algebra)
    uint8 public constant LOOKUP_V4 = 6; // a hookless pool on the v4 PoolManager (the venue's `factory`)

    /// @notice How a venue's pool swaps.
    uint8 public constant SWAP_V2 = 1; // x*y=k at the venue's fixed fee
    uint8 public constant SWAP_V2_PRICED = 2; // the pool's own getAmountOut (its fee is per pool)
    uint8 public constant SWAP_V3 = 3; // swap(...) with a callback
    uint8 public constant SWAP_V4 = 4; // the PoolManager's unlock and swap

    uint160 private constant MIN_SQRT_PRICE_PLUS_ONE = 4295128740;
    uint160 private constant MAX_SQRT_PRICE_MINUS_ONE = 1461446703485210103287273052203988822378723970341;
    uint256 private constant Q96 = 1 << 96;
    /// @dev v4-core's StateLibrary: the pools mapping's slot, and liquidity's offset in a pool's state.
    bytes32 private constant V4_POOLS_SLOT = bytes32(uint256(6));
    uint256 private constant V4_LIQUIDITY_OFFSET = 3;

    bytes32 public constant CHECK_TYPEHASH =
        keccak256(
            "Check(uint256 budgetId,address token,uint8 venue,uint24 fee,int24 tickSpacing,bool native,bool sell,uint256 amount,uint256 minOut,uint256 seq,uint64 deadline,bytes32 data)"
        );

    address public immutable FEE_WALLET;
    uint16 public immutable FEE_BPS;
    /// @notice The chain's wrapped native coin (WETH, WBNB): a quote asset, and the native side of a v4 pool.
    address public immutable WRAPPED;
    address public immutable HOLD_IMPLEMENTATION;
    /// @notice 0x's AllowanceHolder and Settler registry on this chain (both zero: no trades through 0x here).
    address public immutable ZEROEX_ALLOWANCE_HOLDER;
    address public immutable ZEROEX_REGISTRY;

    struct Venue {
        uint8 lookup;
        uint8 swapKind;
        uint16 feeBps; // SWAP_V2 only: the pool's fee (30 for Uniswap v2 and SushiSwap, 25 for PancakeSwap v2)
        address factory; // the v4 PoolManager for LOOKUP_V4
    }

    struct Config {
        address feeWallet;
        uint16 feeBps;
        address wrapped;
        address[] stableQuotes; // USDC, USDT: quote assets besides WRAPPED
        Venue[] venues;
        address zeroExAllowanceHolder;
        address zeroExRegistry;
    }

    /// @notice The venues fixed at deployment (a venue id is its index plus one).
    Venue[MAX_VENUES] private _venues;
    uint256 public immutable venueCount;
    mapping(address => bool) public isQuote;
    /// @notice Addresses a coin can never be: the quote assets, the factories, the hold's implementation, this.
    mapping(address => bool) private _notACoin;

    // ── Budgets and positions ─────────────────────────────────────────────

    struct BudgetParams {
        address executor;
        address checker;
        address quote;
        uint128 perTradeMax;
        uint128 periodMax;
        uint32 periodSecs;
        uint8 maxBuys;
        uint128 totalMax;
        uint256 maxMcap; // in the quote asset's smallest units, for the coin's whole supply
        uint128 minLiquidity; // in the quote asset's smallest units: the pool's depth on the quote side
        uint16 maxImpactBps;
        uint64 validUntil;
        uint16 maxLossBps;
    }

    struct Budget {
        address owner;
        uint64 validUntil;
        uint16 maxLossBps;
        uint16 maxImpactBps;
        uint8 maxBuys;
        address executor;
        uint32 periodSecs;
        address checker;
        address quote;
        uint128 perTradeMax;
        uint128 periodMax;
        uint128 totalMax;
        uint128 totalUsed;
        uint128 minLiquidity;
        uint256 maxMcap;
    }

    struct Mark {
        uint64 at;
        uint192 amount;
    }

    struct Position {
        uint256 budgetId;
        address executor;
        address checker; // the budget's checker, kept for the position's sales (the budget may be cancelled)
        uint64 openedAt;
        uint16 maxLossBps;
        address quote;
        uint64 sellUntil;
        // How many buys and sales of the owner's coin there have been, ever: a closed position keeps it (only its budget,
        // cost and amount are cleared), so it only grows. A sale's checker signature names it, with the amount, as its
        // `seq`: good only until the position next trades, and never again, even back at the same amount (DB2-1).
        uint32 trades;
        uint128 cost;
        uint128 amount;
    }

    /// @notice Which pool, on which venue: the venue id, a v3 pool's fee or a Slipstream/v4 pool's tick spacing, and,
    ///         for a v4 pool priced in the wrapped native coin, whether its currency is native (address zero). Venue
    ///         ZEROEX: through 0x, the rest unused.
    struct Route {
        uint8 venue;
        uint24 fee;
        int24 tickSpacing;
        bool native;
    }

    uint256 public budgetCount;
    mapping(uint256 => Budget) public budgets;
    mapping(uint256 => Mark[MAX_BUYS]) private _recent;
    mapping(address owner => mapping(address token => Position)) public positions;
    /// @notice Checker signatures already used, by their digest: each signs one trade, used once (Opus 5.5 audit, OP-1).
    mapping(bytes32 digest => bool) public checkUsed;

    /// @dev The pool this contract is swapping in right now: the only caller its swap callbacks accept.
    address private _activePool;

    event HoldCreated(address indexed owner, address hold);
    event BudgetOpened(
        uint256 indexed id, address indexed owner, address executor, address checker, address quote, uint256 perTradeMax,
        uint256 periodMax, uint256 periodSecs, uint256 maxBuys, uint256 totalMax, uint256 maxMcap, uint256 minLiquidity,
        uint256 maxImpactBps, uint256 validUntil, uint256 maxLossBps
    );
    event BudgetCancelled(uint256 indexed id, address indexed owner);
    event BudgetBought(
        uint256 indexed id, address indexed owner, address indexed token, uint8 venue, address pool, uint256 amountIn,
        uint256 paid, uint256 fee, uint256 delivered, uint256 supply
    );
    event BudgetSold(
        address indexed owner, address indexed token, uint8 venue, address pool, uint256 sold, uint256 delivered,
        uint256 fee, uint256 cost, uint256 floor
    );
    event PositionWithdrawn(address indexed owner, address indexed token, uint256 amount);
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
    error NotChecked();
    error CheckUsed();
    error ThinPool(uint256 depth, uint256 minimum);
    error OverImpact(uint256 paid, uint256 atPoolPrice);
    error PositionElsewhere();
    error OverPosition();
    error BelowMinimum(uint256 delivered, uint256 minimum);
    error BelowFloor(uint256 delivered, uint256 floor);
    error NotAllowed();
    error SellEnded();

    constructor(Config memory c) EIP712("RektBull DEX Budgets", "1") {
        if (c.feeWallet == address(0) || c.feeBps > MAX_FEE_BPS || c.wrapped == address(0)) revert BadConfig();
        if (c.venues.length == 0 || c.venues.length > MAX_VENUES || c.stableQuotes.length + 1 > MAX_QUOTES) revert BadConfig();
        FEE_WALLET = c.feeWallet;
        FEE_BPS = c.feeBps;
        WRAPPED = c.wrapped;
        isQuote[c.wrapped] = true;
        _notACoin[c.wrapped] = true;
        for (uint256 i; i < c.stableQuotes.length; ++i) {
            address q = c.stableQuotes[i];
            if (q == address(0) || isQuote[q]) revert BadConfig();
            isQuote[q] = true;
            _notACoin[q] = true;
        }
        for (uint256 i; i < c.venues.length; ++i) {
            Venue memory v = c.venues[i];
            if (v.factory == address(0) || v.factory.code.length == 0) revert BadConfig();
            bool v4 = v.lookup == LOOKUP_V4;
            if (v4 != (v.swapKind == SWAP_V4)) revert BadConfig();
            if (v.lookup == 0 || v.lookup > LOOKUP_V4 || v.swapKind == 0 || v.swapKind > SWAP_V4) revert BadConfig();
            // A pool found by getPair/getPool(volatile) swaps as a v2 pool; one found by fee, tick or pair as a v3 pool.
            bool v2Lookup = v.lookup == LOOKUP_GET_PAIR || v.lookup == LOOKUP_GET_POOL_VOLATILE;
            bool v2Swap = v.swapKind == SWAP_V2 || v.swapKind == SWAP_V2_PRICED;
            if (!v4 && v2Lookup != v2Swap) revert BadConfig();
            if ((v.swapKind == SWAP_V2) != (v.feeBps > 0) || v.feeBps >= 1_000) revert BadConfig();
            _venues[i] = v;
            _notACoin[v.factory] = true;
        }
        venueCount = c.venues.length;
        if ((c.zeroExAllowanceHolder == address(0)) != (c.zeroExRegistry == address(0))) revert BadConfig();
        if (c.zeroExAllowanceHolder != address(0)) {
            if (c.zeroExAllowanceHolder.code.length == 0 || c.zeroExRegistry.code.length == 0) revert BadConfig();
            _notACoin[c.zeroExAllowanceHolder] = true;
            _notACoin[c.zeroExRegistry] = true;
        }
        ZEROEX_ALLOWANCE_HOLDER = c.zeroExAllowanceHolder;
        ZEROEX_REGISTRY = c.zeroExRegistry;
        HOLD_IMPLEMENTATION = address(new RektBullMemeHold());
        _notACoin[HOLD_IMPLEMENTATION] = true;
        _notACoin[address(this)] = true;
    }

    /// @dev Native coin arrives only from the wrapped native contract (unwrapping) and the v4 PoolManager (a sale's take).
    receive() external payable {
        if (msg.sender != WRAPPED && (msg.sender != _activePool || _activePool == address(0))) revert NotAllowed();
    }

    // ── Views ─────────────────────────────────────────────────────────────

    function holdOf(address owner) public view returns (address) {
        return Clones.predictDeterministicAddressWithImmutableArgs(HOLD_IMPLEMENTATION, abi.encodePacked(owner), bytes32(0));
    }

    function venueOf(uint8 id) external view returns (Venue memory) {
        if (id == 0 || id > venueCount) revert VenueNotAllowed();
        return _venues[id - 1];
    }

    function recentOf(uint256 id) external view returns (Mark[MAX_BUYS] memory) {
        return _recent[id];
    }

    /// @notice The EIP-712 digest a budget's checker signs for one buy or sale of a coin in one pool (for the service and
    ///         tests): its side, its exact amount (a buy's amountIn, a sale's coins), the least it must deliver (the
    ///         checker prices it), and `seq` (the budget's totalUsed for a buy; for a sale, the position's trades in
    ///         the high 128 bits and its amount in the low 128), so a signature is good for that one trade only, and not
    ///         once the budget or position has traded since: both only grow (Opus 5.5 audit, OP-1 and OP-3; second
    ///         audit, DB2-1). A least out of the most there is (2^256 - 1) is a simulation's, which the checker signs to
    ///         price a trade: no trade ever fills with it (DB2-2). `data` is the keccak256 of the trade's swap calldata:
    ///         through 0x, the exact Settler calldata it runs; in a pool, of nothing (this contract builds the call).
    function checkDigest(
        uint256 id,
        address token,
        Route calldata r,
        bool sell,
        uint256 amount,
        uint256 minOut,
        uint256 seq,
        uint64 deadline,
        bytes32 data
    ) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(
                abi.encode(CHECK_TYPEHASH, id, token, r.venue, r.fee, r.tickSpacing, r.native, sell, amount, minOut, seq, deadline, data)
            )
        );
    }

    /// @dev The checker's signature of exactly this trade, good until `deadline` (at most MAX_CHECK_TTL), used once.
    function _checked(bytes32 digest, uint64 deadline, bytes calldata sig, address checker) internal {
        if (deadline < block.timestamp || deadline > block.timestamp + MAX_CHECK_TTL) revert NotChecked();
        (address signer, ECDSA.RecoverError e,) = ECDSA.tryRecover(digest, sig);
        if (e != ECDSA.RecoverError.NoError || signer != checker) revert NotChecked();
        if (checkUsed[digest]) revert CheckUsed();
        checkUsed[digest] = true;
    }

    /// @notice The pool a route names for `token` and `quote` (address zero if the factory has none). For a v4 route,
    ///         the PoolManager (a v4 pool is a key, not an address).
    function poolOf(address token, address quote, Route calldata r) external view returns (address) {
        return _poolOf(_venue(r.venue), token, quote, r);
    }

    // ── The user's own controls ───────────────────────────────────────────

    function openBudget(BudgetParams calldata p) external nonReentrant returns (uint256 id) {
        if (p.executor == address(0) || p.executor == msg.sender) revert BadBudget();
        if (p.checker == address(0) || p.checker == msg.sender || p.checker == p.executor) revert BadBudget();
        if (!isQuote[p.quote]) revert BadBudget();
        if (p.perTradeMax == 0 || p.perTradeMax > p.periodMax || p.periodMax > p.totalMax) revert BadBudget();
        if (p.periodSecs < MIN_PERIOD || p.periodSecs > MAX_PERIOD) revert BadBudget();
        if (p.maxBuys == 0 || p.maxBuys > MAX_BUYS) revert BadBudget();
        if (p.maxMcap == 0 || p.minLiquidity == 0) revert NoMinimum();
        if (p.maxMcap > MAX_MCAP) revert BadBudget();
        if (p.maxImpactBps == 0 || p.maxImpactBps > MAX_IMPACT_BPS) revert BadBudget();
        if (p.validUntil <= block.timestamp || p.validUntil > block.timestamp + MAX_TERM) revert BadBudget();
        if (p.maxLossBps > 10_000) revert BadBudget();

        address hold = holdOf(msg.sender);
        if (hold.code.length == 0) {
            Clones.cloneDeterministicWithImmutableArgs(HOLD_IMPLEMENTATION, abi.encodePacked(msg.sender), bytes32(0));
            emit HoldCreated(msg.sender, hold);
        }
        id = ++budgetCount;
        Budget storage b = budgets[id];
        b.owner = msg.sender;
        b.validUntil = p.validUntil;
        b.maxLossBps = p.maxLossBps;
        b.maxImpactBps = p.maxImpactBps;
        b.maxBuys = p.maxBuys;
        b.executor = p.executor;
        b.periodSecs = p.periodSecs;
        b.checker = p.checker;
        b.quote = p.quote;
        b.perTradeMax = p.perTradeMax;
        b.periodMax = p.periodMax;
        b.totalMax = p.totalMax;
        b.minLiquidity = p.minLiquidity;
        b.maxMcap = p.maxMcap;
        emit BudgetOpened(
            id, msg.sender, p.executor, p.checker, p.quote, p.perTradeMax, p.periodMax, p.periodSecs, p.maxBuys, p.totalMax,
            p.maxMcap, p.minLiquidity, p.maxImpactBps, p.validUntil, p.maxLossBps
        );
    }

    function cancelBudget(uint256 id) external nonReentrant {
        if (budgets[id].owner != msg.sender) revert NotOwner();
        delete budgets[id];
        delete _recent[id];
        emit BudgetCancelled(id, msg.sender);
    }

    function endPosition(address token) external nonReentrant {
        if (positions[msg.sender][token].budgetId == 0) revert OverPosition();
        _close(positions[msg.sender][token]);
        emit PositionEnded(msg.sender, token);
    }

    /// @notice Withdraws everything the caller's hold has of `token` to the caller. Only the owner, at any time: no
    ///         budget, executor or pause can stop it. (The hold's own `send` does the same without this contract.)
    function withdraw(address token) external nonReentrant {
        address hold = holdOf(msg.sender);
        uint256 amount = hold.code.length == 0 ? 0 : IERC20(token).balanceOf(hold);
        if (amount > 0) RektBullMemeHold(hold).send(token, msg.sender, amount);
        _close(positions[msg.sender][token]);
        emit PositionWithdrawn(msg.sender, token, amount);
    }

    // ── The executor's buys and sales ─────────────────────────────────────

    /// @notice The budget's executor buys `token` in the pool `r` names, with `amountIn` of the owner's quote asset (the
    ///         fee included), at least `minOut` of it to the owner's hold, with the checker's signature for this budget,
    ///         coin and pool (good until `deadline`), within every limit of the budget. Returns the coins delivered.
    ///         Through 0x (venue ZEROEX), `swapData` is the Settler calldata the checker signed; otherwise it is empty.
    function buy(
        uint256 id,
        address token,
        Route calldata r,
        uint256 amountIn,
        uint256 minOut,
        uint64 deadline,
        bytes calldata checkerSig,
        bytes calldata swapData
    ) external nonReentrant returns (uint256 delivered) {
        Budget storage b = budgets[id];
        if (b.owner == address(0)) revert BadBudget();
        if (msg.sender != b.executor) revert NotExecutor();
        if (block.timestamp > b.validUntil) revert Expired();
        if (amountIn == 0 || amountIn > b.perTradeMax) revert OverTrade();
        if (minOut == 0) revert NoMinimum();
        _checked(checkDigest(id, token, r, false, amountIn, minOut, b.totalUsed, deadline, keccak256(swapData)), deadline, checkerSig, b.checker);
        uint256 total = uint256(b.totalUsed) + amountIn;
        if (total > b.totalMax) revert OverTotal();
        uint256 slot = _windowSlot(id, b, amountIn);
        address owner = b.owner;
        address quote = b.quote;
        _checkToken(token);
        bool viaZeroEx = r.venue == ZEROEX;
        Venue memory v;
        address pool;
        uint256 spotNum;
        uint256 spotDen;
        bool squared;
        if (viaZeroEx) {
            pool = _settler();
        } else {
            v = _venue(r.venue);
            pool = _poolOf(v, token, quote, r);
            if (pool == address(0)) revert VenueNotAllowed();
            // The pool's price and depth before the buy (the quote asset's side, at the current price).
            uint256 depth;
            (depth, spotNum, spotDen, squared) = _state(v, pool, token, quote, r);
            if (depth < b.minLiquidity) revert ThinPool(depth, b.minLiquidity);
        }

        Position storage p = positions[owner][token];
        address hold = holdOf(owner);
        uint256 heldBefore = IERC20(token).balanceOf(hold);
        if (p.budgetId != 0) {
            _sync(p, heldBefore);
            if (p.amount == 0 || block.timestamp > p.sellUntil || budgets[p.budgetId].owner == address(0)) {
                _close(p);
                emit PositionEnded(owner, token);
            }
        }
        bool fresh = p.budgetId == 0;
        if (!fresh && p.budgetId != id) revert PositionElsewhere();

        uint256 quoteBefore = IERC20(quote).balanceOf(address(this));
        IERC20(quote).safeTransferFrom(owner, address(this), amountIn);
        if (IERC20(quote).balanceOf(address(this)) - quoteBefore != amountIn) revert NotAllowed();
        uint256 feeReserved = amountIn * FEE_BPS / 10_000;
        uint256 toTrade = amountIn - feeReserved;

        // Through 0x, the Settler calldata names the hold as the recipient: what reached it is measured below.
        if (viaZeroEx) _swap0x(pool, quote, toTrade, swapData);
        else _swap(v, pool, r, token, quote, true, toTrade, hold);

        uint256 left = IERC20(quote).balanceOf(address(this)) - quoteBefore;
        uint256 unused = left > feeReserved ? left - feeReserved : 0;
        uint256 used = toTrade - unused;
        uint256 fee = unused == 0 ? feeReserved : Math.min(used * FEE_BPS / (10_000 - FEE_BPS), feeReserved);
        if (fee > 0) IERC20(quote).safeTransfer(FEE_WALLET, fee);
        uint256 refund = left - fee;
        if (refund > 0) IERC20(quote).safeTransfer(owner, refund);
        uint256 paid = amountIn - refund;

        delivered = IERC20(token).balanceOf(hold) - heldBefore;
        if (delivered == 0) revert BelowMinimum(0, minOut);
        // The price impact: what the pool took, against the coins' worth at the pool's price before the buy. (Through 0x
        // there is no one pool to read: the checker's signed least out vouches for the price.)
        if (!viaZeroEx) {
            uint256 atPoolPrice = Math.mulDiv(delivered, spotNum, spotDen);
            if (squared) atPoolPrice = Math.mulDiv(atPoolPrice, spotNum, spotDen);
            if (used * 10_000 > atPoolPrice * (10_000 + b.maxImpactBps)) revert OverImpact(used, atPoolPrice);
        }
        uint256 supply = IERC20(token).totalSupply();
        // paid / delivered * supply, rounded up, with no overflow (Opus 5.5 audit, OP-6).
        if (Math.mulDiv(paid, supply, delivered, Math.Rounding.Ceil) > b.maxMcap) revert AboveMcap();
        // The least out last: a simulation with a least out no trade meets (the service's way of pricing a buy) still
        // reports the impact and the ceiling first. A simulation's least out (the most there is) never fills, whatever
        // a coin reports it delivered (DB2-2).
        if (delivered < minOut || minOut == type(uint256).max) revert BelowMinimum(delivered, minOut);

        b.totalUsed = uint128(total);
        _recent[id][slot] = Mark({at: uint64(block.timestamp), amount: uint192(amountIn)});
        if (fresh) {
            p.budgetId = id;
            p.openedAt = uint64(block.timestamp);
            p.quote = quote;
        }
        p.executor = b.executor;
        p.checker = b.checker;
        p.maxLossBps = b.maxLossBps;
        p.sellUntil = SafeCast.toUint64(uint256(b.validUntil) + SELL_GRACE);
        p.cost = SafeCast.toUint128(uint256(p.cost) + paid);
        p.amount = SafeCast.toUint128(uint256(p.amount) + delivered);
        ++p.trades;
        emit BudgetBought(id, owner, token, r.venue, pool, amountIn, paid, fee, delivered, supply);
    }

    /// @notice The position's executor sells `amount` of the owner's `token` from their hold, in the pool `r` names, with
    ///         the position's checker's signature for this sale (good until `deadline`), for the quote asset to the owner
    ///         only (at least `minOut`, after the fee), and never for less than those coins' cost less the budget's
    ///         maxLossBps. Returns what reached the owner. (The owner's own withdrawal needs neither key.) Through 0x
    ///         (venue ZEROEX), `swapData` is the Settler calldata the checker signed; otherwise it is empty.
    function sell(
        address owner,
        address token,
        Route calldata r,
        uint256 amount,
        uint256 minOut,
        uint64 deadline,
        bytes calldata checkerSig,
        bytes calldata swapData
    ) external nonReentrant returns (uint256 delivered) {
        Position storage p = positions[owner][token];
        if (p.budgetId == 0) revert OverPosition();
        if (msg.sender != p.executor) revert NotExecutor();
        if (block.timestamp > p.sellUntil) revert SellEnded();
        if (minOut == 0) revert NoMinimum();
        // The position as last recorded (what the checker read), before the hold is looked at.
        _checked(
            checkDigest(p.budgetId, token, r, true, amount, minOut, (uint256(p.trades) << 128) | p.amount, deadline, keccak256(swapData)), deadline, checkerSig, p.checker
        );
        address quote = p.quote;
        bool viaZeroEx = r.venue == ZEROEX;
        Venue memory v;
        address pool;
        if (viaZeroEx) {
            pool = _settler();
        } else {
            v = _venue(r.venue);
            pool = _poolOf(v, token, quote, r);
            if (pool == address(0)) revert VenueNotAllowed();
        }
        address hold = holdOf(owner);
        uint256 held = IERC20(token).balanceOf(hold);
        _sync(p, held);
        if (amount == 0 || amount > p.amount) revert OverPosition();

        uint256 tokenBefore = IERC20(token).balanceOf(address(this));
        RektBullMemeHold(hold).send(token, address(this), amount);
        uint256 received = IERC20(token).balanceOf(address(this)) - tokenBefore;
        uint256 quoteBefore = IERC20(quote).balanceOf(address(this));

        if (viaZeroEx) _swap0x(pool, token, received, swapData);
        else _swap(v, pool, r, token, quote, false, received, address(this));

        uint256 leftover = IERC20(token).balanceOf(address(this)) - tokenBefore;
        if (leftover > 0) IERC20(token).safeTransfer(hold, leftover);
        uint256 sold = held - IERC20(token).balanceOf(hold);
        if (sold == 0 || sold > amount) revert OverPosition();

        uint256 out = IERC20(quote).balanceOf(address(this)) - quoteBefore;
        uint256 fee = out * FEE_BPS / 10_000;
        if (fee > 0) IERC20(quote).safeTransfer(FEE_WALLET, fee);
        uint256 ownerBefore = IERC20(quote).balanceOf(owner);
        if (out - fee > 0) IERC20(quote).safeTransfer(owner, out - fee);
        delivered = IERC20(quote).balanceOf(owner) - ownerBefore;

        uint256 costShare = Math.mulDiv(p.cost, sold, p.amount);
        uint256 floor = Math.mulDiv(costShare, 10_000 - p.maxLossBps, 10_000, Math.Rounding.Ceil);
        if (delivered < floor) revert BelowFloor(delivered, floor);
        if (delivered < minOut || minOut == type(uint256).max) revert BelowMinimum(delivered, minOut);
        ++p.trades;

        if (sold == p.amount) {
            _close(p);
        } else {
            p.amount -= SafeCast.toUint128(sold);
            p.cost -= SafeCast.toUint128(costShare);
        }
        emit BudgetSold(owner, token, r.venue, pool, sold, delivered, fee, costShare, floor);
    }

    // ── Checks ────────────────────────────────────────────────────────────

    function _windowSlot(uint256 id, Budget storage b, uint256 amount) internal view returns (uint256 slot) {
        uint256 since = block.timestamp > b.periodSecs ? block.timestamp - b.periodSecs : 0;
        uint256 used = 0;
        uint256 count = 0;
        slot = type(uint256).max;
        Mark[MAX_BUYS] storage rec = _recent[id];
        for (uint256 i; i < MAX_BUYS; ++i) {
            Mark memory m = rec[i];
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

    function _checkToken(address token) internal view {
        if (token == address(0) || _notACoin[token] || token.code.length == 0) revert CoinNotAllowed();
    }

    function _venue(uint8 id) internal view returns (Venue memory) {
        if (id == 0 || id > venueCount) revert VenueNotAllowed();
        return _venues[id - 1];
    }

    /// @dev A position ends: its budget, cost and amount cleared (the rest is set again by the next buy); its trades kept.
    function _close(Position storage p) internal {
        p.budgetId = 0;
        p.cost = 0;
        p.amount = 0;
    }

    function _sync(Position storage p, uint256 held) internal {
        if (held < p.amount) {
            p.cost = SafeCast.toUint128(Math.mulDiv(p.cost, held, p.amount));
            p.amount = SafeCast.toUint128(held);
        }
    }

    // ── Pools: found here, never named by a caller ────────────────────────

    function _poolOf(Venue memory v, address token, address quote, Route calldata r) internal view returns (address) {
        if (r.native && (v.lookup != LOOKUP_V4 || quote != WRAPPED)) revert VenueNotAllowed();
        bytes memory call;
        if (v.lookup == LOOKUP_GET_PAIR) {
            call = abi.encodeWithSignature("getPair(address,address)", token, quote);
        } else if (v.lookup == LOOKUP_GET_POOL_VOLATILE) {
            call = abi.encodeWithSignature("getPool(address,address,bool)", token, quote, false);
        } else if (v.lookup == LOOKUP_GET_POOL_FEE) {
            call = abi.encodeWithSignature("getPool(address,address,uint24)", token, quote, r.fee);
        } else if (v.lookup == LOOKUP_GET_POOL_TICK) {
            call = abi.encodeWithSignature("getPool(address,address,int24)", token, quote, r.tickSpacing);
        } else if (v.lookup == LOOKUP_POOL_BY_PAIR) {
            call = abi.encodeWithSignature("poolByPair(address,address)", token, quote);
        } else {
            // v4: a hookless pool. Its state must show it was initialised (a nonzero price).
            if (r.tickSpacing <= 0 || r.fee > 1_000_000) revert VenueNotAllowed();
            (uint160 sqrtP,) = _v4State(v.factory, _v4Key(token, quote, r));
            return sqrtP == 0 ? address(0) : v.factory;
        }
        (bool ok, bytes memory out) = v.factory.staticcall(call);
        if (!ok || out.length < 32) return address(0);
        address pool = abi.decode(out, (address));
        return pool.code.length == 0 ? address(0) : pool;
    }

    function _v4Key(address token, address quote, Route calldata r) internal pure returns (IPoolManagerD.PoolKey memory) {
        address q = r.native ? address(0) : quote;
        (address c0, address c1) = token < q ? (token, q) : (q, token);
        return IPoolManagerD.PoolKey(c0, c1, r.fee, r.tickSpacing, address(0));
    }

    function _v4State(address manager, IPoolManagerD.PoolKey memory key) internal view returns (uint160 sqrtP, uint128 liq) {
        bytes32 stateSlot = keccak256(abi.encodePacked(keccak256(abi.encode(key)), V4_POOLS_SLOT));
        sqrtP = uint160(uint256(IPoolManagerD(manager).extsload(stateSlot)));
        liq = uint128(uint256(IPoolManagerD(manager).extsload(bytes32(uint256(stateSlot) + V4_LIQUIDITY_OFFSET))));
    }

    /// @dev The pool's depth on the quote side and its price: the quote-asset worth of one coin unit is num / den, or
    ///      (num / den)^2 when `squared` (a concentrated pool's square-root price, kept exact).
    function _state(Venue memory v, address pool, address token, address quote, Route calldata r)
        internal
        view
        returns (uint256 depth, uint256 num, uint256 den, bool squared)
    {
        if (v.swapKind == SWAP_V2 || v.swapKind == SWAP_V2_PRICED) {
            // Not a Camelot stable pair (priced by another curve than x*y=k; Opus 5.5 audit, OP-9). Pools without
            // stableSwap() (Aerodrome's, refused as stable by their factory lookup) answer nothing here.
            (bool isCamelot, bytes memory st) = pool.staticcall(abi.encodeWithSignature("stableSwap()"));
            if (isCamelot && st.length == 32 && abi.decode(st, (uint256)) != 0) revert VenueNotAllowed();
            (bool ok, bytes memory out) = pool.staticcall(abi.encodeWithSignature("getReserves()"));
            if (!ok || out.length < 64) revert VenueNotAllowed();
            (uint256 r0, uint256 r1) = abi.decode(out, (uint256, uint256));
            (uint256 rQuote, uint256 rCoin) = IPairD(pool).token0() == quote ? (r0, r1) : (r1, r0);
            if (rCoin == 0) revert ThinPool(0, 1);
            return (rQuote, rQuote, rCoin, false);
        }
        uint160 sqrtP;
        uint128 liq;
        bool quoteIs0;
        if (v.swapKind == SWAP_V4) {
            IPoolManagerD.PoolKey memory key = _v4Key(token, quote, r);
            (sqrtP, liq) = _v4State(v.factory, key);
            quoteIs0 = key.currency0 != token;
        } else {
            string memory sig = v.lookup == LOOKUP_POOL_BY_PAIR ? "globalState()" : "slot0()";
            (bool ok, bytes memory out) = pool.staticcall(abi.encodeWithSignature(sig));
            if (!ok || out.length < 32) revert VenueNotAllowed();
            sqrtP = uint160(abi.decode(out, (uint256)));
            liq = IV3PoolD(pool).liquidity();
            quoteIs0 = IV3PoolD(pool).token0() == quote;
        }
        if (sqrtP == 0) revert ThinPool(0, 1);
        // Virtual reserves at the current price: x = L / sqrtP, y = L * sqrtP (Q96). Price of token0 in token1: sqrtP^2.
        // One coin in the quote asset: (sqrtP / Q96)^2 when the coin is token0, (Q96 / sqrtP)^2 when it is token1.
        if (quoteIs0) return (Math.mulDiv(liq, Q96, sqrtP), Q96, sqrtP, true);
        return (Math.mulDiv(liq, sqrtP, Q96), sqrtP, Q96, true);
    }

    // ── Swaps: every call is built here ───────────────────────────────────

    /// @dev Swaps exactly `amountIn` (held here) in `pool`: the quote asset for `coin` when `buying`, else `coin` for the
    ///      quote asset, paid to `to`.
    function _swap(
        Venue memory v,
        address pool,
        Route calldata r,
        address coin,
        address quote,
        bool buying,
        uint256 amountIn,
        address to
    ) internal {
        (address tokenIn, address tokenOut) = buying ? (quote, coin) : (coin, quote);
        if (v.swapKind == SWAP_V2 || v.swapKind == SWAP_V2_PRICED) {
            IERC20(tokenIn).safeTransfer(pool, amountIn);
            (bool ok, bytes memory out) = pool.staticcall(abi.encodeWithSignature("getReserves()"));
            if (!ok || out.length < 64) revert VenueNotAllowed();
            (uint256 r0, uint256 r1) = abi.decode(out, (uint256, uint256));
            bool inIs0 = IPairD(pool).token0() == tokenIn;
            (uint256 rIn, uint256 rOut) = inIs0 ? (r0, r1) : (r1, r0);
            uint256 got = IERC20(tokenIn).balanceOf(pool) - rIn; // measured: a coin that taxes transfers is priced right
            uint256 outAmt;
            if (v.swapKind == SWAP_V2) {
                uint256 inWithFee = got * (10_000 - v.feeBps);
                outAmt = inWithFee * rOut / (rIn * 10_000 + inWithFee);
            } else {
                outAmt = ISolidlyPairD(pool).getAmountOut(got, tokenIn);
            }
            (uint256 o0, uint256 o1) = inIs0 ? (uint256(0), outAmt) : (outAmt, uint256(0));
            IPairD(pool).swap(o0, o1, to, "");
        } else if (v.swapKind == SWAP_V3) {
            bool zeroForOne = IV3PoolD(pool).token0() == tokenIn;
            _activePool = pool;
            IV3PoolD(pool).swap(
                to, zeroForOne, int256(amountIn), zeroForOne ? MIN_SQRT_PRICE_PLUS_ONE : MAX_SQRT_PRICE_MINUS_ONE,
                abi.encode(tokenIn, amountIn)
            );
            _activePool = address(0);
        } else {
            IPoolManagerD.PoolKey memory key = _v4Key(coin, quote, r);
            // A native pool's quote side is native: what's paid in is unwrapped first, what comes out is wrapped after.
            address cIn = r.native && buying ? address(0) : tokenIn;
            address cOut = r.native && !buying ? address(0) : tokenOut;
            // Only this trade's native coin is wrapped after: any forced in earlier stays out of it (Opus 5.5 audit, OP-4).
            uint256 nativeBefore = address(this).balance;
            if (cIn == address(0)) IWrappedNativeD(WRAPPED).withdraw(amountIn);
            _activePool = pool;
            IPoolManagerD(pool).unlock(abi.encode(key, cIn == key.currency0, cIn, cOut, amountIn, cOut == address(0) ? address(this) : to));
            _activePool = address(0);
            // Native left here (a buy's unused input, or a sale's output) is wrapped again and stays here: the caller
            // measures it (a refund to the owner, or the sale's proceeds).
            uint256 native = address(this).balance - nativeBefore;
            if (native > 0) IWrappedNativeD(WRAPPED).deposit{value: native}();
        }
    }

    /// @dev The Settler 0x's registry names now for AllowanceHolder trades. Where this contract was deployed without 0x
    ///      the registry is address zero and the call reverts; while 0x has that Settler paused, the registry reverts.
    function _settler() internal view returns (address) {
        return ISettlerRegistryD(ZEROEX_REGISTRY).ownerOf(SETTLER_FEATURE);
    }

    /// @dev Swaps exactly `amountIn` of `tokenIn` (held here) through 0x: AllowanceHolder is approved for that amount and
    ///      lends it to `settler` for this call only, then the approval is taken back. What 0x pays goes where the
    ///      calldata says (a buy: the hold; a sale: here); the caller measures what reached the hold or this contract, so
    ///      calldata paying anyone else delivers nothing and is refused.
    function _swap0x(address settler, address tokenIn, uint256 amountIn, bytes calldata data) internal {
        IERC20(tokenIn).forceApprove(ZEROEX_ALLOWANCE_HOLDER, amountIn);
        IAllowanceHolderD(ZEROEX_ALLOWANCE_HOLDER).exec(settler, tokenIn, amountIn, payable(settler), data);
        IERC20(tokenIn).forceApprove(ZEROEX_ALLOWANCE_HOLDER, 0);
    }

    /// @dev The v3 callbacks (Uniswap v3 and Aerodrome Slipstream, PancakeSwap v3, Algebra): only from the pool this
    ///      contract is swapping in right now, and it pays only the input it was given, never more.
    function uniswapV3SwapCallback(int256 d0, int256 d1, bytes calldata data) external {
        _payPool(d0, d1, data);
    }

    function pancakeV3SwapCallback(int256 d0, int256 d1, bytes calldata data) external {
        _payPool(d0, d1, data);
    }

    function algebraSwapCallback(int256 d0, int256 d1, bytes calldata data) external {
        _payPool(d0, d1, data);
    }

    function _payPool(int256 d0, int256 d1, bytes calldata data) internal {
        if (msg.sender != _activePool || _activePool == address(0)) revert NotAllowed();
        (address tokenIn, uint256 amountIn) = abi.decode(data, (address, uint256));
        uint256 owed = d0 > 0 ? uint256(d0) : d1 > 0 ? uint256(d1) : 0;
        if (owed == 0 || owed > amountIn || (d0 > 0 && d1 > 0)) revert NotAllowed();
        IERC20(tokenIn).safeTransfer(msg.sender, owed);
    }

    /// @notice Uniswap v4's callback, only from the PoolManager and only during this contract's own swap.
    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != _activePool || _activePool == address(0)) revert NotAllowed();
        (IPoolManagerD.PoolKey memory key, bool zeroForOne, address cIn, address cOut, uint256 amountIn, address to) =
            abi.decode(data, (IPoolManagerD.PoolKey, bool, address, address, uint256, address));
        int256 delta = IPoolManagerD(msg.sender).swap(
            key,
            IPoolManagerD.SwapParams({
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
        if (cIn == address(0)) {
            IPoolManagerD(msg.sender).settle{value: owed}();
        } else {
            IPoolManagerD(msg.sender).sync(cIn);
            IERC20(cIn).safeTransfer(msg.sender, owed);
            IPoolManagerD(msg.sender).settle();
        }
        if (dOut > 0) IPoolManagerD(msg.sender).take(cOut, to, uint256(uint128(dOut)));
        return "";
    }
}
