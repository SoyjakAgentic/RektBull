// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {Test} from "forge-std/Test.sol";
import {RektBullDexBudgets} from "../../contracts/RektBullDexBudgets.sol";
import {DexInvWrapped, DexInvCoin, DexInvPair, DexInvFactory} from "../../contracts/test/DexInvariantMocks.sol";

/**
 * Halmos (a16z's symbolic checker) on DEX Budgets' limits: each check_ holds for every value of its arguments. Halmos
 * counts a path that reverts as passing (and a check whose every path reverts as an error), so a check either asserts
 * what holds after a call that went through, or makes the call that must fail with a low-level call and asserts it
 * failed. The same
 * Uniswap v2-style stand-ins as test/DexBudgets.invariant.t.sol: one budget, open, with one buy already made. (The
 * checker's signature itself isn't proved here: Halmos can't reason about ECDSA, so a symbolic signature could
 * "recover" to anyone. The fuzzers try forged and reused signatures: test/DexBudgets.invariant.t.sol.)
 */
contract DexBudgetsHalmos is Test {
    RektBullDexBudgets budgets;
    DexInvWrapped weth;
    address coin;
    address owner = address(0xA11CE);
    address executor = address(0xE0);
    uint256 constant CHECKER_KEY = 0xC4EC4E;
    uint256 id;
    uint64 validUntil;
    RektBullDexBudgets.Route route = RektBullDexBudgets.Route({venue: 1, fee: 0, tickSpacing: 0, native: false});

    uint128 constant PER_TRADE = 1 ether;

    function setUp() public {
        weth = new DexInvWrapped();
        DexInvFactory factory = new DexInvFactory();
        vm.deal(address(this), 200 ether);
        weth.deposit{value: 200 ether}();
        DexInvCoin c = new DexInvCoin();
        DexInvPair pair = new DexInvPair(address(c), address(weth), 30);
        factory.setPair(address(c), address(weth), address(pair));
        c.mint(address(pair), 100e24);
        weth.transfer(address(pair), 100 ether);
        pair.sync();
        coin = address(c);
        RektBullDexBudgets.Venue[] memory venues = new RektBullDexBudgets.Venue[](1);
        venues[0] = RektBullDexBudgets.Venue({lookup: 1, swapKind: 1, feeBps: 30, factory: address(factory)});
        RektBullDexBudgets.Config memory cfg;
        cfg.feeWallet = address(0xFEE);
        cfg.feeBps = 100;
        cfg.wrapped = address(weth);
        cfg.venues = venues;
        budgets = new RektBullDexBudgets(cfg);

        weth.transfer(owner, 100 ether);
        vm.startPrank(owner);
        weth.approve(address(budgets), type(uint256).max);
        validUntil = uint64(block.timestamp + 10 days);
        id = budgets.openBudget(_params(PER_TRADE, 2 ether, 1 hours, 2, 3 ether, 1e38, 1 ether, 2_000, validUntil, 5_000));
        vm.stopPrank();
        uint64 deadline = uint64(block.timestamp + 5 minutes);
        bytes32 digest = budgets.checkDigest(id, coin, route, false, 0.5 ether, 1, 0, deadline, keccak256(""));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(CHECKER_KEY, digest);
        vm.prank(executor);
        budgets.buy(id, coin, route, 0.5 ether, 1, deadline, abi.encodePacked(r, s, v), "");
    }

    function _params(
        uint128 perTrade, uint128 periodMax, uint32 periodSecs, uint8 maxBuys, uint128 totalMax, uint256 maxMcap,
        uint128 minLiquidity, uint16 impactBps, uint64 until, uint16 lossBps
    ) internal view returns (RektBullDexBudgets.BudgetParams memory) {
        return RektBullDexBudgets.BudgetParams({
            executor: executor, checker: vm.addr(CHECKER_KEY), quote: address(weth), perTradeMax: perTrade,
            periodMax: periodMax, periodSecs: periodSecs, maxBuys: maxBuys, totalMax: totalMax, maxMcap: maxMcap,
            minLiquidity: minLiquidity, maxImpactBps: impactBps, validUntil: until, maxLossBps: lossBps
        });
    }

    /// Every budget that opens is within the contract's limits: a term of at most 30 days, a period of 1 hour to 7
    /// days, 1 to 32 buys a period, per trade <= period <= total, a loss of at most 100%, a price impact of at most
    /// 20%, a pool depth and a price ceiling.
    function check_openedWithinLimits(
        uint128 perTrade, uint128 periodMax, uint32 periodSecs, uint8 maxBuys, uint128 totalMax, uint256 maxMcap,
        uint128 minLiquidity, uint16 impactBps, uint64 until, uint16 lossBps
    ) public {
        vm.prank(owner);
        uint256 newId = budgets.openBudget(
            _params(perTrade, periodMax, periodSecs, maxBuys, totalMax, maxMcap, minLiquidity, impactBps, until, lossBps)
        );
        (address o, uint64 v, uint16 l, uint16 imp, uint8 b,, uint32 ps,,, uint128 pt, uint128 pm, uint128 tm,
            uint128 used, uint256 liq, uint256 mc) = budgets.budgets(newId);
        assertEq(o, owner);
        assertGt(v, block.timestamp);
        assertLe(v, block.timestamp + 30 days);
        assertLe(l, 10_000);
        assertTrue(imp >= 1 && imp <= 2_000);
        assertTrue(b >= 1 && b <= 32);
        assertTrue(ps >= 1 hours && ps <= 7 days);
        assertTrue(pt > 0 && pt <= pm && pm <= tm);
        assertEq(used, 0);
        assertTrue(liq > 0 && mc > 0);
    }

    /// Nobody but the budget's executor buys with it, whatever they send (a checker's signature included).
    function check_onlyExecutorBuys(
        address caller, address token, uint256 amountIn, uint256 minOut, uint64 deadline, bytes memory sig, bytes memory data
    ) public {
        vm.assume(caller != executor);
        vm.prank(caller);
        (bool ok,) = address(budgets).call(
            abi.encodeCall(RektBullDexBudgets.buy, (id, token, route, amountIn, minOut, deadline, sig, data))
        );
        assertFalse(ok);
    }

    /// No buy over the per-trade limit or after the budget's end goes through, whoever signed it.
    function check_buyWithinTradeAndTerm(uint256 amountIn, uint32 later, uint64 deadline, bytes memory sig) public {
        vm.assume(amountIn > PER_TRADE || uint256(later) > validUntil - block.timestamp);
        vm.warp(block.timestamp + later);
        vm.prank(executor);
        (bool ok,) = address(budgets).call(abi.encodeCall(RektBullDexBudgets.buy, (id, coin, route, amountIn, 1, deadline, sig, "")));
        assertFalse(ok);
    }

    /// Nobody but the position's executor sells it, and nobody sells it after its sale window (the budget's end and
    /// 30 days), whoever signed it.
    function check_onlyExecutorSellsInTime(address caller, uint256 amount, uint64 later, uint64 deadline, bytes memory sig)
        public
    {
        vm.assume(caller != executor || uint256(later) > validUntil + 30 days - block.timestamp);
        vm.warp(block.timestamp + later);
        vm.prank(caller);
        (bool ok,) = address(budgets).call(abi.encodeCall(RektBullDexBudgets.sell, (owner, coin, route, amount, 1, deadline, sig, "")));
        assertFalse(ok);
    }

    /// The owner's withdrawal is never blocked: at any time, with the budget open, ended or cancelled, every coin in
    /// their hold reaches them.
    function check_withdrawNeverBlocked(uint64 later, bool cancel) public {
        vm.warp(block.timestamp + later);
        if (cancel) {
            vm.prank(owner);
            budgets.cancelBudget(id);
        }
        address hold = budgets.holdOf(owner);
        uint256 held = DexInvCoin(coin).balanceOf(hold);
        uint256 before = DexInvCoin(coin).balanceOf(owner);
        vm.prank(owner);
        (bool ok,) = address(budgets).call(abi.encodeCall(RektBullDexBudgets.withdraw, (coin)));
        assertTrue(ok);
        assertEq(DexInvCoin(coin).balanceOf(hold), 0);
        assertEq(DexInvCoin(coin).balanceOf(owner) - before, held);
    }
}
