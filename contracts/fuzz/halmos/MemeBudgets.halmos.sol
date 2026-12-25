// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {RektBullMemeBudgets} from "../../contracts/RektBullMemeBudgets.sol";
import {MockWrappedNative} from "../../contracts/test/MemeMocks.sol";
import {MockFourToken, MockCloner, MockFourManager} from "../../contracts/test/BudgetMocks.sol";

/**
 * Halmos (a16z's symbolic checker) on Meme Budgets' limits: each check_ holds for every value of its arguments, not
 * only the ones a fuzzer tried. Halmos counts a path that reverts as passing (and a check whose every path reverts as
 * an error), so a check either asserts what holds after a call that went through, or makes the call that must fail
 * with a low-level call and asserts it failed. The same four.meme stand-ins as test/MemeBudgets.invariant.t.sol: one budget, open, with
 * one buy already made.
 *
 *   halmos --contract MemeBudgetsHalmos     (from contracts/; scripts/halmos.mjs runs every check, as CI does)
 */
contract MemeBudgetsHalmos is Test {
    RektBullMemeBudgets budgets;
    MockWrappedNative wbnb;
    MockFourManager manager;
    address coin;
    address owner = address(0xA11CE);
    address executor = address(0xE0);
    uint256 id;
    uint64 validUntil;

    uint128 constant PER_TRADE = 1 ether;
    uint128 constant PERIOD_MAX = 2 ether;
    uint128 constant TOTAL_MAX = 3 ether;
    uint32 constant PERIOD = 1 hours;

    function setUp() public {
        wbnb = new MockWrappedNative();
        manager = new MockFourManager();
        manager.setRate(1000);
        vm.deal(address(manager), 1e30);
        MockFourToken impl = new MockFourToken();
        coin = new MockCloner().clone(address(impl));
        MockFourToken(coin).init(address(manager), 1e36, address(wbnb));
        manager.list(coin);
        address[] memory impls = new address[](1);
        impls[0] = address(impl);
        RektBullMemeBudgets.Config memory c;
        c.feeWallet = address(0xFEE);
        c.feeBps = 100;
        c.wrapped = address(wbnb);
        c.fourMemeManager = address(manager);
        c.fourMemeTokenImplementations = impls;
        budgets = new RektBullMemeBudgets(c);

        vm.deal(address(this), 100 ether);
        wbnb.deposit{value: 100 ether}();
        wbnb.transfer(owner, 100 ether);
        vm.startPrank(owner);
        wbnb.approve(address(budgets), type(uint256).max);
        validUntil = uint64(block.timestamp + 10 days);
        id = budgets.openBudget(RektBullMemeBudgets.BudgetParams({
            executor: executor, quote: address(wbnb), perTradeMax: PER_TRADE, periodMax: PERIOD_MAX, periodSecs: PERIOD,
            maxBuys: 2, totalMax: TOTAL_MAX, maxMcap: 1e38, validUntil: validUntil, maxLossBps: 5_000
        }));
        vm.stopPrank();
        vm.prank(executor);
        budgets.buy(id, coin, 1, 0.5 ether, 1);
    }

    /// Every budget that opens is within the contract's limits: a term of at most 30 days, a period of 1 hour to 7
    /// days, 1 to 32 buys a period, per trade <= period <= total, a loss of at most 100%, and a price ceiling.
    function check_openedWithinLimits(
        uint128 perTrade, uint128 periodMax, uint32 periodSecs, uint8 maxBuys, uint128 totalMax, uint256 maxMcap,
        uint64 until, uint16 lossBps
    ) public {
        vm.prank(owner);
        uint256 newId = budgets.openBudget(RektBullMemeBudgets.BudgetParams({
            executor: executor, quote: address(wbnb), perTradeMax: perTrade, periodMax: periodMax, periodSecs: periodSecs,
            maxBuys: maxBuys, totalMax: totalMax, maxMcap: maxMcap, validUntil: until, maxLossBps: lossBps
        }));
        (address o, uint64 v, uint16 l, uint8 b,, uint32 ps,, uint128 pt, uint128 pm, uint128 tm, uint128 used, uint256 mc) =
            budgets.budgets(newId);
        assertEq(o, owner);
        assertGt(v, block.timestamp);
        assertLe(v, block.timestamp + 30 days);
        assertLe(l, 10_000);
        assertTrue(b >= 1 && b <= 32);
        assertTrue(ps >= 1 hours && ps <= 7 days);
        assertTrue(pt > 0 && pt <= pm && pm <= tm);
        assertEq(used, 0);
        assertTrue(mc > 0);
    }

    /// Nobody but the budget's executor buys with it, whatever they send.
    function check_onlyExecutorBuys(address caller, address token, uint8 venue, uint256 amountIn, uint256 minOut) public {
        vm.assume(caller != executor);
        vm.prank(caller);
        (bool ok,) = address(budgets).call(abi.encodeCall(RektBullMemeBudgets.buy, (id, token, venue, amountIn, minOut)));
        assertFalse(ok);
    }

    /// The executor's buy goes through only within the budget: at most the per-trade limit, before the budget's end,
    /// within its total, and with its period (what the last hour spent) at most the period's limit.
    function check_buyWithinLimits(uint256 amountIn, uint32 later) public {
        vm.warp(block.timestamp + later);
        uint256 before = wbnb.balanceOf(owner);
        vm.prank(executor);
        budgets.buy(id, coin, 1, amountIn, 1);
        assertLe(amountIn, PER_TRADE);
        assertLe(block.timestamp, validUntil);
        (,,,,,,,,,, uint128 used,) = budgets.budgets(id);
        assertLe(used, TOTAL_MAX);
        if (later <= PERIOD) assertLe(0.5 ether + amountIn, PERIOD_MAX); // the setUp's buy is still in the period
        assertLe(before - wbnb.balanceOf(owner), amountIn); // never more of the owner's money than the trade
    }

    /// A second buy in the same period over its count (two a period here) never goes through.
    function check_periodCount(uint256 a, uint256 b, uint32 gap) public {
        vm.assume(gap <= PERIOD / 2);
        vm.prank(executor);
        budgets.buy(id, coin, 1, a, 1);
        vm.warp(block.timestamp + gap);
        vm.prank(executor);
        (bool ok,) = address(budgets).call(abi.encodeCall(RektBullMemeBudgets.buy, (id, coin, 1, b, 1)));
        assertFalse(ok); // three buys within one period
    }

    /// Nobody but the position's executor sells it, and nobody sells it after its sale window (the budget's end and
    /// 30 days).
    function check_onlyExecutorSellsInTime(address caller, uint256 amount, uint256 minOut, uint64 later) public {
        vm.warp(block.timestamp + later);
        vm.prank(caller);
        budgets.sell(owner, coin, 1, amount, minOut);
        assertEq(caller, executor);
        assertLe(block.timestamp, uint256(validUntil) + 30 days);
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
        uint256 held = MockFourToken(coin).balanceOf(hold);
        uint256 before = MockFourToken(coin).balanceOf(owner);
        vm.prank(owner);
        (bool ok,) = address(budgets).call(abi.encodeCall(RektBullMemeBudgets.withdraw, (coin)));
        assertTrue(ok);
        assertEq(MockFourToken(coin).balanceOf(hold), 0);
        assertEq(MockFourToken(coin).balanceOf(owner) - before, held);
    }
}
