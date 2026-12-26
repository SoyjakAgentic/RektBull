// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {Test} from "forge-std/Test.sol";
import {RektBullTradeRouter} from "../contracts/RektBullTradeRouter.sol";
import {RektBullSafeModule} from "../contracts/RektBullSafeModule.sol";
import {MockERC20, MockFeed, MockVenue} from "../contracts/test/Mocks.sol";
import {TS2ProbeVenue, TS2ExecSafe} from "../contracts/test/TradeSafeAudit2Mocks.sol";

/**
 * Second Opus audit of the Trade Router and the Safe Module (25 December 2026): the proofs that need no fork.
 *
 * Each `test_TS2_n_*` was a finding's proof, which failed against the code as audited; with the fixes it is the
 * finding's regression test, asserting the behaviour the code and the docs now give. Each `test_holds_*` is an attack
 * that was tried and refused. The fork proofs (MetaMask's,
 * Safe's and Coinbase's real contracts, 0x's real AllowanceHolder) are in tradeRouterSafeAudit2.test.js.
 *
 *   npx hardhat test solidity test/TradeRouterSafeAudit2.t.sol
 */
contract TradeRouterSafeAudit2Test is Test {
    RektBullTradeRouter router;
    RektBullSafeModule module;
    MockERC20 usdc;
    MockERC20 weth;
    MockFeed usdcFeed;
    MockFeed wethFeed;
    MockVenue venue;
    TS2ProbeVenue probe;
    address feeWallet = address(0xFEE);
    address user = address(0xA11CE);
    address cold = address(0xC01D);
    address attacker = address(0xBAD);

    uint256 constant BUY_RATE = 1e30 / uint256(3000); // USDC(6) -> WETH(18) at $3,000
    uint256 constant SELL_RATE = 3000e6; // WETH(18) -> USDC(6) at $3,000

    /// The test's clock, kept in storage: under via-IR a local copy of block.timestamp is re-read (as TIMESTAMP) after vm.warp.
    uint256 internal clock;

    function _at(uint256 t) internal {
        clock = t;
        vm.warp(t);
    }

    function _wait(uint256 secs) internal {
        _at(clock + secs);
    }

    function setUp() public {
        _at(1_800_000_000);
        usdc = new MockERC20("USD Coin", "USDC", 6);
        weth = new MockERC20("Wrapped Ether", "WETH", 18);
        usdcFeed = new MockFeed(8, 1e8);
        wethFeed = new MockFeed(8, 3000e8);
        venue = new MockVenue();
        probe = new TS2ProbeVenue();
        address[] memory venues = new address[](2);
        venues[0] = address(venue);
        venues[1] = address(probe);
        address[] memory tokens = new address[](2);
        tokens[0] = address(usdc);
        tokens[1] = address(weth);
        address[] memory feeds = new address[](2);
        feeds[0] = address(usdcFeed);
        feeds[1] = address(wethFeed);
        uint256[] memory ages = new uint256[](2);
        ages[0] = 365 days;
        ages[1] = 365 days;
        router = new RektBullTradeRouter(feeWallet, 100, 200, address(0), address(0), venues, tokens, feeds, ages);
        module = new RektBullSafeModule(router);
        vm.startPrank(user);
        usdc.approve(address(router), type(uint256).max);
        weth.approve(address(router), type(uint256).max);
        vm.stopPrank();
    }

    // ── helpers ───────────────────────────────────────────────────────────

    function _params(MockERC20 tin, MockERC20 tout, uint256 amountIn, uint256 rate, address to)
        internal view returns (RektBullTradeRouter.SwapParams memory)
    {
        uint256 toTrade = amountIn - amountIn / 100;
        return RektBullTradeRouter.SwapParams({
            tokenIn: address(tin), tokenOut: address(tout), amountIn: amountIn, minAmountOut: 0,
            venue: address(venue), spender: address(venue), deadline: clock + 60,
            venueCalldata: abi.encodeCall(MockVenue.swap, (address(tin), address(tout), toTrade, rate, to))
        });
    }

    /// The session key trading for `account` (a delegation, the Safe module or a Coinbase operator: the router sees the account).
    function _swapAs(address account, MockERC20 tin, MockERC20 tout, uint256 amountIn, uint256 rate) internal returns (uint256) {
        RektBullTradeRouter.SwapParams memory p = _params(tin, tout, amountIn, rate, address(router));
        vm.prank(account);
        return router.swap(p);
    }

    function _probeParams(MockERC20 tin, MockERC20 tout, uint256 amountIn, uint256 pull, TS2ProbeVenue.Probe[] memory probes, address to, uint256 give)
        internal view returns (RektBullTradeRouter.SwapParams memory)
    {
        return RektBullTradeRouter.SwapParams({
            tokenIn: address(tin), tokenOut: address(tout), amountIn: amountIn, minAmountOut: 0,
            venue: address(probe), spender: address(probe), deadline: clock + 60,
            venueCalldata: abi.encodeCall(TS2ProbeVenue.run, (address(tin), pull, probes, address(tout), to, give))
        });
    }

    function _fail(string memory why) internal pure {
        assertTrue(false, why);
    }

    function _fresh() internal {
        (, int256 u,,,) = usdcFeed.latestRoundData();
        (, int256 w,,,) = wethFeed.latestRoundData();
        usdcFeed.set(u, clock);
        wethFeed.set(w, clock);
    }

    // ── Findings (regression tests for the fixes) ─────────────────────────

    /// TS2-3 (Low). M-1's impact, through N-3's path: the M-1 proof again, but instead of revoking and starting a new
    /// grant, the user changes their limits to $10 a day while the grant is live (the page's "Save limits"). The credits
    /// earned under the $1,000-a-day grant stay, and cover WETH the user got elsewhere: one $4,800 sale goes through,
    /// exempt, under a $10 limit. Fixed: lower limits end the credits, so the sale counts, and is over the limit.
    function test_TS2_3_lowerLimitsEndTheCreditsSoTokensFromElsewhereCount() public {
        usdc.mint(user, 30_000e6);
        vm.prank(user);
        router.setLimits(500e8, 1000e8, 1 days, uint64(clock + 30 days));
        for (uint256 d; d < 10; ++d) {
            _swapAs(user, usdc, weth, 500e6, BUY_RATE);
            uint256 bal = weth.balanceOf(user);
            vm.prank(user);
            weth.transfer(cold, bal); // moved out, not through the router (N-2)
            _wait(1 days);
        }
        // The user tightens the limits to $10 a day, while the grant is still live.
        vm.prank(user);
        router.setLimits(10e8, 10e8, 1 days, uint64(clock + 7 days));
        weth.mint(user, 10 ether); // the user's own WETH, from elsewhere
        uint256 amountIn = 1.6 ether;
        RektBullTradeRouter.SwapParams memory p = _params(weth, usdc, amountIn, SELL_RATE * 98 / 100, address(router));
        uint256 usd = router.valueUsd(address(weth), amountIn);
        vm.prank(user); // the stolen session key, through the user's account
        try router.swap(p) {
            _fail(string.concat("a $", vm.toString(usd / 1e8), " sale of WETH the user got elsewhere went through, exempt, under a $10 limit"));
        } catch (bytes memory err) {
            assertEq(err, abi.encodeWithSelector(RektBullTradeRouter.OverTradeLimit.selector, usd, 10e8));
        }
    }

    /// TS2-3, what stays: a renewal while the grant is live, at the same limits, keeps the credits (re-review N-3: open
    /// positions stay sellable in one sale), so they add up across renewals, as the NatSpec and SESSION_KEYS.md now say.
    /// A lower limit, an ended grant or revoke() ends them.
    function test_TS2_3_creditsCarryAcrossRenewalsOnlyAtTheSameOrHigherLimits() public {
        usdc.mint(user, 100_000e6);
        uint256 perGrant;
        for (uint256 g; g < 2; ++g) {
            vm.prank(user);
            router.setLimits(500e8, 500e8, 1 days, uint64(clock + 30 days - 600)); // the setup's 10 minutes short (src/routes/trading.js)
            uint256 before = router.boughtByRouter(user, address(weth));
            for (uint256 d; d < 29; ++d) {
                _swapAs(user, usdc, weth, 500e6, BUY_RATE);
                uint256 bal = weth.balanceOf(user);
                vm.prank(user);
                weth.transfer(cold, bal);
                _wait(1 days);
            }
            perGrant = router.boughtByRouter(user, address(weth)) - before;
        }
        assertEq(router.boughtByRouter(user, address(weth)), 2 * perGrant, "a live renewal at the same limits keeps the credit");
        vm.prank(user);
        router.setLimits(500e8, 600e8, 1 days, uint64(clock + 7 days)); // higher: kept
        assertEq(router.boughtByRouter(user, address(weth)), 2 * perGrant, "higher limits keep it");
        vm.prank(user);
        router.setLimits(500e8, 599e8, 1 days, uint64(clock + 7 days)); // lower period limit: ended
        assertEq(router.boughtByRouter(user, address(weth)), 0, "a lower period limit ends it");
        _swapAs(user, usdc, weth, 500e6, BUY_RATE);
        vm.prank(user);
        router.setLimits(499e8, 599e8, 1 days, uint64(clock + 7 days)); // lower per-trade limit: ended
        assertEq(router.boughtByRouter(user, address(weth)), 0, "a lower per-trade limit ends it");
    }

    /// TS2-4 (Low), the ERC-20 side. The page's approvals are sized to the limits at the price on the day they're given
    /// (GET /v1/trading/auto/allowances and the Safe setup: per day x days at amountForUsd now). In a falling market the
    /// limits buy more of the token than was approved. The router refuses a sale over the approval (the token does), so
    /// the exit watcher now sells what the approval allows, exempt, and the rest at a later check (src/trade/exits.js,
    /// sellableNow): this is the sale it sends.
    function test_TS2_4_aStopLossSellsWhatTheApprovalAllows() public {
        address u = address(0xB0B);
        usdc.mint(u, 10_000e6);
        vm.startPrank(u);
        router.setLimits(1000e8, 1000e8, 1 days, uint64(clock + 2 days - 600));
        usdc.approve(address(router), router.amountForUsd(address(usdc), 2000e8));
        weth.approve(address(router), router.amountForUsd(address(weth), 2000e8)); // 0.667 WETH at $3,000
        vm.stopPrank();
        wethFeed.set(2000e8, clock); // the market falls; the limits buy more WETH
        _swapAs(u, usdc, weth, 1000e6, 1e30 / uint256(2000));
        _wait(1 days);
        _fresh();
        _swapAs(u, usdc, weth, 1000e6, 1e30 / uint256(2000));
        wethFeed.set(1600e8, clock); // down 20%: the stop-loss fires
        uint256 position = weth.balanceOf(u);
        assertEq(router.boughtByRouter(u, address(weth)), position, "all of it is exempt");
        uint256 room = weth.allowance(u, address(router));
        assertLt(room, position, "the approval is short of the position");
        // The whole position is refused by the token, not by the router's limits...
        RektBullTradeRouter.SwapParams memory all = _params(weth, usdc, position, 1600e6, address(router));
        vm.prank(u);
        vm.expectRevert();
        router.swap(all);
        // ...and what the approval allows goes through at once, exempt ($1,066 over a $1,000 trade limit).
        RektBullTradeRouter.SwapParams memory p = _params(weth, usdc, room, 1600e6, address(router));
        vm.prank(u);
        router.swap(p);
        assertEq(weth.balanceOf(u), position - room, "the rest waits for the next check");
        assertEq(router.boughtByRouter(u, address(weth)), position - room);
    }

    /// TS2-7 (Info, docs). The NatSpec said an exit is "never blocked" by the limits. The expiry is one of them: once the
    /// grant ends nothing trades, exits included (LimitsOff), until new limits. The docs now say so; this pins it.
    function test_TS2_7_onceTheGrantEndsNothingTradesExitsIncluded() public {
        usdc.mint(user, 1_000e6);
        vm.prank(user);
        router.setLimits(500e8, 1000e8, 1 days, uint64(clock + 1 days));
        _swapAs(user, usdc, weth, 500e6, BUY_RATE);
        uint256 bought = router.boughtByRouter(user, address(weth));
        _wait(1 days + 1);
        _fresh();
        RektBullTradeRouter.SwapParams memory p = _params(weth, usdc, bought, SELL_RATE, address(router));
        vm.prank(user);
        vm.expectRevert(RektBullTradeRouter.LimitsOff.selector);
        router.swap(p);
    }

    // ── Held (these pass: the attack was refused) ─────────────────────────

    /// A hostile venue with the trade's approval tries everything a venue's calldata can reach: re-entering both swaps,
    /// the user's approval to the router, more of the router's input than it was lent, another of the router's tokens,
    /// and the user's own limits. Only its own state changes; the user pays the trade, no more, and keeps their limits.
    function test_holds_aHostileVenueGetsOnlyTheTradesInput() public {
        usdc.mint(user, 1_000e6);
        vm.prank(user);
        router.setLimits(500e8, 1000e8, 1 days, uint64(clock + 7 days));
        uint64 epoch = router.creditEpoch(user);
        usdc.mint(address(router), 7e6); // tokens someone sent to the router by mistake
        weth.mint(address(router), 1e15);
        uint256 amountIn = 100e6;
        uint256 toTrade = amountIn - amountIn / 100;
        RektBullTradeRouter.SwapParams memory inner = _params(usdc, weth, 1e6, BUY_RATE, attacker);
        ISpendStub.SP memory sp;
        TS2ProbeVenue.Probe[] memory probes = new TS2ProbeVenue.Probe[](9);
        probes[0] = TS2ProbeVenue.Probe(address(router), abi.encodeCall(RektBullTradeRouter.swap, (inner)));
        probes[1] = TS2ProbeVenue.Probe(address(router), abi.encodeWithSelector(RektBullTradeRouter.swapWithSpendPermission.selector, sp, inner));
        probes[2] = TS2ProbeVenue.Probe(address(usdc), abi.encodeCall(usdc.transferFrom, (user, address(probe), 1)));
        probes[3] = TS2ProbeVenue.Probe(address(weth), abi.encodeCall(weth.transferFrom, (user, address(probe), 1)));
        probes[4] = TS2ProbeVenue.Probe(address(usdc), abi.encodeCall(usdc.transferFrom, (address(router), address(probe), 1))); // past what it was lent
        probes[5] = TS2ProbeVenue.Probe(address(weth), abi.encodeCall(weth.transferFrom, (address(router), address(probe), 1))); // another token
        probes[6] = TS2ProbeVenue.Probe(address(router), abi.encodeCall(RektBullTradeRouter.setLimits, (type(uint128).max, type(uint128).max, 1, uint64(clock + 1 days))));
        probes[7] = TS2ProbeVenue.Probe(address(router), abi.encodeCall(RektBullTradeRouter.revoke, ()));
        probes[8] = TS2ProbeVenue.Probe(address(router), abi.encodeCall(RektBullTradeRouter.setOperator, (attacker)));
        uint256 fair = router.amountForUsd(address(weth), router.valueUsd(address(usdc), toTrade));
        RektBullTradeRouter.SwapParams memory p = _probeParams(usdc, weth, amountIn, toTrade, probes, address(router), fair * 98 / 100);
        uint256 before = usdc.balanceOf(user);
        vm.prank(user);
        router.swap(p);
        (bool[] memory ok,) = probe.results();
        for (uint256 i; i < 6; ++i) assertFalse(ok[i], string.concat("probe ", vm.toString(i), " went through"));
        assertTrue(ok[6] && ok[7] && ok[8], "setLimits, revoke and setOperator act on the venue's own account");
        (uint128 perTrade,,,) = router.limits(user);
        assertEq(perTrade, 500e8, "the user's limits are theirs");
        assertEq(router.creditEpoch(user), epoch, "the user's credits weren't touched");
        assertEq(router.operatorOf(user), address(0));
        assertEq(before - usdc.balanceOf(user), amountIn, "the user paid the trade, no more");
        assertEq(usdc.balanceOf(address(router)), 7e6, "the stuck USDC is where it was");
        assertEq(weth.balanceOf(address(router)), 1e15, "the stuck WETH is where it was");
        assertEq(usdc.allowance(address(router), address(probe)), 0, "no approval left");
        assertEq(weth.balanceOf(user), fair * 98 / 100, "the user got what the venue paid");
    }

    /// The same venue paying the output elsewhere, short, or taking more than it was lent: every one reverts the trade.
    function test_holds_aHostileVenueCantPayElsewhereShortOrTakeMore() public {
        usdc.mint(user, 1_000e6);
        vm.prank(user);
        router.setLimits(500e8, 1000e8, 1 days, uint64(clock + 7 days));
        usdc.mint(address(router), 50e6); // stuck input it could try to take
        uint256 amountIn = 100e6;
        uint256 toTrade = amountIn - amountIn / 100;
        uint256 fair = router.amountForUsd(address(weth), router.valueUsd(address(usdc), toTrade));
        TS2ProbeVenue.Probe[] memory none = new TS2ProbeVenue.Probe[](0);
        RektBullTradeRouter.SwapParams[3] memory bad = [
            _probeParams(usdc, weth, amountIn, toTrade, none, attacker, fair),
            _probeParams(usdc, weth, amountIn, toTrade, none, address(router), fair * 98 / 100 - 1),
            _probeParams(usdc, weth, amountIn, toTrade + 1, none, address(router), fair)
        ];
        for (uint256 i; i < 3; ++i) {
            vm.prank(user);
            try router.swap(bad[i]) { _fail(string.concat("bad trade ", vm.toString(i), " went through")); } catch {}
        }
        assertEq(usdc.balanceOf(user), 1_000e6);
        assertEq(weth.balanceOf(attacker), 0);
    }

    /// Credits can only be inflated with the attacker's own tokens, which go to the user: a venue paying twice the fair
    /// output makes the credit exactly what the user received, and the sale of it is an ordinary price-checked sale.
    function test_holds_aDonationBuysCreditOnlyForWhatTheUserGot() public {
        usdc.mint(user, 1_000e6);
        vm.prank(user);
        router.setLimits(500e8, 1000e8, 1 days, uint64(clock + 7 days));
        uint256 amountIn = 100e6;
        uint256 toTrade = amountIn - amountIn / 100;
        uint256 fair = router.amountForUsd(address(weth), router.valueUsd(address(usdc), toTrade));
        TS2ProbeVenue.Probe[] memory none = new TS2ProbeVenue.Probe[](0);
        vm.prank(user);
        router.swap(_probeParams(usdc, weth, amountIn, toTrade, none, address(router), 2 * fair));
        assertEq(weth.balanceOf(user), 2 * fair, "the donation went to the user");
        assertEq(router.boughtByRouter(user, address(weth)), weth.balanceOf(user), "the credit is what the user got");
    }

    /// H-1 re-checked: an exempt sale credits nothing, so buy-sell-buy loops stop at the period limit; a sale that is
    /// partly exempt credits only the counted share of its output.
    function test_holds_H1_loopsStopAtTheLimitAndPartialSalesCreditTheCountedShare() public {
        usdc.mint(user, 10_000e6);
        vm.prank(user);
        router.setLimits(500e8, 1000e8, 1 days, uint64(clock + 7 days));
        uint256 w = _swapAs(user, usdc, weth, 500e6, BUY_RATE);
        _swapAs(user, weth, usdc, w, SELL_RATE);
        assertEq(router.boughtByRouter(user, address(usdc)), 0, "an exempt sale's proceeds aren't exempt");
        w = _swapAs(user, usdc, weth, 500e6, BUY_RATE);
        _swapAs(user, weth, usdc, w, SELL_RATE);
        RektBullTradeRouter.SwapParams memory p = _params(usdc, weth, 500e6, BUY_RATE, address(router));
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(RektBullTradeRouter.OverPeriodLimit.selector, 1500e8, 1000e8));
        router.swap(p);
        // Partly exempt: the next day, buy, then sell twice what was bought (half of it the user's own WETH).
        _wait(1 days);
        _fresh();
        w = _swapAs(user, usdc, weth, 100e6, BUY_RATE);
        weth.mint(user, w);
        uint256 out = _swapAs(user, weth, usdc, 2 * w, SELL_RATE);
        assertEq(router.boughtByRouter(user, address(weth)), 0);
        assertEq(router.boughtByRouter(user, address(usdc)), out / 2, "only the counted half of the output is credited");
    }

    /// The period window: over a D-day grant at most D windows can be used, each up to the period limit, however the
    /// trades are timed at the windows' edges (the basis of the permission screen's "up to twice" with no renewal).
    function test_holds_atMostOneWindowPerDayOfTheGrant() public {
        usdc.mint(user, 100_000e6);
        uint256 days_ = 3;
        uint256 start = clock; // (storage)
        vm.prank(user);
        router.setLimits(1000e8, 1000e8, 1 days, uint64(start + days_ * 1 days - 600));
        uint256 counted;
        for (uint256 i; i < days_; ++i) {
            _at(start + i * 1 days);
            _fresh();
            _swapAs(user, usdc, weth, 1000e6, BUY_RATE);
            counted += 1000e8;
            _at(start + (i + 1) * 1 days - 1); // the last second of the window: nothing more fits
            _fresh();
            RektBullTradeRouter.SwapParams memory more = _params(usdc, weth, 1e6, BUY_RATE, address(router));
            vm.prank(user);
            try router.swap(more) { _fail("more than the period limit in one window"); } catch {}
        }
        _at(start + days_ * 1 days);
        _fresh();
        RektBullTradeRouter.SwapParams memory p = _params(usdc, weth, 1e6, BUY_RATE, address(router));
        vm.prank(user);
        vm.expectRevert(RektBullTradeRouter.LimitsOff.selector);
        router.swap(p);
        assertEq(counted, days_ * 1000e8);
    }

    /// USD conversions with tokens of 6, 8 and 18 decimals and feeds of 6, 8 and 18: each conversion agrees with exact
    /// arithmetic to within one unit, and the largest realistic trade ($10 billion) doesn't overflow.
    function test_holds_usdConversionAcrossDecimals() public {
        uint8[3] memory tokenDec = [6, 8, 18];
        uint8[3] memory feedDec = [6, 8, 18];
        address[] memory tokens = new address[](9);
        address[] memory feeds = new address[](9);
        uint256[] memory ages = new uint256[](9);
        for (uint256 i; i < 3; ++i) {
            for (uint256 j; j < 3; ++j) {
                uint256 k = i * 3 + j;
                tokens[k] = address(new MockERC20("T", "T", tokenDec[i]));
                feeds[k] = address(new MockFeed(feedDec[j], int256(2345 * uint256(10) ** feedDec[j] + 6789))); // $2,345.00...
                ages[k] = 1 days;
            }
        }
        address[] memory venues = new address[](1);
        venues[0] = address(venue);
        RektBullTradeRouter r = new RektBullTradeRouter(feeWallet, 100, 200, address(0), address(0), venues, tokens, feeds, ages);
        for (uint256 k; k < 9; ++k) {
            uint256 td = tokenDec[k / 3];
            uint256 fd = feedDec[k % 3];
            uint256 price = 2345 * 10 ** fd + 6789;
            uint256 amount = 1234567 * 10 ** td / 1000; // 1,234.567 tokens
            uint256 usd = r.valueUsd(tokens[k], amount);
            uint256 exact = amount * price * 1e8 / (10 ** (td + fd));
            assertEq(usd, exact, "valueUsd is amount x price, rounded down once");
            uint256 back = r.amountForUsd(tokens[k], usd);
            assertLe(back, amount, "never more than the amount it came from");
            assertLe(amount - back, 10 ** td / 1e6 + 1, "within a millionth of a token");
            uint256 big = uint256(10_000_000_000e8) / 2345 * (10 ** td) / 1e8; // ~$10 billion of the token
            assertGt(r.valueUsd(tokens[k], big), 0);
            assertGt(r.amountForUsd(tokens[k], 10_000_000_000e8), 0);
        }
    }

    /// Reentrancy through the Safe Module by a stolen session key with code (EIP-7702): from inside one Safe's trade it
    /// calls the module to trade another Safe it is the key for. The router's guard refuses it; the other Safe is
    /// untouched, and the module's outer trade still pays the first Safe.
    function test_holds_aStolenKeyWithCodeCantReenterThroughTheModule() public {
        address ownerA = address(0x0A);
        address ownerB = address(0x0B);
        TS2ExecSafe a = new TS2ExecSafe(ownerA);
        TS2ExecSafe b = new TS2ExecSafe(ownerB);
        TS2ExecSafe[2] memory safes = [a, b];
        address[2] memory owners = [ownerA, ownerB];
        for (uint256 i; i < 2; ++i) {
            usdc.mint(address(safes[i]), 1_000e6);
            vm.startPrank(owners[i]);
            safes[i].enableModule(address(module));
            safes[i].ownerCall(address(usdc), abi.encodeCall(usdc.approve, (address(router), type(uint256).max)));
            safes[i].ownerCall(address(router), abi.encodeCall(RektBullTradeRouter.setLimits, (500e8, 1000e8, 1 days, uint64(clock + 7 days))));
            safes[i].ownerCall(address(module), abi.encodeCall(RektBullSafeModule.setSession, (address(probe), uint64(clock + 7 days))));
            vm.stopPrank();
        }
        uint256 amountIn = 100e6;
        uint256 toTrade = amountIn - amountIn / 100;
        uint256 fair = router.amountForUsd(address(weth), router.valueUsd(address(usdc), toTrade));
        TS2ProbeVenue.Probe[] memory none = new TS2ProbeVenue.Probe[](0);
        RektBullTradeRouter.SwapParams memory inner = _probeParams(usdc, weth, amountIn, toTrade, none, attacker, fair);
        TS2ProbeVenue.Probe[] memory probes = new TS2ProbeVenue.Probe[](4);
        probes[0] = TS2ProbeVenue.Probe(address(module), abi.encodeCall(RektBullSafeModule.swap, (address(b), inner)));
        probes[1] = TS2ProbeVenue.Probe(address(module), abi.encodeCall(RektBullSafeModule.revokeFor, (address(a))));
        probes[2] = TS2ProbeVenue.Probe(address(b), abi.encodeCall(TS2ExecSafe.execTransactionFromModuleReturnData, (address(usdc), 0, abi.encodeCall(usdc.transfer, (attacker, 1)), 0)));
        probes[3] = TS2ProbeVenue.Probe(address(module), abi.encodeCall(RektBullSafeModule.setSession, (attacker, uint64(clock + 1 days))));
        RektBullTradeRouter.SwapParams memory p = _probeParams(usdc, weth, amountIn, toTrade, probes, address(router), fair);
        probe.act(address(module), abi.encodeCall(RektBullSafeModule.swap, (address(a), p)));
        (bool[] memory ok,) = probe.results();
        assertFalse(ok[0], "re-entered the router through the module for another Safe");
        assertFalse(ok[1], "the key isn't an owner");
        assertFalse(ok[2], "the key isn't a module");
        assertTrue(ok[3], "setSession acts only on the caller's own entry");
        (address keyOfProbe,) = module.sessions(address(probe));
        assertEq(keyOfProbe, attacker, "(the venue's own, meaningless entry)");
        (address keyOfA,) = module.sessions(address(a));
        assertEq(keyOfA, address(probe), "A's session is A's");
        assertEq(usdc.balanceOf(address(b)), 1_000e6, "B untouched");
        assertEq(weth.balanceOf(address(a)), fair, "A got its trade");
        assertEq(weth.balanceOf(attacker), 0);
    }

    /// The sequencer's grace period, at its edge: an hour after a restart prices are still refused; a second later they
    /// are used. A sequencer feed reporting "down" is refused whatever its age.
    function test_holds_sequencerGraceAtItsEdge() public {
        MockFeed seq = new MockFeed(0, 0);
        address[] memory venues = new address[](1);
        venues[0] = address(venue);
        address[] memory tokens = new address[](1);
        tokens[0] = address(weth);
        address[] memory feeds = new address[](1);
        feeds[0] = address(wethFeed);
        uint256[] memory ages = new uint256[](1);
        ages[0] = 1 days;
        RektBullTradeRouter r = new RektBullTradeRouter(feeWallet, 100, 200, address(seq), address(0), venues, tokens, feeds, ages);
        seq.setStartedAt(clock - 3600);
        vm.expectRevert(RektBullTradeRouter.SequencerDown.selector);
        r.valueUsd(address(weth), 1 ether);
        seq.setStartedAt(clock - 3601);
        assertEq(r.valueUsd(address(weth), 1 ether), 3000e8);
        seq.set(1, clock);
        seq.setStartedAt(clock - 30 days);
        vm.expectRevert(RektBullTradeRouter.SequencerDown.selector);
        r.valueUsd(address(weth), 1 ether);
    }
}

/// The spend-permission tuple, for encoding a probe only.
interface ISpendStub {
    struct SP {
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
}
