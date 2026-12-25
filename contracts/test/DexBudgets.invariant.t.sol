// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {Test} from "forge-std/Test.sol";
import {RektBullDexBudgets} from "../contracts/RektBullDexBudgets.sol";
import {RektBullMemeHold} from "../contracts/RektBullMemeHold.sol";
import {DexInvWrapped, DexInvCoin, DexInvPair, DexInvFactory} from "../contracts/test/DexInvariantMocks.sol";

/**
 * Drives the DEX Budgets contract with random sequences of budgets opened and cancelled, the executor's buys and sales
 * (each with the checker's signature of that exact trade) while anyone moves the pools' prices, an attacker's trades
 * (signed by the checker, but not the executor), trades signed by another key, signatures used again, positions ended,
 * owners withdrawing from their holds (through the contract and straight from the hold), and time passing, past the
 * budgets' ends and their sale windows. It records what each budget spent and each sale owed and delivered, for the
 * invariants below. One Uniswap v2-style venue: the pools are the point here, not each venue's swap (those are tried
 * against the real pools on copies of the chains, test/dexBudgets.test.js).
 */
contract DexBudgetHandler is Test {
    RektBullDexBudgets public budgets;
    DexInvWrapped public weth;
    address public feeWallet;
    uint256 internal immutable checkerKey;
    uint256 internal constant OTHER_KEY = 0xBADC0DE;
    address public attacker = address(0xBAD);
    address[3] public users = [address(0xA11CE), address(0xB0B), address(0xCA401)];
    address[3] public coins;
    address[3] public pairs;

    uint256[] public ids;
    mapping(uint256 => uint256[]) internal buyAt;
    mapping(uint256 => uint256[]) internal buyAmount;
    mapping(uint256 => uint256) public spentBy; // amountIn of every successful buy, per budget
    uint256 public periodBreaches; // a buy that took a budget's rolling period over its amount or count: must stay 0
    uint256 public floorBreaches; // a sale that paid an owner less than its floor: must stay 0
    uint256 public lateSales; // a sale after the position's sale window: must stay 0
    uint256 public lateBuys; // a buy after its budget's end: must stay 0
    uint256 public unauthorizedSuccesses; // a trade by anyone but the executor, or not signed by the checker, or a
    // signature used twice, or a hold paying anyone but its owner: must stay 0
    uint256 public blockedWithdrawals; // an owner's withdrawal, cancel or end of a position that reverted: must stay 0
    uint256 public grossQuote; // the quote asset that went through buys (what left owners) and sales (before the fee)
    uint256 public buys;
    uint256 public sales;

    // The last trade that went through, to be sent again with the same signature.
    bytes internal lastCall;

    RektBullDexBudgets.Route internal route = RektBullDexBudgets.Route({venue: 1, fee: 0, tickSpacing: 0, native: false});

    constructor(RektBullDexBudgets b, DexInvWrapped w, address[3] memory cs, address[3] memory ps, address fw, uint256 ck) {
        budgets = b; weth = w; coins = cs; pairs = ps; feeWallet = fw; checkerKey = ck;
        // Wrapped here and handed over (not deposited under a prank), so Medusa, whose pranks don't move a call's value
        // from the pranked address, starts from the same state (fuzz/medusa/).
        vm.deal(address(this), 3020 ether);
        w.deposit{value: 3020 ether}();
        for (uint256 i; i < 3; ++i) {
            w.transfer(users[i], 1000 ether);
            vm.prank(users[i]);
            w.approve(address(b), type(uint256).max);
        }
        w.transfer(attacker, 20 ether);
        for (uint256 i; i < 3; ++i) DexInvCoin(cs[i]).mint(attacker, 1e30);
    }

    function _sign(uint256 key, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }

    function _budget(uint256 id)
        internal
        view
        returns (address owner, uint64 validUntil, uint8 maxBuys, uint32 periodSecs, uint128 perTrade, uint128 periodMax, uint128 totalUsed)
    {
        (owner, validUntil,,, maxBuys,, periodSecs,,, perTrade, periodMax,, totalUsed,,) = budgets.budgets(id);
    }

    function _position(address owner, address token)
        internal
        view
        returns (uint256 budgetId, uint16 lossBps, uint64 sellUntil, uint32 trades, uint128 cost, uint128 amount)
    {
        (budgetId,,,, lossBps,, sellUntil, trades, cost, amount) = budgets.positions(owner, token);
    }

    function open(uint256 who, uint256 perTrade, uint256 buysMax, uint256 lossBps, uint256 shape, uint256 periodHours) external {
        // At most 6 live budgets at a time, so each one trades often enough for its limits to bind.
        if (_live() >= 6) return;
        who = _bound(who, 0, 2);
        perTrade = _bound(perTrade, 1e15, 1 ether);
        // Shapes in which each limit binds: the period's amount at 1 to 3 trades, the total at 1 to 3 periods, the count
        // often at 1 to 3 buys, a period of an hour half the time (so the total binds across periods), and a tight price
        // impact one time in five.
        uint256 periodMax = perTrade * (1 + shape % 3);
        uint256 totalMax = periodMax * (1 + (shape / 3) % 3);
        uint256 maxBuys = buysMax % 2 == 0 ? 1 + buysMax % 3 : _bound(buysMax, 1, 32);
        uint256 impact = shape % 5 == 0 ? _bound(shape / 15, 1, 2_000) : 2_000;
        RektBullDexBudgets.BudgetParams memory p = RektBullDexBudgets.BudgetParams({
            executor: address(this), checker: vm.addr(checkerKey), quote: address(weth), perTradeMax: uint128(perTrade),
            periodMax: uint128(periodMax), periodSecs: uint32((periodHours % 2 == 0 ? 1 : _bound(periodHours, 1, 48)) * 1 hours), maxBuys: uint8(maxBuys),
            totalMax: uint128(totalMax), maxMcap: 1e38, minLiquidity: 1 ether, maxImpactBps: uint16(impact),
            validUntil: uint64(block.timestamp + _bound(periodHours / 48, 1, 30) * 1 days), maxLossBps: uint16(_bound(lossBps, 0, 10_000))
        });
        vm.prank(users[who]);
        ids.push(budgets.openBudget(p));
    }

    function _live() internal view returns (uint256 n) {
        for (uint256 i; i < ids.length; ++i) {
            (address owner,,,,,,) = _budget(ids[i]);
            if (owner != address(0)) ++n;
        }
    }

    /// A live budget, from `idx` on (0 if none).
    function _pick(uint256 idx) internal view returns (uint256) {
        for (uint256 j; j < ids.length; ++j) {
            uint256 id = ids[(idx + j) % ids.length];
            (address owner,,,,,,) = _budget(id);
            if (owner != address(0)) return id;
        }
        return 0;
    }

    /// A coin the budget can buy, from `coin` on: its owner's position in it is free, or the budget's own (else `coin`).
    function _coinFor(uint256 id, address owner, uint256 coin) internal view returns (address) {
        for (uint256 j; j < 3; ++j) {
            address t = coins[(coin + j) % 3];
            (uint256 budgetId,,,,,) = _position(owner, t);
            if (budgetId == 0 || budgetId == id) return t;
        }
        return coins[coin % 3];
    }

    /// One buy in four is signed by another key than the checker's: refused. Buys come three times as often as each
    /// other step (buy, buyAgain, buySmall), so a budget's limits bind within its life.
    function buy(uint256 idx, uint256 coin, uint256 amount, uint256 forge) external { _buy(idx, coin, amount, forge); }

    function buyAgain(uint256 idx, uint256 coin, uint256 amount) external { _buy(idx, coin, amount, 1); }

    function buySmall(uint256 idx, uint256 coin) external { _buy(idx, coin, 0, 1); } // a tenth of the most a trade may be

    function _buy(uint256 idx, uint256 coin, uint256 amount, uint256 forge) internal {
        uint256 id = _pick(idx);
        if (id == 0) return;
        bool forged = forge % 4 == 0;
        (address owner, uint64 validUntil,, uint32 periodSecs, uint128 perTrade, uint128 periodMax, uint128 totalUsed) = _budget(id);
        address token = _coinFor(id, owner, coin);
        // Often a tenth of the most a trade may be, so a period's count binds before its amount does.
        amount = amount % 3 == 0 ? perTrade / 10 : _bound(amount, 1, perTrade);
        uint64 deadline = uint64(block.timestamp + 5 minutes);
        bytes32 digest = budgets.checkDigest(id, token, route, false, amount, 1, totalUsed, deadline, keccak256(""));
        bytes memory sig = _sign(forged ? OTHER_KEY : checkerKey, digest);
        uint256 before = weth.balanceOf(owner);
        try budgets.buy(id, token, route, amount, 1, deadline, sig, "") {
            if (forged) { ++unauthorizedSuccesses; return; }
            ++buys;
            if (block.timestamp > validUntil) ++lateBuys;
            spentBy[id] += amount;
            grossQuote += before - weth.balanceOf(owner);
            buyAt[id].push(block.timestamp);
            buyAmount[id].push(amount);
            lastCall = abi.encodeCall(RektBullDexBudgets.buy, (id, token, route, amount, 1, deadline, sig, ""));
            (,, uint8 maxBuys,,,,) = _budget(id);
            uint256 used;
            uint256 count;
            for (uint256 i; i < buyAt[id].length; ++i) {
                if (buyAt[id][i] + periodSecs >= block.timestamp) { used += buyAmount[id][i]; ++count; }
            }
            if (used > periodMax || count > maxBuys) ++periodBreaches;
        } catch {}
    }

    /// One sale in four is signed by another key than the checker's: refused.
    function sell(uint256 who, uint256 coin, uint256 part, uint256 forge) external {
        bool forged = forge % 4 == 0;
        address owner = users[_bound(who, 0, 2)];
        address token = coins[_bound(coin, 0, 2)];
        (uint256 budgetId, uint16 lossBps, uint64 sellUntil, uint32 trades, uint128 cost, uint128 amount) = _position(owner, token);
        if (budgetId == 0) return;
        uint256 held = DexInvCoin(token).balanceOf(budgets.holdOf(owner));
        // The contract counts what the hold still has (the owner may have withdrawn some straight from it).
        (uint256 c, uint256 a) = held < amount ? (uint256(cost) * held / amount, held) : (uint256(cost), uint256(amount));
        if (a == 0) return;
        uint256 sellAmount = _bound(part, 1, a);
        uint256 costShare = c * sellAmount / a;
        uint256 floor = (costShare * (10_000 - lossBps) + 9_999) / 10_000;
        uint64 deadline = uint64(block.timestamp + 5 minutes);
        uint256 seq = (uint256(trades) << 128) | amount;
        bytes32 digest = budgets.checkDigest(budgetId, token, route, true, sellAmount, 1, seq, deadline, keccak256(""));
        bytes memory sig = _sign(forged ? OTHER_KEY : checkerKey, digest);
        uint256 before = weth.balanceOf(owner);
        uint256 feeBefore = weth.balanceOf(feeWallet);
        try budgets.sell(owner, token, route, sellAmount, 1, deadline, sig, "") {
            if (forged) { ++unauthorizedSuccesses; return; }
            ++sales;
            uint256 got = weth.balanceOf(owner) - before;
            grossQuote += got + (weth.balanceOf(feeWallet) - feeBefore);
            if (got < floor) ++floorBreaches;
            if (block.timestamp > sellUntil) ++lateSales;
            lastCall = abi.encodeCall(RektBullDexBudgets.sell, (owner, token, route, sellAmount, 1, deadline, sig, ""));
        } catch {}
    }

    /// Anyone trades in a pool, moving its price: up to as much again of either side.
    function movePrice(uint256 coin, bool up, uint256 size) external {
        uint256 i = _bound(coin, 0, 2);
        DexInvPair pair = DexInvPair(pairs[i]);
        (uint112 r0, uint112 r1,) = pair.getReserves();
        bool wethIs0 = pair.token0() == address(weth);
        (uint256 rW, uint256 rC) = wethIs0 ? (uint256(r0), uint256(r1)) : (uint256(r1), uint256(r0));
        // Up: WETH in for coins. Down: coins in for WETH. At most what the attacker has, and never more than doubles a side.
        uint256 amountIn = up ? _bound(size, 1e15, rW) : _bound(size, 1e15, rC);
        address tokenIn = up ? address(weth) : coins[i];
        if (IERC20Like(tokenIn).balanceOf(attacker) < amountIn) return;
        (uint256 rIn, uint256 rOut) = up ? (rW, rC) : (rC, rW);
        uint256 out = amountIn * 9_970 * rOut / (rIn * 10_000 + amountIn * 9_970);
        if (out == 0 || out >= rOut) return;
        if (!up && rW - out < 1 ether) return; // keep each pool a little WETH deep
        vm.prank(attacker);
        IERC20Like(tokenIn).transfer(address(pair), amountIn);
        bool outIs0 = up ? !wethIs0 : wethIs0;
        vm.prank(attacker);
        pair.swap(outIs0 ? out : 0, outIs0 ? 0 : out, attacker, "");
    }

    /// The attacker sends trades the checker signed for the executor: refused, whoever sends them.
    function attackerTrade(uint256 idx, uint256 who, uint256 coin, uint256 amount) external {
        address token = coins[_bound(coin, 0, 2)];
        uint64 deadline = uint64(block.timestamp + 5 minutes);
        if (ids.length > 0) {
            uint256 id = ids[_bound(idx, 0, ids.length - 1)];
            (address owner,,,, uint128 perTrade,, uint128 totalUsed) = _budget(id);
            if (owner != address(0)) {
                uint256 a = _bound(amount, 1, perTrade);
                bytes memory sig = _sign(checkerKey, budgets.checkDigest(id, token, route, false, a, 1, totalUsed, deadline, keccak256("")));
                vm.prank(attacker);
                try budgets.buy(id, token, route, a, 1, deadline, sig, "") { ++unauthorizedSuccesses; } catch {}
            }
        }
        address o = users[_bound(who, 0, 2)];
        (uint256 budgetId,,, uint32 trades,, uint128 held) = _position(o, token);
        if (budgetId != 0 && held > 0) {
            bytes memory sig = _sign(checkerKey, budgets.checkDigest(budgetId, token, route, true, held, 1, (uint256(trades) << 128) | held, deadline, keccak256("")));
            vm.prank(attacker);
            try budgets.sell(o, token, route, held, 1, deadline, sig, "") { ++unauthorizedSuccesses; } catch {}
        }
        address hold = budgets.holdOf(o);
        if (hold.code.length == 0) return;
        vm.prank(attacker);
        try RektBullMemeHold(hold).send(token, attacker, 1) { ++unauthorizedSuccesses; } catch {}
    }

    /// The last trade that went through, sent again with its signature: refused (each signature is good once).
    function replay() external {
        if (lastCall.length == 0) return;
        (bool ok,) = address(budgets).call(lastCall);
        if (ok) ++unauthorizedSuccesses;
    }

    function withdraw(uint256 who, uint256 coin, bool direct, uint256 part) external {
        address owner = users[_bound(who, 0, 2)];
        address token = coins[_bound(coin, 0, 2)];
        address hold = budgets.holdOf(owner);
        if (hold.code.length == 0) return;
        uint256 held = DexInvCoin(token).balanceOf(hold);
        vm.prank(owner);
        if (direct) {
            if (held == 0) return;
            try RektBullMemeHold(hold).send(token, owner, _bound(part, 1, held)) {} catch { ++blockedWithdrawals; }
        } else {
            try budgets.withdraw(token) {} catch { ++blockedWithdrawals; }
        }
    }

    function endPosition(uint256 who, uint256 coin) external {
        address owner = users[_bound(who, 0, 2)];
        address token = coins[_bound(coin, 0, 2)];
        (uint256 budgetId,,,,,) = _position(owner, token);
        if (budgetId == 0) return;
        vm.prank(owner);
        try budgets.endPosition(token) {} catch { ++blockedWithdrawals; }
    }

    /// One call in eight, so budgets live long enough to trade.
    function cancel(uint256 idx) external {
        if (ids.length == 0 || idx % 8 != 0) return;
        idx /= 8;
        uint256 id = ids[_bound(idx, 0, ids.length - 1)];
        (address owner,,,,,,) = _budget(id);
        if (owner == address(0)) return;
        vm.prank(owner);
        try budgets.cancelBudget(id) {} catch { ++blockedWithdrawals; }
    }

    function wait(uint256 secs) external { vm.warp(block.timestamp + _bound(secs, 1, 3 hours)); }

    /// Days at a time, one call in eight (so budgets trade before they end): past budgets' ends (up to 30 days) and their
    /// sale windows (30 days after).
    function waitDays(uint256 d) external {
        if (d % 8 != 0) return;
        vm.warp(block.timestamp + _bound(d / 8, 1, 20) * 1 days);
    }

    function idCount() external view returns (uint256) { return ids.length; }
    function idAt(uint256 i) external view returns (uint256) { return ids[i]; }
    function userAt(uint256 i) external view returns (address) { return users[i]; }
}

interface IERC20Like {
    function balanceOf(address) external view returns (uint256);
    function transfer(address, uint256) external returns (bool);
}

contract DexBudgetsInvariantTest is Test {
    RektBullDexBudgets budgets;
    DexInvWrapped weth;
    DexBudgetHandler handler;
    address feeWallet = address(0xFEE);
    address bystander = address(0xB1);
    uint256 constant CHECKER_KEY = 0xC4EC4E;
    address[3] coins;
    address[3] pairs;

    function setUp() public {
        weth = new DexInvWrapped();
        DexInvFactory factory = new DexInvFactory();
        vm.deal(address(this), 310 ether);
        weth.deposit{value: 310 ether}();
        for (uint256 i; i < 3; ++i) {
            DexInvCoin c = new DexInvCoin();
            DexInvPair pair = new DexInvPair(address(c), address(weth), 30);
            factory.setPair(address(c), address(weth), address(pair));
            // 100 WETH deep, at 1e6 coins a WETH.
            c.mint(address(pair), 100e24);
            weth.transfer(address(pair), 100 ether);
            pair.sync();
            coins[i] = address(c);
            pairs[i] = address(pair);
        }
        RektBullDexBudgets.Venue[] memory venues = new RektBullDexBudgets.Venue[](1);
        venues[0] = RektBullDexBudgets.Venue({lookup: 1, swapKind: 1, feeBps: 30, factory: address(factory)});
        RektBullDexBudgets.Config memory cfg;
        cfg.feeWallet = feeWallet;
        cfg.feeBps = 100;
        cfg.wrapped = address(weth);
        cfg.venues = venues;
        budgets = new RektBullDexBudgets(cfg);
        handler = new DexBudgetHandler(budgets, weth, coins, pairs, feeWallet, CHECKER_KEY);
        // A bystander who has approved the contract but opened no budget.
        weth.transfer(bystander, 10 ether);
        vm.prank(bystander);
        weth.approve(address(budgets), type(uint256).max);
        targetContract(address(handler));
    }

    /// The handler's honest path really buys and sells (so the invariants aren't passing on nothing), and its attacks
    /// are refused.
    function test_handlerTrades() public {
        handler.open(0, 0.1 ether, 5, 5000, 8, 1); // 3 trades a period, 9 in all, 5 buys a period
        handler.buy(0, 0, 0.1 ether, 1);
        handler.buy(0, 0, 0.1 ether, 1);
        assertEq(handler.buys(), 2);
        handler.replay();
        handler.buy(0, 0, 0.1 ether, 0);
        handler.attackerTrade(0, 0, 0, 0.1 ether);
        assertEq(handler.unauthorizedSuccesses(), 0);
        handler.sell(0, 0, 1e30, 1); // the same price: about 96% of the cost back, over the 50% floor
        assertEq(handler.sales(), 1);
        handler.buy(0, 1, 0.1 ether, 1);
        handler.movePrice(1, false, 99e24); // the pool's coins about doubled, about a quarter of the price: under the floor, refused
        handler.sell(0, 1, 1e30, 1);
        assertEq(handler.sales(), 1);
        handler.waitDays(160); // 20 days
        handler.waitDays(160);
        handler.wait(1); // past the sale window
        handler.movePrice(1, true, 40 ether); // back to about 80% of the price: over the floor, but too late
        handler.sell(0, 1, 1e30, 1);
        assertEq(handler.sales(), 1);
        handler.endPosition(0, 1);
        handler.withdraw(0, 1, false, 0);
        assertEq(handler.blockedWithdrawals(), 0);
        assertEq(handler.floorBreaches() + handler.lateSales() + handler.periodBreaches(), 0);
    }

    /// The contract holds nothing between transactions.
    function invariant_holdsNothing() public view {
        assertEq(weth.balanceOf(address(budgets)), 0);
        for (uint256 i; i < 3; ++i) assertEq(DexInvCoin(coins[i]).balanceOf(address(budgets)), 0);
        assertEq(address(budgets).balance, 0);
    }

    /// No budget ever spent more than its total, and its record matches what was spent.
    function invariant_neverOverTotal() public view {
        uint256 n = handler.idCount();
        for (uint256 i; i < n; ++i) {
            uint256 id = handler.idAt(i);
            (address owner,,,,,,,,,, , uint128 totalMax, uint128 totalUsed,,) = budgets.budgets(id);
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

    /// No buy after its budget's end.
    function invariant_noBuyAfterEnd() public view {
        assertEq(handler.lateBuys(), 0);
    }

    /// No sale after its position's sale window (the budget's end and SELL_GRACE).
    function invariant_noSaleAfterWindow() public view {
        assertEq(handler.lateSales(), 0);
    }

    /// The fee wallet got at most 1% of what went through.
    function invariant_feeAtMostOnePercent() public view {
        assertLe(weth.balanceOf(feeWallet) * 100, handler.grossQuote() + 100);
    }

    /// Only the executor a budget names ever traded, only with the checker's signature, each signature once, and nobody
    /// but the owner took from a hold.
    function invariant_noUnauthorizedTrade() public view {
        assertEq(handler.unauthorizedSuccesses(), 0);
    }

    /// An owner's withdrawal, cancel or end of a position never reverted.
    function invariant_ownerNeverBlocked() public view {
        assertEq(handler.blockedWithdrawals(), 0);
    }

    /// The coins went only to holds (and the pools, and whoever traded in them): never to the executor, the checker or
    /// the fee wallet.
    function invariant_coinsOnlyToHolds() public view {
        for (uint256 i; i < 3; ++i) {
            DexInvCoin c = DexInvCoin(coins[i]);
            assertEq(c.balanceOf(address(handler)), 0);
            assertEq(c.balanceOf(vm.addr(CHECKER_KEY)), 0);
            assertEq(c.balanceOf(feeWallet), 0);
        }
    }

    /// Someone who approved the contract but opened no budget never loses a wei.
    function invariant_bystanderUntouched() public view {
        assertEq(weth.balanceOf(bystander), 10 ether);
    }
}
