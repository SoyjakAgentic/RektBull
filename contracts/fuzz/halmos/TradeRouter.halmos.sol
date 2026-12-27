// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {Test} from "forge-std/Test.sol";
import {RektBullTradeRouter} from "../contracts/RektBullTradeRouter.sol";
import {MockERC20, MockFeed, MockVenue} from "../contracts/test/Mocks.sol";

/**
 * Halmos (a16z's symbolic checker) on the Trade Router's limits (docs/AUDIT_BRIEF.md, section 3): each check_ holds for
 * every value of its arguments. The stand-ins of test/TradeRouter.invariant.t.sol: USDC at $1 and WETH at $3,000
 * (Chainlink-style feeds), and an exchange paying any rate, to the router or to someone else. One user with limits of
 * $1,000 a trade and $3,000 a day for 10 days, who has already bought once. Halmos counts a reverting path as passing,
 * so each check asserts what holds after a call that went through, or makes the call that must fail with a low-level
 * call and asserts it failed.
 */
contract TradeRouterHalmos is Test {
    RektBullTradeRouter router;
    MockERC20 usdc;
    MockERC20 weth;
    MockVenue venue;
    address feeWallet = address(0xFEE);
    address user = address(0xA11CE);
    address attacker = address(0xBAD);
    uint128 constant PER_TRADE = 1_000e8;
    uint128 constant PER_PERIOD = 3_000e8;
    uint64 until;
    uint256 bought;
    uint256 start;

    function setUp() public {
        vm.warp(1_800_000_000);
        start = 1_800_000_000;
        usdc = new MockERC20("USD Coin", "USDC", 6);
        weth = new MockERC20("Wrapped Ether", "WETH", 18);
        MockFeed usdcFeed = new MockFeed(8, 1e8);
        MockFeed wethFeed = new MockFeed(8, 3000e8);
        venue = new MockVenue();
        address[] memory venues = new address[](1);
        venues[0] = address(venue);
        address[] memory tokens = new address[](2);
        tokens[0] = address(usdc);
        tokens[1] = address(weth);
        address[] memory feeds = new address[](2);
        feeds[0] = address(usdcFeed);
        feeds[1] = address(wethFeed);
        uint256[] memory ages = new uint256[](2);
        ages[0] = 1000 days; // the prices never go stale here: time moves, the checks are about the limits
        ages[1] = 1000 days;
        router = new RektBullTradeRouter(feeWallet, 100, 200, address(0), address(0), venues, tokens, feeds, ages);
        usdc.mint(user, 1e12);
        vm.startPrank(user);
        usdc.approve(address(router), type(uint256).max);
        weth.approve(address(router), type(uint256).max);
        until = uint64(block.timestamp + 10 days);
        router.setLimits(PER_TRADE, PER_PERIOD, 1 days, until);
        router.swap(_buy(500e6, uint256(1e30) / 3000, address(router)));
        vm.stopPrank();
        bought = router.boughtByRouter(user, address(weth));
    }

    /// The exchange's rate for a buy (WETH units per 1e18 USDC units): the reference price, 1% and 3% under it (the
    /// bound is 2%), or 5% over it. A symbolic rate makes every product nonlinear, which the solvers can't finish.
    function _rate(uint8 r) internal pure returns (uint256) {
        uint256 fair = uint256(1e30) / 3000;
        if (r % 4 == 0) return fair;
        if (r % 4 == 1) return fair * 99 / 100;
        if (r % 4 == 2) return fair * 97 / 100;
        return fair * 105 / 100;
    }

    /// A buy's size: $1, at the per-trade limit, $1 over it, and the rest of the day's limit. A symbolic size meets
    /// mulDiv(out, amountIn, amountIn) in the credit, which the solvers can't finish either; the time is symbolic.
    function _amount(uint8 a) internal pure returns (uint256) {
        if (a % 4 == 0) return 1e6;
        if (a % 4 == 1) return 1_000e6;
        if (a % 4 == 2) return 1_001e6;
        return 2_500e6;
    }

    /// USDC to WETH through the exchange, paying `rate` (WETH units per 1e18 USDC units) to `to`.
    function _buy(uint256 amountIn, uint256 rate, address to) internal view returns (RektBullTradeRouter.SwapParams memory) {
        uint256 toTrade = amountIn - amountIn * 100 / 10_000;
        return RektBullTradeRouter.SwapParams({
            tokenIn: address(usdc), tokenOut: address(weth), amountIn: amountIn, minAmountOut: 0, venue: address(venue),
            spender: address(venue), deadline: block.timestamp + 60,
            venueCalldata: abi.encodeCall(MockVenue.swap, (address(usdc), address(weth), toTrade, rate, to))
        });
    }

    /// A buy that goes through is within the per-trade and per-period limits and the grant, pays the fee (1%) and
    /// nothing more to the fee wallet, sends the output only to the user, and leaves the router holding nothing.
    function check_aBuyKeepsEveryLimit(uint8 a, uint8 r, bool payElsewhere, uint32 dt) public {
        uint256 amountIn = _amount(a);
        uint256 rate = _rate(r);
        vm.warp(block.timestamp + dt);
        uint256 spentBefore = router.spentThisPeriodUsd(user);
        uint256 started = router.periodStartedAt(user);
        (uint256 usdcBefore, uint256 wethBefore, uint256 feeBefore) = (usdc.balanceOf(user), weth.balanceOf(user), usdc.balanceOf(feeWallet));
        vm.prank(user);
        uint256 out = router.swap(_buy(amountIn, rate, payElsewhere ? attacker : address(router)));
        assert(block.timestamp <= until);
        assert(weth.balanceOf(user) - wethBefore == out);
        assert(weth.balanceOf(attacker) == 0);
        assert(usdc.balanceOf(feeWallet) - feeBefore == amountIn / 100);
        assert(usdcBefore - usdc.balanceOf(user) == amountIn);
        assert(usdc.balanceOf(address(router)) == 0 && weth.balanceOf(address(router)) == 0);
        uint256 spent = router.spentThisPeriodUsd(user);
        assert(spent <= PER_PERIOD);
        uint256 counted = router.periodStartedAt(user) == started ? spent - spentBefore : spent;
        assert(counted <= PER_TRADE);
        // At least the reference price less 2%: USD (8 decimals) = USDC units x 100; WETH = USD x 1e26 / (3,000e8 x 1e8).
        uint256 traded = amountIn - amountIn / 100;
        assert(out >= (traded * 100 * 1e26 / 3e19) * 9_800 / 10_000);
    }

    /// After revoke(), or once the grant has ended, no counted trade goes through, at any time.
    function check_noTradeOnceStopped(bool revokeIt, uint32 dt, uint256 amountIn, uint256 rate) public {
        if (revokeIt) {
            vm.prank(user);
            router.revoke();
        } else {
            vm.assume(uint256(dt) > until - block.timestamp);
        }
        vm.warp(block.timestamp + dt);
        vm.prank(user);
        (bool ok,) = address(router).call(abi.encodeCall(RektBullTradeRouter.swap, (_buy(amountIn, rate, address(router)))));
        assert(!ok);
    }

    /// Nobody trades the user's tokens: the router takes the input only from the caller, so whatever anyone else
    /// calls, the user's balances don't move.
    function check_noOneElseMovesTheUsersTokens(address caller, uint256 amountIn, uint256 rate, bool payElsewhere) public {
        vm.assume(caller != user && caller != address(router));
        (uint256 u0, uint256 w0) = (usdc.balanceOf(user), weth.balanceOf(user));
        vm.prank(caller);
        (bool ok,) = address(router).call(abi.encodeCall(RektBullTradeRouter.swap, (_buy(amountIn, rate, payElsewhere ? attacker : address(router)))));
        ok;
        assert(usdc.balanceOf(user) == u0 && weth.balanceOf(user) == w0);
    }

    /// Limits are accepted only within the contract's bounds: a grant of at most 30 days, per trade at most per
    /// period, nothing zero.
    function check_limitsWithinBounds(address who, uint128 perTrade, uint128 perPeriod, uint32 period, uint64 validUntil) public {
        vm.prank(who);
        router.setLimits(perTrade, perPeriod, period, validUntil);
        (uint128 t, uint128 pp, uint32 s, uint64 v) = router.limits(who);
        assert(t == perTrade && pp == perPeriod && s == period && v == validUntil);
        assert(perTrade > 0 && perPeriod >= perTrade && period > 0);
        assert(validUntil > block.timestamp && validUntil <= block.timestamp + 30 days);
    }

    /// Selling back what the router bought is exempt only up to what it bought: the credit falls by exactly the
    /// exempt part, and the rest counts towards the limits (H-1 and M-1's credits).
    function check_anExemptSaleSpendsItsCredit(uint256 amountIn) public {
        vm.assume(amountIn > 0 && amountIn <= 1e19);
        uint256 rate = 3000e6; // USDC units per 1e18 WETH units: the reference price
        weth.mint(user, amountIn);
        uint256 spentBefore = router.spentThisPeriodUsd(user);
        uint256 toTrade = amountIn - amountIn * 100 / 10_000;
        RektBullTradeRouter.SwapParams memory p = RektBullTradeRouter.SwapParams({
            tokenIn: address(weth), tokenOut: address(usdc), amountIn: amountIn, minAmountOut: 0, venue: address(venue),
            spender: address(venue), deadline: block.timestamp + 60,
            venueCalldata: abi.encodeCall(MockVenue.swap, (address(weth), address(usdc), toTrade, rate, address(router)))
        });
        vm.prank(user);
        router.swap(p);
        uint256 exempt = amountIn < bought ? amountIn : bought;
        assert(router.boughtByRouter(user, address(weth)) == bought - exempt);
        assert(router.spentThisPeriodUsd(user) == spentBefore + (amountIn > bought ? router.valueUsd(address(weth), amountIn - bought) : 0));
    }

    /// setLimits, setOperator and revoke take exact calldata: a call forwarded by a Safe's fallback handler (with its
    /// 20 extra bytes), or any other extra bytes, is refused and changes nothing (second Opus audit, TS2-5).
    function check_exactCalldataOnly(bytes calldata extra, uint8 which) public {
        vm.assume(extra.length > 0);
        bytes memory base;
        if (which % 3 == 0) base = abi.encodeCall(RektBullTradeRouter.setLimits, (1e20, 1e20, 1 days, uint64(block.timestamp + 1 days)));
        else if (which % 3 == 1) base = abi.encodeCall(RektBullTradeRouter.revoke, ());
        else base = abi.encodeCall(RektBullTradeRouter.setOperator, (attacker));
        vm.prank(user);
        (bool ok,) = address(router).call(bytes.concat(base, extra));
        assert(!ok);
        (uint128 t, uint128 pp,, uint64 v) = router.limits(user);
        assert(t == PER_TRADE && pp == PER_PERIOD && v == until);
        assert(router.operatorOf(user) == address(0));
    }

    /// New limits while the grant is live keep the sell credit only if neither limit is lower; lower limits end it
    /// (second Opus audit, TS2-3), as does a grant after the last one ended (M-1).
    function check_lowerLimitsEndTheCredit(uint128 perTrade, uint128 perPeriod, uint32 dt) public {
        uint256 nowT = start + dt; // kept, not re-read: under via-IR a read of block.timestamp may outlive the warp
        vm.warp(nowT);
        uint64 newUntil = uint64(nowT + 1 days);
        bool live = nowT < until; // setLimits sees the grant as ended once validUntil <= now
        vm.prank(user);
        router.setLimits(perTrade, perPeriod, 1 days, newUntil);
        uint256 credit = router.boughtByRouter(user, address(weth));
        if (live && perTrade >= PER_TRADE && perPeriod >= PER_PERIOD) assert(credit == bought);
        else assert(credit == 0);
    }
}
