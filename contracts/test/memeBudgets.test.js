/**
 * RektBull Meme Budgets: try to break every limit it enforces (docs/BUDGET_ORDERS.md, "BNB Chain and Base").
 *
 * Runs on a blank local chain with stand-ins for four.meme (its curve, and token clones of one implementation),
 * PancakeSwap/Uniswap v2 pools, Virtuals' BondingV5 and FRouterV3, Clanker's factory and Uniswap v4's PoolManager.
 * Each test is something a hacked RektBull executor (or anyone else) might try, and must fail, or a guarantee that
 * must hold on an honest buy or sale. scripts/memeBudgets{Bsc,Base}Check.js run the same paths against the real
 * contracts on copies of BNB Chain and Base.
 */
import assert from 'node:assert/strict';
import { describe, it, before } from 'node:test';
import { network } from 'hardhat';

const { ethers } = await network.create('local');

const E18 = 10n ** 18n;
const DAY = 86400;
const V = { four: 1, v2: 2, virtuals: 3, clanker: 4 };
const ZERO = ethers.ZeroAddress;

async function now() { return (await ethers.provider.getBlock('latest')).timestamp; }
async function advance(seconds) { await ethers.provider.send('evm_increaseTime', [seconds]); await ethers.provider.send('evm_mine', []); }

let iface;
/** Passes only if the call fails; checks the contract's own error when one is named. */
async function fails(promise, reason) {
  let err = null;
  try { await (await promise).wait?.(); } catch (e) { err = e; }
  assert.ok(err, `expected it to fail${reason ? ` (${reason})` : ''}, but it went through`);
  const data = String(err.data || '').match(/0x[0-9a-f]{8,}/i)?.[0];
  let decoded = '';
  try { const e = data && iface.parseError(data); if (e) decoded = `${e.name}(${e.args.join(',')})`; } catch { /* not ours */ }
  const text = [decoded, err.shortMessage, err.message, err.reason].filter(Boolean).join(' | ');
  if (reason) assert.match(text, reason, `failed, but for another reason: ${text.slice(0, 400)}`);
  return text;
}

describe('RektBull Meme Budgets: break-it tests', function () {
  let deployer, user, executor, attacker, feeWallet, other;
  // BNB Chain-like deployment
  let WBNB, impl, coin, coin2, grad, fourManager, v2f, pairGrad, bsc;
  // Base-like deployment
  let WETH, VIRTUAL, vrouter, bonding, vcoin, vgrad, vpair, v2fBase, clankerF, pm, ccoin, hook, base;

  const params = async (fields = {}) => ({
    executor: executor.address, quote: WBNB.target, perTradeMax: E18 / 10n, periodMax: E18 / 2n, periodSecs: DAY, maxBuys: 5,
    totalMax: E18, maxMcap: 2n * 10n ** 24n, validUntil: (await now()) + 7 * DAY, maxLossBps: 5000, ...fields,
  });
  const cfgBsc = fields => ({
    feeWallet: feeWallet.address, feeBps: 100, wrapped: WBNB.target, fourMemeManager: fourManager.target, fourMemeTokenImplementations: [impl.target],
    v2Factory: v2f.target, v2FeeBps: 25, virtualsBonding: ZERO, virtualsRouter: ZERO, virtualToken: ZERO,
    clankerFactory: ZERO, clankerHooks: [], clankerTickSpacing: 0, poolManager: ZERO, ...fields,
  });
  const bal = (t, a) => new ethers.Contract(t, ['function balanceOf(address) view returns (uint256)'], ethers.provider).balanceOf(a.target || a.address || a);
  async function openBudget(c, signer, fields) {
    await (await c.connect(signer).openBudget(await params(fields))).wait();
    return c.budgetCount();
  }
  async function cloneCoin(holder, supply, quote) {
    const cloner = await ethers.deployContract('MockCloner');
    const r = await (await cloner.clone(impl.target)).wait();
    const addr = cloner.interface.parseLog(r.logs[0]).args.clone;
    const t = await ethers.getContractAt('MockFourToken', addr);
    await (await t.init(holder, supply, quote)).wait();
    await (await fourManager.list(t.target)).wait(); // four.meme's manager made it
    return t;
  }
  async function empty(c, tokens) {
    for (const t of tokens) assert.equal(await bal(t, c), 0n, `the contract kept ${t}`);
    assert.equal(await ethers.provider.getBalance(c.target), 0n, 'the contract kept native coin');
  }

  before(async function () {
    [deployer, user, executor, attacker, feeWallet, other] = await ethers.getSigners();
    WBNB = await ethers.deployContract('MockWrappedNative');
    impl = await ethers.deployContract('MockFourToken');
    fourManager = await ethers.deployContract('MockFourManager');
    await (await fourManager.setRate(1000)).wait(); // 1,000 coin units per wei
    await (await deployer.sendTransaction({ to: fourManager.target, value: 100n * E18 })).wait();
    coin = await cloneCoin(fourManager.target, 10n ** 27n, WBNB.target);
    coin2 = await cloneCoin(fourManager.target, 10n ** 27n, WBNB.target);
    grad = await cloneCoin(deployer.address, 10n ** 27n, WBNB.target);
    v2f = await ethers.deployContract('MockV2Factory');
    pairGrad = await ethers.deployContract('MockV2Pair', [grad.target, WBNB.target, 25]);
    await (await grad.transfer(pairGrad.target, 10n ** 26n)).wait();
    await (await WBNB.deposit({ value: 100n * E18 })).wait();
    await (await WBNB.transfer(pairGrad.target, 100n * E18)).wait();
    await (await pairGrad.sync()).wait();
    await (await v2f.setPair(grad.target, WBNB.target, pairGrad.target)).wait();
    bsc = await ethers.deployContract('RektBullMemeBudgets', [cfgBsc()]);
    iface = bsc.interface;
    for (const s of [user, attacker]) {
      await (await WBNB.connect(s).deposit({ value: 10n * E18 })).wait();
      await (await WBNB.connect(s).approve(bsc.target, ethers.MaxUint256)).wait();
    }

    // Base-like: Virtuals (curve + a graduated coin's Uniswap v2 pool) and Clanker on a v4 PoolManager.
    WETH = await ethers.deployContract('MockWrappedNative');
    VIRTUAL = await ethers.deployContract('MockPlainCoin');
    vrouter = await ethers.deployContract('MockVirtualsRouter');
    bonding = await ethers.deployContract('MockVirtualsBonding', [vrouter.target, VIRTUAL.target]);
    await (await vrouter.setBonding(bonding.target)).wait();
    await (await bonding.setRate(10)).wait();
    vcoin = await ethers.deployContract('MockPlainCoin');
    await (await vcoin.mint(bonding.target, 10n ** 27n)).wait();
    await (await bonding.setState(vcoin.target, 1)).wait();
    await (await VIRTUAL.mint(bonding.target, 10n ** 24n)).wait();
    vgrad = await ethers.deployContract('MockPlainCoin');
    await (await bonding.setState(vgrad.target, 2)).wait();
    v2fBase = await ethers.deployContract('MockV2Factory');
    vpair = await ethers.deployContract('MockV2Pair', [vgrad.target, VIRTUAL.target, 30]);
    await (await vgrad.mint(vpair.target, 10n ** 26n)).wait();
    await (await VIRTUAL.mint(vpair.target, 10n ** 22n)).wait();
    await (await vpair.sync()).wait();
    await (await v2fBase.setPair(vgrad.target, VIRTUAL.target, vpair.target)).wait();
    clankerF = await ethers.deployContract('MockClankerFactory');
    pm = await ethers.deployContract('MockPoolManager');
    ccoin = await ethers.deployContract('MockPlainCoin');
    const hookC = await ethers.deployContract('MockClankerHook');
    hook = hookC.target;
    await (await clankerF.set(ccoin.target, hook)).wait();
    await (await ccoin.mint(pm.target, 10n ** 27n)).wait();
    await (await WETH.deposit({ value: 100n * E18 })).wait();
    await (await WETH.transfer(pm.target, 100n * E18)).wait();
    // 5,000 coins per WETH, whichever side of the pool WETH is on.
    const wethIs0 = WETH.target.toLowerCase() < ccoin.target.toLowerCase();
    const [c0, c1] = wethIs0 ? [WETH.target, ccoin.target] : [ccoin.target, WETH.target];
    const ckey = { currency0: c0, currency1: c1, fee: 0x800000, tickSpacing: 200, hooks: hook };
    await (await pm.setPool(ckey, wethIs0 ? 5000n * E18 : E18 / 5000n)).wait();
    // Clanker's factory made this pool: the hook records its locker for it (MockClankerFactory's locker is address(3)).
    const poolId = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['address', 'address', 'uint24', 'int24', 'address'], [c0, c1, 0x800000, 200, hook]));
    await (await hookC.setLocker(poolId, '0x0000000000000000000000000000000000000003')).wait();
    base = await ethers.deployContract('RektBullMemeBudgets', [{
      feeWallet: feeWallet.address, feeBps: 100, wrapped: WETH.target, fourMemeManager: ZERO, fourMemeTokenImplementations: [],
      v2Factory: v2fBase.target, v2FeeBps: 30, virtualsBonding: bonding.target, virtualsRouter: vrouter.target, virtualToken: VIRTUAL.target,
      clankerFactory: clankerF.target, clankerHooks: [hook], clankerTickSpacing: 200, poolManager: pm.target,
    }]);
    await (await WETH.connect(user).deposit({ value: 10n * E18 })).wait();
    await (await WETH.connect(user).approve(base.target, ethers.MaxUint256)).wait();
    await (await VIRTUAL.mint(user.address, 1000n * E18)).wait();
    await (await VIRTUAL.connect(user).approve(base.target, ethers.MaxUint256)).wait();
  });

  // ── Deployment ────────────────────────────────────────────────────────

  it('refuses a deployment with a fee over 1%, no fee wallet, no wrapped coin, no launchpad, or a v2 pool for both launchpads', async function () {
    const F = await ethers.getContractFactory('RektBullMemeBudgets');
    await fails(F.deploy(cfgBsc({ feeBps: 101 })), /BadConfig/);
    await fails(F.deploy(cfgBsc({ feeWallet: ZERO })), /BadConfig/);
    await fails(F.deploy(cfgBsc({ wrapped: ZERO })), /BadConfig/);
    await fails(F.deploy(cfgBsc({ fourMemeManager: ZERO, v2Factory: ZERO })), /BadConfig/);
    await fails(F.deploy(cfgBsc({ fourMemeTokenImplementations: [] })), /BadConfig/);
    await fails(F.deploy(cfgBsc({ virtualsBonding: bonding.target, virtualsRouter: vrouter.target, virtualToken: VIRTUAL.target })), /BadConfig/);
    await fails(F.deploy(cfgBsc({ clankerFactory: clankerF.target })), /BadConfig/); // Clanker without a PoolManager or hooks
  });

  // ── Opening a budget ──────────────────────────────────────────────────

  it('refuses a budget with no price ceiling, over 30 days, limits out of order, too many buys, a short period, a loss over 100%, or another quote', async function () {
    const t = await now();
    const c = bsc.connect(user);
    await fails(c.openBudget(await params({ maxMcap: 0 })), /NoMinimum/);
    await fails(c.openBudget(await params({ validUntil: t + 31 * DAY })), /BadBudget/);
    await fails(c.openBudget(await params({ validUntil: t - 1 })), /BadBudget/);
    await fails(c.openBudget(await params({ perTradeMax: E18 })), /BadBudget/); // per trade over the period's
    await fails(c.openBudget(await params({ periodMax: 2n * E18 })), /BadBudget/); // period over the total
    await fails(c.openBudget(await params({ maxBuys: 0 })), /BadBudget/);
    await fails(c.openBudget(await params({ maxBuys: 33 })), /BadBudget/);
    await fails(c.openBudget(await params({ periodSecs: 3599 })), /BadBudget/);
    await fails(c.openBudget(await params({ periodSecs: 8 * DAY })), /BadBudget/);
    await fails(c.openBudget(await params({ maxLossBps: 10_001 })), /BadBudget/);
    await fails(c.openBudget(await params({ quote: coin.target })), /BadBudget/);
    await fails(c.openBudget(await params({ executor: ZERO })), /BadBudget/);
  });

  it("creates the user's hold at the address derived from theirs, naming them, which nobody else can empty", async function () {
    const hold = await bsc.holdOf(user.address);
    assert.equal(await ethers.provider.getCode(hold), '0x');
    await openBudget(bsc, user);
    const h = await ethers.getContractAt('RektBullMemeHold', hold);
    assert.equal(await h.owner(), user.address);
    assert.equal(await h.BUDGETS(), bsc.target);
    const implHold = await ethers.getContractAt('RektBullMemeHold', await bsc.HOLD_IMPLEMENTATION());
    await fails(implHold.owner(), /NotAllowed/);
    await fails(h.connect(attacker).send(WBNB.target, attacker.address, 0), /NotAllowed/);
    await fails(h.connect(user).send(WBNB.target, attacker.address, 0), /NotAllowed/); // the owner sends only to themselves
    assert.notEqual(await bsc.holdOf(attacker.address), hold);
  });

  // ── Buying ────────────────────────────────────────────────────────────

  it("an honest buy on four.meme's curve: coins to the hold, 1% to the fee wallet, a position at what left the user", async function () {
    const id = await openBudget(bsc, user);
    const hold = await bsc.holdOf(user.address);
    const before = await bal(WBNB, user);
    const feeBefore = await bal(WBNB, feeWallet);
    const amountIn = E18 / 10n;
    await (await bsc.connect(executor).buy(id, coin.target, V.four, amountIn, 1n)).wait();
    const delivered = await bal(coin, hold);
    assert.equal(delivered, (amountIn - amountIn / 100n) * 1000n);
    assert.equal(before - await bal(WBNB, user), amountIn);
    assert.equal(await bal(WBNB, feeWallet) - feeBefore, amountIn / 100n);
    const p = await bsc.positions(user.address, coin.target);
    assert.equal(p.budgetId, id);
    assert.equal(p.cost, amountIn);
    assert.equal(p.amount, delivered);
    assert.equal(p.quote, WBNB.target);
    await empty(bsc, [WBNB, coin]);
    const b = await bsc.budgets(id);
    assert.equal(b.totalUsed, amountIn);
  });

  it('only the executor the user named can buy, only until the budget ends, and never after the user cancels it', async function () {
    const id = await openBudget(bsc, user, { validUntil: (await now()) + 2 * 3600 });
    await fails(bsc.connect(attacker).buy(id, coin2.target, V.four, E18 / 100n, 1n), /NotExecutor/);
    await fails(bsc.connect(user).buy(id, coin2.target, V.four, E18 / 100n, 1n), /NotExecutor/);
    await fails(bsc.connect(attacker).cancelBudget(id), /NotOwner/);
    await advance(3 * 3600);
    await fails(bsc.connect(executor).buy(id, coin2.target, V.four, E18 / 100n, 1n), /Expired/);
    const id2 = await openBudget(bsc, user);
    await (await bsc.connect(user).cancelBudget(id2)).wait();
    await fails(bsc.connect(executor).buy(id2, coin2.target, V.four, E18 / 100n, 1n), /BadBudget/);
  });

  it('enforces the per-trade, rolling-period (amount and count) and total limits', async function () {
    const t = { perTradeMax: E18 / 10n, periodMax: E18 / 4n, maxBuys: 3, totalMax: E18 / 2n, periodSecs: 3600 };
    const fresh = ethers.Wallet.createRandom().connect(ethers.provider);
    await (await deployer.sendTransaction({ to: fresh.address, value: 2n * E18 })).wait();
    await (await WBNB.connect(fresh).deposit({ value: E18 })).wait();
    await (await WBNB.connect(fresh).approve(bsc.target, ethers.MaxUint256)).wait();
    const id = await openBudget(bsc, fresh, t);
    const ex = bsc.connect(executor);
    await fails(ex.buy(id, coin2.target, V.four, E18 / 10n + 1n, 1n), /OverTrade/);
    await fails(ex.buy(id, coin2.target, V.four, 0n, 1n), /OverTrade/);
    await fails(ex.buy(id, coin2.target, V.four, E18 / 10n, 0n), /NoMinimum/);
    await (await ex.buy(id, coin2.target, V.four, E18 / 10n, 1n)).wait();
    await (await ex.buy(id, coin2.target, V.four, E18 / 10n, 1n)).wait();
    await fails(ex.buy(id, coin2.target, V.four, E18 / 10n, 1n), /OverPeriod/); // 0.3 > 0.25 in the hour
    await (await ex.buy(id, coin2.target, V.four, E18 / 20n, 1n)).wait();
    await fails(ex.buy(id, coin2.target, V.four, 1n, 1n), /TooManyBuys/); // 3 buys in the hour
    await advance(3601); // the hour rolls on: the period is free again
    await (await ex.buy(id, coin2.target, V.four, E18 / 10n, 1n)).wait();
    await (await ex.buy(id, coin2.target, V.four, E18 / 10n, 1n)).wait();
    await fails(ex.buy(id, coin2.target, V.four, E18 / 10n, 1n), /OverTotal/); // 0.45 used of 0.5
    await (await ex.buy(id, coin2.target, V.four, E18 / 20n, 1n)).wait();
    assert.equal((await bsc.budgets(id)).totalUsed, E18 / 2n);
  });

  it('buys only at a price under the ceiling, measured on what was paid (the fee included) and delivered', async function () {
    // The curve's price is 1/1000 wei a unit; with the 1% fee, 0.1 BNB pays a market cap just over 1e24 wei.
    const id = await openBudget(bsc, other, { maxMcap: 10n ** 24n });
    await (await WBNB.connect(other).deposit({ value: E18 })).wait();
    await (await WBNB.connect(other).approve(bsc.target, ethers.MaxUint256)).wait();
    const c3 = await cloneCoin(fourManager.target, 10n ** 27n, WBNB.target);
    await fails(bsc.connect(executor).buy(id, c3.target, V.four, E18 / 10n, 1n), /AboveMcap/);
    const id2 = await openBudget(bsc, other, { maxMcap: 102n * 10n ** 22n });
    await (await bsc.connect(executor).buy(id2, c3.target, V.four, E18 / 10n, 1n)).wait();
  });

  it('refuses a buy that delivers less than the minimum', async function () {
    const id = await openBudget(bsc, user);
    const c4 = await cloneCoin(fourManager.target, 10n ** 27n, WBNB.target);
    const expected = (E18 / 10n - E18 / 1000n) * 1000n;
    await fails(bsc.connect(executor).buy(id, c4.target, V.four, E18 / 10n, expected + 1n)); // four.meme's own minimum, or ours
  });

  it('charges the fee only on what the venue used, and returns the rest to the user', async function () {
    const id = await openBudget(bsc, user);
    const c5 = await cloneCoin(fourManager.target, 10n ** 27n, WBNB.target);
    await (await fourManager.setRefund(5000)).wait(); // the curve uses only half
    const before = await bal(WBNB, user);
    const feeBefore = await bal(WBNB, feeWallet);
    try {
      await (await bsc.connect(executor).buy(id, c5.target, V.four, E18 / 10n, 1n)).wait();
    } finally {
      await (await fourManager.setRefund(0)).wait();
    }
    const toTrade = E18 / 10n - E18 / 1000n;
    const used = toTrade / 2n;
    const fee = await bal(WBNB, feeWallet) - feeBefore;
    assert.equal(fee, used * 100n / 9900n);
    const paid = before - await bal(WBNB, user);
    assert.equal(paid, used + fee);
    assert.equal((await bsc.positions(user.address, c5.target)).cost, paid);
    await empty(bsc, [WBNB, c5]);
  });

  it("refuses coins the launchpad didn't make: a plain token, a clone of another implementation, a four.meme coin not priced in BNB", async function () {
    const id = await openBudget(bsc, user);
    const ex = bsc.connect(executor);
    const plain = await ethers.deployContract('MockPlainCoin');
    await fails(ex.buy(id, plain.target, V.four, E18 / 100n, 1n), /CoinNotAllowed/);
    await fails(ex.buy(id, plain.target, V.v2, E18 / 100n, 1n), /CoinNotAllowed/);
    const otherImpl = await ethers.deployContract('MockFourToken');
    const cloner = await ethers.deployContract('MockCloner');
    const r = await (await cloner.clone(otherImpl.target)).wait();
    const imposter = await ethers.getContractAt('MockFourToken', cloner.interface.parseLog(r.logs[0]).args.clone);
    await (await imposter.init(fourManager.target, 10n ** 27n, WBNB.target)).wait();
    await fails(ex.buy(id, imposter.target, V.four, E18 / 100n, 1n), /CoinNotAllowed/);
    const usdPriced = await cloneCoin(fourManager.target, 10n ** 27n, plain.target);
    await fails(ex.buy(id, usdPriced.target, V.four, E18 / 100n, 1n), /CoinNotAllowed/);
    await fails(ex.buy(id, WBNB.target, V.four, E18 / 100n, 1n), /CoinNotAllowed/);
    await fails(ex.buy(id, coin.target, 9, E18 / 100n, 1n), /VenueNotAllowed/);
    await fails(ex.buy(id, coin.target, V.virtuals, E18 / 100n, 1n), /VenueNotAllowed/); // not on this chain
    await fails(ex.buy(id, coin.target, V.clanker, E18 / 100n, 1n), /VenueNotAllowed/);
  });

  it("buys a graduated four.meme coin only in the pool PancakeSwap's factory records, and measures a coin's own pool fee", async function () {
    const fresh = ethers.Wallet.createRandom().connect(ethers.provider);
    await (await deployer.sendTransaction({ to: fresh.address, value: 2n * E18 })).wait();
    await (await WBNB.connect(fresh).deposit({ value: E18 })).wait();
    await (await WBNB.connect(fresh).approve(bsc.target, ethers.MaxUint256)).wait();
    const id = await openBudget(bsc, fresh, { maxMcap: 10n ** 30n });
    await (await grad.setPoolFee(pairGrad.target, 100)).wait(); // 1% on buys and sells in its pool
    const hold = await bsc.holdOf(fresh.address);
    await (await bsc.connect(executor).buy(id, grad.target, V.v2, E18 / 10n, 1n)).wait();
    const got = await bal(grad, hold);
    const p = await bsc.positions(fresh.address, grad.target);
    assert.equal(p.amount, got);
    assert.ok(got > 0n);
    await fails(bsc.connect(executor).buy(id, coin2.target, V.v2, E18 / 10n, 1n), /VenueNotAllowed/); // no pool recorded
    // And sold back there, for WBNB to the owner only.
    const before = await bal(WBNB, fresh);
    await (await bsc.connect(executor).sell(fresh.address, grad.target, V.v2, got, 1n)).wait();
    const back = await bal(WBNB, fresh) - before;
    assert.ok(back > E18 / 10n * 95n / 100n && back < E18 / 10n, `sold back for ${back}`);
    assert.equal((await bsc.positions(fresh.address, grad.target)).budgetId, 0n);
    await empty(bsc, [WBNB, grad]);
    await (await grad.setPoolFee(ZERO, 0)).wait();
  });

  it("never buys a coin held under another of the owner's budgets, and can't spend another user's approval", async function () {
    const a = await openBudget(bsc, user);
    const b = await openBudget(bsc, user);
    const c6 = await cloneCoin(fourManager.target, 10n ** 27n, WBNB.target);
    await (await bsc.connect(executor).buy(a, c6.target, V.four, E18 / 100n, 1n)).wait();
    await fails(bsc.connect(executor).buy(b, c6.target, V.four, E18 / 100n, 1n), /PositionElsewhere/);
    // An attacker's budget pulls only from the attacker, whoever else approved this contract.
    const victimBefore = await bal(WBNB, user);
    const evil = await openBudget(bsc, attacker, { executor: attacker.address === executor.address ? other.address : executor.address });
    const attackerBal = await bal(WBNB, attacker);
    await (await bsc.connect(executor).buy(evil, coin2.target, V.four, E18 / 100n, 1n)).wait();
    assert.equal(await bal(WBNB, user), victimBefore);
    assert.equal(attackerBal - await bal(WBNB, attacker), E18 / 100n);
  });

  // ── Selling ───────────────────────────────────────────────────────────

  it('sells a position only by its exit rule: never for less than its cost less maxLossBps, proceeds to the owner only', async function () {
    const seller = ethers.Wallet.createRandom().connect(ethers.provider);
    await (await deployer.sendTransaction({ to: seller.address, value: 2n * E18 })).wait();
    await (await WBNB.connect(seller).deposit({ value: E18 })).wait();
    await (await WBNB.connect(seller).approve(bsc.target, ethers.MaxUint256)).wait();
    const id = await openBudget(bsc, seller, { maxLossBps: 1000 }); // at most 10% under cost
    const c7 = await cloneCoin(fourManager.target, 10n ** 27n, WBNB.target);
    const hold = await bsc.holdOf(seller.address);
    await (await bsc.connect(executor).buy(id, c7.target, V.four, E18 / 10n, 1n)).wait();
    const got = await bal(c7, hold);
    const ex = bsc.connect(executor);
    await fails(bsc.connect(attacker).sell(seller.address, c7.target, V.four, got, 1n), /NotExecutor/);
    await fails(ex.sell(seller.address, c7.target, V.four, got + 1n, 1n), /OverPosition/);
    await fails(ex.sell(seller.address, c7.target, V.four, got, 0n), /NoMinimum/);
    // The curve's price halves: a sale now would bring ~49% of the cost, under the 90% floor.
    await (await fourManager.setRate(2000)).wait();
    await fails(ex.sell(seller.address, c7.target, V.four, got, 1n), /BelowFloor/);
    // At the original price: 0.099 * 0.99 back = 98% of the cost, over the floor. Half first, then the rest.
    await (await fourManager.setRate(1000)).wait();
    const before = await bal(WBNB, seller);
    await (await ex.sell(seller.address, c7.target, V.four, got / 2n, 1n)).wait();
    let p = await bsc.positions(seller.address, c7.target);
    assert.equal(p.amount, got - got / 2n);
    assert.equal(p.cost, E18 / 10n - E18 / 20n);
    await (await ex.sell(seller.address, c7.target, V.four, p.amount, 1n)).wait();
    const back = await bal(WBNB, seller) - before;
    assert.equal(back, (got / 1000n) * 99n / 100n); // two sales of half, each 99% of the curve's price
    p = await bsc.positions(seller.address, c7.target);
    assert.equal(p.budgetId, 0n);
    await empty(bsc, [WBNB, c7]);
  });

  it('still sells by the exit rule after the budget is cancelled or ends', async function () {
    const id = await openBudget(bsc, other, { validUntil: (await now()) + 3600 + 60 });
    const c8 = await cloneCoin(fourManager.target, 10n ** 27n, WBNB.target);
    await (await bsc.connect(executor).buy(id, c8.target, V.four, E18 / 10n, 1n)).wait();
    await (await bsc.connect(other).cancelBudget(id)).wait();
    await advance(2 * 3600);
    const p = await bsc.positions(other.address, c8.target);
    await (await bsc.connect(executor).sell(other.address, c8.target, V.four, p.amount, 1n)).wait();
    assert.equal((await bsc.positions(other.address, c8.target)).budgetId, 0n);
  });

  // ── Withdrawing ───────────────────────────────────────────────────────

  it('the owner withdraws a coin at any time, through the contract or straight from the hold, and the position follows', async function () {
    const w = ethers.Wallet.createRandom().connect(ethers.provider);
    await (await deployer.sendTransaction({ to: w.address, value: 2n * E18 })).wait();
    await (await WBNB.connect(w).deposit({ value: E18 })).wait();
    await (await WBNB.connect(w).approve(bsc.target, ethers.MaxUint256)).wait();
    const id = await openBudget(bsc, w);
    const c9 = await cloneCoin(fourManager.target, 10n ** 27n, WBNB.target);
    const c10 = await cloneCoin(fourManager.target, 10n ** 27n, WBNB.target);
    const hold = await ethers.getContractAt('RektBullMemeHold', await bsc.holdOf(w.address));
    await (await bsc.connect(executor).buy(id, c9.target, V.four, E18 / 10n, 1n)).wait();
    await (await bsc.connect(executor).buy(id, c10.target, V.four, E18 / 10n, 1n)).wait();
    await (await bsc.connect(w).cancelBudget(id)).wait();
    // Through the contract: everything the hold has, the position closed.
    const g9 = await bal(c9, hold);
    await (await bsc.connect(w).withdraw(c9.target)).wait();
    assert.equal(await bal(c9, w), g9);
    assert.equal((await bsc.positions(w.address, c9.target)).budgetId, 0n);
    // Straight from the hold, half: the position shrinks with it, its cost pro rata, at the next sale.
    const g10 = await bal(c10, hold);
    await (await hold.connect(w).send(c10.target, w.address, g10 / 2n)).wait();
    await fails(bsc.connect(executor).sell(w.address, c10.target, V.four, g10, 1n), /OverPosition/);
    await (await bsc.connect(executor).sell(w.address, c10.target, V.four, g10 - g10 / 2n, 1n)).wait();
    assert.equal((await bsc.positions(w.address, c10.target)).budgetId, 0n);
    // An attacker "withdrawing" only touches their own hold.
    await (await bsc.connect(attacker).withdraw(c10.target)).wait();
    assert.equal(await bal(c10, w), g10 / 2n);
  });

  it("a position emptied straight from the hold no longer ties the coin to its budget", async function () {
    const a = await openBudget(bsc, user);
    const b = await openBudget(bsc, user);
    const c11 = await cloneCoin(fourManager.target, 10n ** 27n, WBNB.target);
    const hold = await ethers.getContractAt('RektBullMemeHold', await bsc.holdOf(user.address));
    await (await bsc.connect(executor).buy(a, c11.target, V.four, E18 / 100n, 1n)).wait();
    await fails(bsc.connect(executor).buy(b, c11.target, V.four, E18 / 100n, 1n), /PositionElsewhere/);
    await (await hold.connect(user).send(c11.target, user.address, await bal(c11, hold))).wait();
    await (await bsc.connect(executor).buy(b, c11.target, V.four, E18 / 100n, 1n)).wait();
    const p = await bsc.positions(user.address, c11.target);
    assert.equal(p.budgetId, b);
    assert.equal(p.cost, E18 / 100n);
    assert.equal(p.amount, await bal(c11, hold));
  });

  // ── Base: Virtuals and Clanker ────────────────────────────────────────

  it("a VIRTUAL budget buys on Virtuals' curve and sells there, VIRTUAL to the owner only; a WETH budget can't", async function () {
    const id = await openBudget(base, user, { quote: VIRTUAL.target, perTradeMax: 10n * E18, periodMax: 20n * E18, totalMax: 50n * E18, maxMcap: 10n ** 30n });
    const hold = await base.holdOf(user.address);
    const ex = base.connect(executor);
    await fails(ex.buy(id, vgrad.target, V.virtuals, 10n * E18, 1n), /CoinNotAllowed/); // graduated: not on the curve
    await fails(ex.buy(id, ccoin.target, V.virtuals, 10n * E18, 1n), /CoinNotAllowed/); // not Virtuals'
    await fails(ex.buy(id, vcoin.target, V.clanker, 10n * E18, 1n), /CoinNotAllowed/); // a VIRTUAL budget on a WETH pool
    await fails(ex.buy(id, vcoin.target, V.four, 10n * E18, 1n), /VenueNotAllowed/);
    const feeBefore = await bal(VIRTUAL, feeWallet);
    await (await ex.buy(id, vcoin.target, V.virtuals, 10n * E18, 1n)).wait();
    const got = await bal(vcoin, hold);
    assert.equal(got, (10n * E18 - E18 / 10n) * 10n);
    assert.equal(await bal(VIRTUAL, feeWallet) - feeBefore, E18 / 10n);
    await empty(base, [VIRTUAL, vcoin]);
    const before = await bal(VIRTUAL, user);
    await (await ex.sell(user.address, vcoin.target, V.virtuals, got, 1n)).wait();
    assert.equal(await bal(VIRTUAL, user) - before, (got / 10n) * 99n / 100n);
    await empty(base, [VIRTUAL, vcoin]);
    await fails(ex.buy(id, vcoin.target, V.v2, 10n * E18, 1n), /CoinNotAllowed/); // on the curve: not a v2 coin
    // A graduated Virtuals coin, in its Uniswap v2 pool with VIRTUAL.
    await (await ex.buy(id, vgrad.target, V.v2, 10n * E18, 1n)).wait();
    const g = await bal(vgrad, hold);
    assert.ok(g > 0n);
    await (await ex.sell(user.address, vgrad.target, V.v2, g, 1n)).wait();
    const wid = await openBudget(base, user, { quote: WETH.target });
    await fails(ex.buy(wid, vcoin.target, V.virtuals, E18 / 100n, 1n), /CoinNotAllowed/);
  });

  it("a WETH budget buys a Clanker coin only in its own v4 pool, through a reviewed hook, and sells it back", async function () {
    const id = await openBudget(base, user, { quote: WETH.target, maxMcap: 10n ** 30n });
    const hold = await base.holdOf(user.address);
    const ex = base.connect(executor);
    const before = await bal(WETH, user);
    const feeBefore = await bal(WETH, feeWallet);
    await (await ex.buy(id, ccoin.target, V.clanker, E18 / 10n, 1n)).wait();
    const got = await bal(ccoin, hold);
    assert.equal(got, (E18 / 10n - E18 / 1000n) * 5000n);
    assert.equal(before - await bal(WETH, user), E18 / 10n);
    assert.equal(await bal(WETH, feeWallet) - feeBefore, E18 / 1000n);
    await empty(base, [WETH, ccoin]);
    // A coin Clanker lists through a hook nobody reviewed is refused, as is one it doesn't list.
    const unreviewed = await ethers.deployContract('MockPlainCoin');
    await (await clankerF.set(unreviewed.target, ethers.Wallet.createRandom().address)).wait();
    await fails(ex.buy(id, unreviewed.target, V.clanker, E18 / 100n, 1n), /CoinNotAllowed/);
    await fails(ex.buy(id, vcoin.target, V.clanker, E18 / 100n, 1n), /CoinNotAllowed/);
    // Sold back for WETH to the user.
    const b2 = await bal(WETH, user);
    await (await ex.sell(user.address, ccoin.target, V.clanker, got, 1n)).wait();
    assert.equal(await bal(WETH, user) - b2, (got / 5000n) * 99n / 100n);
    await empty(base, [WETH, ccoin]);
  });

  it("a pool that pays less than it should can't get past the minimum, the ceiling or the floor", async function () {
    const id = await openBudget(base, user, { quote: WETH.target, maxMcap: 10n ** 30n, maxLossBps: 2000 });
    const hold = await base.holdOf(user.address);
    const ex = base.connect(executor);
    await (await pm.setSteal(5000)).wait();
    try {
      const fair = (E18 / 10n - E18 / 1000n) * 5000n;
      await fails(ex.buy(id, ccoin.target, V.clanker, E18 / 10n, fair), /BelowMinimum/);
      const tight = await openBudget(base, user, { quote: WETH.target, maxMcap: 3n * 10n ** 23n }); // supply 1e27: ~2e23 at the fair price, ~4e23 with half the coins kept
      await fails(ex.buy(tight, ccoin.target, V.clanker, E18 / 10n, 1n), /AboveMcap/);
      await (await pm.setSteal(0)).wait();
      await (await ex.buy(id, ccoin.target, V.clanker, E18 / 10n, 1n)).wait();
      await (await pm.setSteal(5000)).wait();
      await fails(ex.sell(user.address, ccoin.target, V.clanker, await bal(ccoin, hold), 1n), /BelowFloor/);
    } finally {
      await (await pm.setSteal(0)).wait();
    }
    await (await ex.sell(user.address, ccoin.target, V.clanker, await bal(ccoin, hold), 1n)).wait();
  });

  it("Uniswap v4's callback runs only from the PoolManager and only during the contract's own swap", async function () {
    const key = { currency0: ZERO, currency1: ZERO, fee: 0, tickSpacing: 0, hooks: ZERO };
    const data = ethers.AbiCoder.defaultAbiCoder().encode(
      ['tuple(address,address,uint24,int24,address)', 'bool', 'address', 'address', 'uint256', 'address'],
      [[key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks], true, WETH.target, ccoin.target, 1n, attacker.address],
    );
    await fails(base.connect(attacker).unlockCallback(data), /NotAllowed/);
    await fails(pm.poke(base.target, data), /NotAllowed/);
  });
});
