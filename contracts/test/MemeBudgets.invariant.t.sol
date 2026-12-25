// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {RektBullMemeBudgets} from "../contracts/RektBullMemeBudgets.sol";
import {RektBullMemeHold} from "../contracts/RektBullMemeHold.sol";
import {MockWrappedNative} from "../contracts/test/MemeMocks.sol";
import {MockFourToken, MockCloner, MockFourManager} from "../contracts/test/BudgetMocks.sol";

/**
 * Drives the Meme Budgets contract with random sequences of budgets opened and cancelled, the executor's buys and
 * sales at random sizes while four.meme's curve price moves, an attacker's buys and sales, and owners withdrawing
 * from their holds (through the contract and straight from the hold). It records what each budget spent and each sale
 * owed and delivered, for the invariants below.
 */
contract BudgetHandler is Test {
    RektBullMemeBudgets public budgets;
    MockWrappedNative public wbnb;
    MockFourManager public manager;
    address public feeWallet;
    address public attacker = address(0xBAD);
    address[3] public users = [address(0xA11CE), address(0xB0B), address(0xCA401)];
    address[3] public coins;

    uint256[] public ids;
    mapping(uint256 => uint256[]) internal buyAt;
    mapping(uint256 => uint256[]) internal buyAmount;
    mapping(uint256 => uint256) public spentBy; // amountIn of every successful buy, per budget
    uint256 public periodBreaches; // a buy that took a budget's rolling period over its amount or count: must stay 0
    uint256 public floorBreaches; // a sale that paid an owner less than its floor: must stay 0
    uint256 public unauthorizedSuccesses; // must stay 0
    uint256 public grossQuote; // the quote asset that went through buys (what left owners) and sales (before the fee)
    uint256 public buys;
    uint256 public sales;

    constructor(RektBullMemeBudgets b, MockWrappedNative w, MockFourManager m, address[3] memory cs, address fw) {
        budgets = b; wbnb = w; manager = m; coins = cs; feeWallet = fw;
        // Wrapped here and handed over (not deposited under a prank), so Medusa, whose pranks don't move a call's value
        // from the pranked address, starts from the same state (fuzz/medusa/).
        vm.deal(address(this), 3000 ether);
        w.deposit{value: 3000 ether}();
        for (uint256 i; i < 3; ++i) {
            w.transfer(users[i], 1000 ether);
            vm.prank(users[i]);
            w.approve(address(b), type(uint256).max);
        }
        vm.deal(attacker, 10 ether);
    }

    function open(uint256 who, uint256 perTrade, uint256 buysMax, uint256 lossBps) external {
        who = bound(who, 0, 2);
        perTrade = bound(perTrade, 1e15, 1 ether);
        RektBullMemeBudgets.BudgetParams memory p = RektBullMemeBudgets.BudgetParams({
            executor: address(this), quote: address(wbnb), perTradeMax: uint128(perTrade), periodMax: uint128(perTrade * 3),
            periodSecs: 1 hours, maxBuys: uint8(bound(buysMax, 1, 32)), totalMax: uint128(perTrade * 10),
            maxMcap: 1e38, validUntil: uint64(block.timestamp + 10 days), maxLossBps: uint16(bound(lossBps, 0, 10_000))
        });
        vm.prank(users[who]);
        ids.push(budgets.openBudget(p));
    }

    function buy(uint256 idx, uint256 coin, uint256 amount) external {
        if (ids.length == 0) return;
        uint256 id = ids[bound(idx, 0, ids.length - 1)];
        address token = coins[bound(coin, 0, 2)];
        (address owner,,,,,,, uint128 perTrade, uint128 periodMax,,,) = budgets.budgets(id);
        if (owner == address(0)) return;
        amount = bound(amount, 1, perTrade);
        uint256 before = wbnb.balanceOf(owner);
        try budgets.buy(id, token, 1, amount, 1) {
            ++buys;
            spentBy[id] += amount;
            grossQuote += before - wbnb.balanceOf(owner);
            buyAt[id].push(block.timestamp);
            buyAmount[id].push(amount);
            (,,, uint8 maxBuys,,,,,,,,) = budgets.budgets(id);
            uint256 used;
            uint256 count;
            for (uint256 i; i < buyAt[id].length; ++i) {
                if (buyAt[id][i] + 1 hours >= block.timestamp) { used += buyAmount[id][i]; ++count; }
            }
            if (used > periodMax || count > maxBuys) ++periodBreaches;
        } catch {}
    }

    function sell(uint256 who, uint256 coin, uint256 part, uint256 priceMove) external {
        address owner = users[bound(who, 0, 2)];
        address token = coins[bound(coin, 0, 2)];
        (uint256 budgetId,,, uint16 lossBps,,, uint128 cost, uint128 amount) = budgets.positions(owner, token);
        if (budgetId == 0) return;
        manager.setRate(bound(priceMove, 200, 5000)); // coins per wei: from 5x the opening price to a fifth of it
        uint256 held = MockFourToken(token).balanceOf(budgets.holdOf(owner));
        if (held < amount) { cost = uint128(uint256(cost) * held / amount); amount = uint128(held); }
        if (amount == 0) return;
        uint256 sellAmount = bound(part, 1, amount);
        uint256 costShare = uint256(cost) * sellAmount / amount;
        uint256 floor = (costShare * (10_000 - lossBps) + 9_999) / 10_000;
        uint256 before = wbnb.balanceOf(owner);
        uint256 feeBefore = wbnb.balanceOf(feeWallet);
        try budgets.sell(owner, token, 1, sellAmount, 1) {
            ++sales;
            uint256 got = wbnb.balanceOf(owner) - before;
            grossQuote += got + (wbnb.balanceOf(feeWallet) - feeBefore);
            if (got < floor) ++floorBreaches;
        } catch {}
        manager.setRate(1000);
    }

    function attackerBuy(uint256 idx, uint256 coin, uint256 amount) external {
        if (ids.length == 0) return;
        uint256 id = ids[bound(idx, 0, ids.length - 1)];
        vm.prank(attacker);
        try budgets.buy(id, coins[bound(coin, 0, 2)], 1, bound(amount, 1, 1 ether), 1) { ++unauthorizedSuccesses; } catch {}
    }

    function attackerSell(uint256 who, uint256 coin) external {
        address owner = users[bound(who, 0, 2)];
        address token = coins[bound(coin, 0, 2)];
        (,,,,,,, uint128 amount) = budgets.positions(owner, token);
        if (amount == 0) return;
        vm.prank(attacker);
        try budgets.sell(owner, token, 1, amount, 1) { ++unauthorizedSuccesses; } catch {}
        address hold = budgets.holdOf(owner);
        if (hold.code.length == 0) return;
        vm.prank(attacker);
        try RektBullMemeHold(hold).send(token, attacker, 1) { ++unauthorizedSuccesses; } catch {}
    }

    function withdraw(uint256 who, uint256 coin, bool direct, uint256 part) external {
        address owner = users[bound(who, 0, 2)];
        address token = coins[bound(coin, 0, 2)];
        address hold = budgets.holdOf(owner);
        if (hold.code.length == 0) return;
        uint256 held = MockFourToken(token).balanceOf(hold);
        vm.prank(owner);
        if (direct) {
            if (held == 0) return;
            RektBullMemeHold(hold).send(token, owner, bound(part, 1, held));
        } else {
            budgets.withdraw(token);
        }
    }

    function cancel(uint256 idx) external {
        if (ids.length == 0) return;
        uint256 id = ids[bound(idx, 0, ids.length - 1)];
        (address owner,,,,,,,,,,,) = budgets.budgets(id);
        if (owner == address(0)) return;
        vm.prank(owner);
        budgets.cancelBudget(id);
    }

    function wait(uint256 secs) external { vm.warp(block.timestamp + bound(secs, 1, 3 hours)); }

    function idCount() external view returns (uint256) { return ids.length; }
    function idAt(uint256 i) external view returns (uint256) { return ids[i]; }
}

contract MemeBudgetsInvariantTest is Test {
    RektBullMemeBudgets budgets;
    MockWrappedNative wbnb;
    MockFourManager manager;
    BudgetHandler handler;
    address feeWallet = address(0xFEE);
    address bystander = address(0xB1);
    address[3] coins;

    function setUp() public {
        wbnb = new MockWrappedNative();
        manager = new MockFourManager();
        manager.setRate(1000);
        vm.deal(address(manager), 1e30);
        MockFourToken impl = new MockFourToken();
        MockCloner cloner = new MockCloner();
        for (uint256 i; i < 3; ++i) {
            address c = cloner.clone(address(impl));
            MockFourToken(c).init(address(manager), 1e36, address(wbnb));
            manager.list(c); // four.meme's manager made it
            coins[i] = c;
        }
        address[] memory impls = new address[](1);
        impls[0] = address(impl);
        RektBullMemeBudgets.Config memory c;
        c.feeWallet = feeWallet;
        c.feeBps = 100;
        c.wrapped = address(wbnb);
        c.fourMemeManager = address(manager);
        c.fourMemeTokenImplementations = impls;
        budgets = new RektBullMemeBudgets(c);
        handler = new BudgetHandler(budgets, wbnb, manager, coins, feeWallet);
        // A bystander who has approved the contract but opened no budget.
        vm.deal(address(this), 10 ether);
        wbnb.deposit{value: 10 ether}();
        wbnb.transfer(bystander, 10 ether);
        vm.prank(bystander);
        wbnb.approve(address(budgets), type(uint256).max);
        targetContract(address(handler));
    }

    /// The handler's honest path really buys and sells (so the invariants aren't passing on nothing).
    function test_handlerTrades() public {
        handler.open(0, 0.1 ether, 5, 5000);
        handler.buy(0, 0, 0.1 ether);
        handler.buy(0, 0, 0.1 ether);
        assertEq(handler.buys(), 2);
        handler.sell(0, 0, 1e30, 1000); // the same price: 98% of the cost back, over the 50% floor
        assertEq(handler.sales(), 1);
        handler.sell(0, 0, 1e30, 5000); // a fifth of the price: under the floor, refused
        assertEq(handler.floorBreaches(), 0);
    }

    /// The contract holds nothing between transactions.
    function invariant_holdsNothing() public view {
        assertEq(wbnb.balanceOf(address(budgets)), 0);
        for (uint256 i; i < 3; ++i) assertEq(MockFourToken(coins[i]).balanceOf(address(budgets)), 0);
        assertEq(address(budgets).balance, 0);
    }

    /// No budget ever spent more than its total, and its record matches what was spent.
    function invariant_neverOverTotal() public view {
        uint256 n = handler.idCount();
        for (uint256 i; i < n; ++i) {
            uint256 id = handler.idAt(i);
            (address owner,,,,,,,,, uint128 totalMax, uint128 totalUsed,) = budgets.budgets(id);
            if (owner == address(0)) continue; // cancelled
            assertLe(totalUsed, totalMax);
            assertEq(totalUsed, handler.spentBy(id));
        }
    }

    /// No buy took a budget's rolling period over its amount or its count.
    function invariant_periodHeld() public view {
        assertEq(handler.periodBreaches(), 0);
    }

    /// No sale ever paid an owner less than those coins' cost less the budget's maxLossBps.
    function invariant_neverBelowFloor() public view {
        assertEq(handler.floorBreaches(), 0);
    }

    /// The fee wallet got at most 1% of what went through.
    function invariant_feeAtMostOnePercent() public view {
        assertLe(wbnb.balanceOf(feeWallet) * 100, handler.grossQuote() + 100);
    }

    /// Only the executor a budget names ever bought or sold, and nobody but the owner took from a hold.
    function invariant_noUnauthorizedTrade() public view {
        assertEq(handler.unauthorizedSuccesses(), 0);
    }

    /// Someone who approved the contract but opened no budget never loses a wei.
    function invariant_bystanderUntouched() public view {
        assertEq(wbnb.balanceOf(bystander), 10 ether);
    }
}
