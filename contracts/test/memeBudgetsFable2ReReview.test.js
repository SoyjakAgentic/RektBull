/**
 * RektBull Meme Budgets: re-review of the fixes to the third AI audit's findings (Fable 5.2, 2 December 2026).
 *
 * "held:" tests assert the safe behaviour of a fix under a variant the regression tests don't cover.
 * "RR-n:" tests record its observations (all Info: no funds at risk): RR-1 is fixed (the test asserts the event);
 * RR-2 is accepted and documented (the test shows the way out: cancel the ended budget, or end the position).
 *
 *   npx hardhat test test/memeBudgetsFable2ReReview.test.js            (FABLE2_FORK=0 skips the two fork checks)
 */
import assert from 'node:assert/strict';
import { describe, it, before } from './forkLimits.js'; // node:test's, under a time limit
import { network } from 'hardhat';

const E18 = 10n ** 18n;
const DAY = 86400;
const V = { four: 1, v2: 2, virtuals: 3, clanker: 4 };
const ERC20 = ['function balanceOf(address) view returns (uint256)', 'function approve(address,uint256) returns (bool)', 'function transfer(address,uint256) returns (bool)', 'function deposit() payable'];
const cloneCreationCode = impl => '0x3d602d80600a3d3981f3363d3d373d3d3d363d73' + impl.slice(2).toLowerCase() + '5af43d82803e903d91602b57fd5bf3';

async function failsWith(promise, pattern, iface) {
  let err = null;
  try { await (await promise).wait?.(); } catch (e) { err = e; }
  assert.ok(err, 'expected it to fail, but it went through');
  const data = String(err.data || '').match(/0x[0-9a-f]{8,}/i)?.[0];
  let decoded = '';
  try { const e = data && iface && iface.parseError(data); if (e) decoded = e.name; } catch { /* not ours */ }
  const text = [decoded, err.shortMessage, err.message, err.reason].filter(Boolean).join(' | ');
  if (pattern) assert.match(text, pattern, `failed, but for another reason: ${text.slice(0, 300)}`);
  return text;
}

describe('Meme Budgets, re-review of the fixes: stand-ins', function () {
  let ethers, deployer, user, executor, executor2, feeWallet, stranger;
  let WBNB, impl, fourManager, v2f, bsc;

  const now = async () => (await ethers.provider.getBlock('latest')).timestamp;
  const setTime = async t => { await ethers.provider.send('evm_setNextBlockTimestamp', [Number(t)]); };
  const advance = async s => { await ethers.provider.send('evm_increaseTime', [s]); await ethers.provider.send('evm_mine', []); };
  const bal = (t, a) => new ethers.Contract(t.target || t, ERC20, ethers.provider).balanceOf(a.target || a.address || a);
  const cfg = fields => ({
    feeWallet: feeWallet.address, feeBps: 100, wrapped: WBNB.target, fourMemeManager: fourManager.target,
    fourMemeTokenImplementations: [impl.target], v2Factory: v2f.target, v2FeeBps: 25, virtualsBonding: ethers.ZeroAddress,
    virtualsRouter: ethers.ZeroAddress, virtualToken: ethers.ZeroAddress, clankerFactory: ethers.ZeroAddress, clankerHooks: [],
    clankerTickSpacing: 0, poolManager: ethers.ZeroAddress, ...fields,
  });
  const params = async (fields = {}) => ({
    executor: executor.address, quote: WBNB.target, perTradeMax: E18 / 10n, periodMax: E18 / 2n, periodSecs: DAY, maxBuys: 5,
    totalMax: E18, maxMcap: 2n * 10n ** 24n, validUntil: (await now()) + 7 * DAY, maxLossBps: 2000, ...fields,
  });
  async function openBudget(c, fields) {
    await (await c.connect(user).openBudget(await params(fields))).wait();
    return c.budgetCount();
  }
  /** A four.meme coin on the curve: a clone of the token code, listed by the manager, which holds coins to sell. */
  async function curveCoin(listed = true) {
    const tx = await (await deployer.sendTransaction({ data: cloneCreationCode(impl.target) })).wait();
    const t = await ethers.getContractAt('MockFourToken', tx.contractAddress, deployer);
    await (await t.init(deployer.address, 10n ** 27n, WBNB.target)).wait();
    if (listed) await (await fourManager.list(t.target)).wait();
    await (await t.transfer(fourManager.target, 10n ** 26n)).wait();
    return t;
  }

  before(async function () {
    ({ ethers } = await network.create('local'));
    [deployer, user, executor, executor2, feeWallet, stranger] = await ethers.getSigners();
    WBNB = await ethers.deployContract('MockWrappedNative');
    impl = await ethers.deployContract('MockFourToken');
    fourManager = await ethers.deployContract('MockFourManager');
    await (await fourManager.setRate(1000)).wait();
    await (await deployer.sendTransaction({ to: fourManager.target, value: 50n * E18 })).wait();
    v2f = await ethers.deployContract('MockV2Factory');
    bsc = await ethers.deployContract('RektBullMemeBudgets', [cfg()]);
    await (await WBNB.connect(user).deposit({ value: 100n * E18 })).wait();
    await (await WBNB.connect(user).approve(bsc.target, ethers.MaxUint256)).wait();
  });

  // ── M-1's fix, variants ────────────────────────────────────────────────

  it("held (M-1): a manager that doesn't answer _tokenInfos (it reverts, or has no code) lists nothing: every coin is refused, none passes by default", async function () {
    const coin = await curveCoin();
    for (const manager of [v2f.target /* a contract without _tokenInfos: the call reverts */, stranger.address /* no code: an empty answer */]) {
      const c = await ethers.deployContract('RektBullMemeBudgets', [cfg({ fourMemeManager: manager })]);
      await (await WBNB.connect(user).approve(c.target, ethers.MaxUint256)).wait();
      const id = await openBudget(c);
      await failsWith(c.connect(executor).buy(id, coin.target, V.four, E18 / 100n, 1n), /CoinNotAllowed/, c.interface);
      await failsWith(c.connect(executor).buy(id, coin.target, V.v2, E18 / 100n, 1n), /CoinNotAllowed/, c.interface);
    }
  });

  it('held (M-1): a coin the manager lists that is not a clone of the token code is still refused (both checks are needed)', async function () {
    const plain = await ethers.deployContract('MockPlainCoin');
    await (await fourManager.list(plain.target)).wait();
    const id = await openBudget(bsc);
    await failsWith(bsc.connect(executor).buy(id, plain.target, V.four, E18 / 100n, 1n), /CoinNotAllowed/, bsc.interface);
  });

  // ── L-1's fix, the edges ───────────────────────────────────────────────

  it('held (L-1): a sale at exactly sellUntil goes through, one second later it is refused; the owner still withdraws', async function () {
    const coin = await curveCoin();
    const id = await openBudget(bsc);
    await (await bsc.connect(executor).buy(id, coin.target, V.four, E18 / 100n, 1n)).wait();
    const p = await bsc.positions(user.address, coin.target);
    assert.equal(p.sellUntil, (await bsc.budgets(id)).validUntil + 30n * BigInt(DAY));
    const quarter = p.amount / 4n;
    await setTime(p.sellUntil);
    await (await bsc.connect(executor).sell(user.address, coin.target, V.four, quarter, 1n)).wait();
    await setTime(p.sellUntil + 1n);
    await failsWith(bsc.connect(executor).sell(user.address, coin.target, V.four, quarter, 1n), /SellEnded/, bsc.interface);
    await (await bsc.connect(user).withdraw(coin.target)).wait();
    assert.equal((await bsc.positions(user.address, coin.target)).budgetId, 0n);
  });

  it("held (L-1): only the owner ends a position; after it the executor's next buy starts a new position with only the new coins, and the old coins stay the owner's", async function () {
    const coin = await curveCoin();
    const id = await openBudget(bsc);
    await (await bsc.connect(executor).buy(id, coin.target, V.four, E18 / 100n, 1n)).wait();
    const hold = await bsc.holdOf(user.address);
    const old = await bal(coin, hold);
    await failsWith(bsc.connect(executor).endPosition(coin.target), /OverPosition/, bsc.interface);
    await (await bsc.connect(user).endPosition(coin.target)).wait();
    await failsWith(bsc.connect(user).endPosition(coin.target), /OverPosition/, bsc.interface);
    await (await bsc.connect(executor).buy(id, coin.target, V.four, E18 / 200n, 1n)).wait();
    const p = await bsc.positions(user.address, coin.target);
    assert.equal(p.amount, await bal(coin, hold) - old, 'the new position counts only what it bought');
    assert.equal(p.cost, E18 / 200n);
    await failsWith(bsc.connect(executor).sell(user.address, coin.target, V.four, p.amount + 1000n, 1n), /OverPosition/, bsc.interface);
    await (await bsc.connect(user).withdraw(coin.target)).wait();
    assert.equal(await bal(coin, hold), 0n);
  });

  // ── I-1's fix: what it does to positions ───────────────────────────────

  it("held (I-1): a new budget's executor that takes over a cancelled budget's position can't sell the old coins, at any floor", async function () {
    const coin = await curveCoin();
    const id = await openBudget(bsc, { maxLossBps: 0 }); // the old position: no loss allowed
    await (await bsc.connect(executor).buy(id, coin.target, V.four, E18 / 10n, 1n)).wait();
    const hold = await bsc.holdOf(user.address);
    const old = await bal(coin, hold);
    await (await bsc.connect(user).cancelBudget(id)).wait();
    const id2 = await openBudget(bsc, { executor: executor2.address, maxLossBps: 10_000 }); // a new budget: any loss allowed
    await (await bsc.connect(executor2).buy(id2, coin.target, V.four, 1000n, 1n)).wait(); // a dust buy takes the position over
    const p = await bsc.positions(user.address, coin.target);
    assert.equal(p.budgetId, id2);
    assert.equal(p.amount, await bal(coin, hold) - old, 'only the dust it bought');
    await failsWith(bsc.connect(executor2).sell(user.address, coin.target, V.four, old, 1n), /OverPosition/, bsc.interface);
    await failsWith(bsc.connect(executor).sell(user.address, coin.target, V.four, old, 1n), /NotExecutor/, bsc.interface);
    await (await bsc.connect(user).withdraw(coin.target)).wait();
  });

  it("RR-1 (Info, fixed): that same dust buy ends the old position's exit rule, and says so: PositionEnded names it; the coins stay in the hold", async function () {
    const coin = await curveCoin();
    const id = await openBudget(bsc);
    await (await bsc.connect(executor).buy(id, coin.target, V.four, E18 / 10n, 1n)).wait();
    const hold = await bsc.holdOf(user.address);
    const old = await bal(coin, hold);
    await (await bsc.connect(user).cancelBudget(id)).wait();
    // Still sellable for the owner (a stop-loss or take-profit), as the docs promise for a cancelled budget...
    await bsc.connect(executor).sell.staticCall(user.address, coin.target, V.four, old, 1n);
    // ...until any other live budget of the owner buys one unit's worth of the coin.
    const id2 = await openBudget(bsc);
    const r = await (await bsc.connect(executor).buy(id2, coin.target, V.four, 1000n, 1n)).wait();
    const ended = r.logs.map(l => { try { return bsc.interface.parseLog(l); } catch { return null; } }).find(e => e?.name === 'PositionEnded');
    assert.ok(ended, 'an event says the old position ended');
    assert.deepEqual([ended.args.owner, ended.args.token], [user.address, coin.target]);
    await failsWith(bsc.connect(executor).sell(user.address, coin.target, V.four, old, 1n), /OverPosition/, bsc.interface);
    assert.ok(await bal(coin, hold) >= old, 'the coins are still in the hold, the owner\'s to withdraw');
    await (await bsc.connect(user).withdraw(coin.target)).wait();
  });

  it("RR-2 (Info): a budget that ended but wasn't cancelled keeps its coin from the owner's new budget for SELL_GRACE (30 days), unless the owner cancels the old budget or ends the position", async function () {
    const coin = await curveCoin();
    const id = await openBudget(bsc, { validUntil: (await now()) + DAY });
    await (await bsc.connect(executor).buy(id, coin.target, V.four, E18 / 100n, 1n)).wait();
    await advance(2 * DAY); // the budget has ended; the user renews with a new one
    const id2 = await openBudget(bsc);
    await failsWith(bsc.connect(executor).buy(id2, coin.target, V.four, E18 / 100n, 1n), /PositionElsewhere/, bsc.interface);
    await advance(20 * DAY);
    await failsWith(bsc.connect(executor).buy(id2, coin.target, V.four, E18 / 100n, 1n), /PositionElsewhere|Expired/, bsc.interface);
    const id3 = await openBudget(bsc);
    await failsWith(bsc.connect(executor).buy(id3, coin.target, V.four, E18 / 100n, 1n), /PositionElsewhere/, bsc.interface);
    await (await bsc.connect(user).cancelBudget(id)).wait(); // the way out
    await (await bsc.connect(executor).buy(id3, coin.target, V.four, E18 / 100n, 1n)).wait();
    await (await bsc.connect(user).withdraw(coin.target)).wait();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Variants against the real launchpads, on local copies of BNB Chain and Base
// ─────────────────────────────────────────────────────────────────────────────

const FORK = process.env.FABLE2_FORK !== '0';
async function fork(name) {
  if (!FORK) return null;
  try {
    const c = await network.create(name);
    await c.ethers.provider.send('evm_mine', []);
    return c.ethers;
  } catch (e) {
    console.log(`  (skipping ${name}: ${String(e.message).slice(0, 120)})`);
    return null;
  }
}

describe('Meme Budgets, re-review of the fixes: BNB Chain copy', function () {
  const P = { wrapped: '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c', manager: '0x5c952063c7fc8610ffdb798152d69f0b9550762b', impl: '0x7330d8865f4b6800b72bdd73e2007833a5d45c94', factory: '0xca143ce32fe78f1f7019d7d551a6402fc5350c73' };
  let ethers;
  before(async function () { ethers = await fork('bscMainnetFork'); });

  it("held (M-1): a real four.meme coin still on its curve can't be given a PancakeSwap pool by a stranger: the coin refuses transfers to its pool before graduation", async function (t) {
    if (!ethers) return t.skip('no BNB Chain RPC');
    const [, , , attacker] = await ethers.getSigners();
    const tm = new ethers.Contract(P.manager, ['function _tokenCount() view returns (uint256)', 'function _tokens(uint256) view returns (address)',
      'function buyTokenAMAP(address token, address to, uint256 funds, uint256 minAmount) payable',
      'function _tokenInfos(address) view returns (address base, address quote, uint256 template, uint256 totalSupply, uint256 maxOffers, uint256 maxRaising, uint256 launchTime, uint256 offers, uint256 funds, uint256 lastPrice, uint256 K, uint256 T, uint256 status)'], attacker);
    const code = '0x363d3d373d3d3d363d73' + P.impl.slice(2) + '5af43d82803e903d91602b57fd5bf3';
    const count = Number(await tm._tokenCount());
    let coin = null;
    for (let i = count - 1; i > count - 400 && !coin; i--) {
      const a = await tm._tokens(i);
      if ((await ethers.provider.getCode(a)) !== code) continue;
      const info = await tm._tokenInfos(a);
      if (info.quote === ethers.ZeroAddress && info.funds < info.maxRaising) coin = new ethers.Contract(a, ERC20, attacker);
    }
    if (!coin) return t.skip('no coin of the listed token code on its curve among the newest 400');
    await (await tm.buyTokenAMAP(coin.target, attacker.address, E18 / 10n, 0n, { value: E18 / 10n })).wait();
    const have = await coin.balanceOf(attacker.address);
    assert.ok(have > 0n);
    const factory = new ethers.Contract(P.factory, ['function createPair(address,address) returns (address)', 'function getPair(address,address) view returns (address)'], attacker);
    if (await factory.getPair(coin.target, P.wrapped) === ethers.ZeroAddress) await (await factory.createPair(coin.target, P.wrapped)).wait();
    const pair = await factory.getPair(coin.target, P.wrapped);
    await failsWith(coin.transfer(pair, have / 2n), /pool transfer blocked before migration/);
    await (await coin.transfer(ethers.Wallet.createRandom().address, have / 10n)).wait(); // other transfers work
  });
});

describe('Meme Budgets, re-review of the fixes: Base copy', function () {
  const WETH = '0x4200000000000000000000000000000000000006';
  const HOOKS = ['0xb429d62f8f3bffb98cdb9569533ea23bf0ba28cc', '0xd60d6b218116cfd801e28f78d011a203d2b068cc'];
  const COIN = '0x1977c684ffa89c1196494fac244daa263a79fe21';
  let ethers;
  before(async function () { ethers = await fork('baseMainnetFork'); });

  it("held (M-2): a pool a stranger opens on Clanker's hook (initializePoolOpen) gets no locker recorded (tried on both listed hooks; at least one must open)", async function (t) {
    if (!ethers) return t.skip('no Base RPC');
    const [, , , attacker] = await ethers.getSigners();
    const coder = ethers.AbiCoder.defaultAbiCoder();
    const KEY = 'tuple(address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks)';
    const poolData = coder.encode(['tuple(address,bytes,bytes)'], [[ethers.ZeroAddress, '0x', coder.encode(['uint24', 'uint24'], [10000, 10000])]]);
    let opened = 0;
    for (const h of HOOKS) {
      const hook = new ethers.Contract(h, [`function initializePoolOpen(address clanker, address pairedToken, int24 tickIfToken0IsClanker, int24 tickSpacing, bytes poolData) returns (${KEY})`, 'function locker(bytes32) view returns (address)'], attacker);
      const id = ethers.keccak256(coder.encode(['address', 'address', 'uint24', 'int24', 'address'], [COIN, WETH, 0x800000, 200, h]));
      assert.equal(await hook.locker(id), ethers.ZeroAddress);
      try { await (await hook.initializePoolOpen(COIN, WETH, -200000, 200, poolData)).wait(); opened++; } catch (e) { console.log(`    ${h}: initializePoolOpen refused (${String(e.shortMessage || e.message).slice(0, 80)})`); }
      assert.equal(await hook.locker(id), ethers.ZeroAddress, 'still no locker after the stranger opened the pool');
    }
    assert.ok(opened >= 1, 'at least one hook let the stranger open a pool');
    console.log(`    pools opened by the stranger: ${opened} of ${HOOKS.length}; lockers recorded: 0`);
  });
});
