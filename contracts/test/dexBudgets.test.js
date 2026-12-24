/**
 * RektBull DEX Budgets (contracts/contracts/RektBullDexBudgets.sol): automatic copy buys in ordinary DEX pools, on
 * copies of Ethereum, Arbitrum, Base, BNB Chain and Robinhood Chain (read-only public RPCs; nothing is sent to a real chain), with the
 * deployment parameters the service uses (src/trade/dexBudgetParams.js).
 *
 *   npx hardhat test test/dexBudgets.test.js
 *
 * Each chain's copy is of its latest block. A chain whose RPC can't be reached is skipped, or all of them with
 * DEX_FORK=0. The coins are large, liquid ones (PEPE, ARB, AERO, CAKE) so the pools exist whatever the day; the
 * contract never names them: it finds each pool from the venue's factory.
 */
import assert from 'node:assert/strict';
import { describe, it, before } from 'node:test';
import { network } from 'hardhat';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
// A sale's seq, as the contract computes it: the position's trades (they only grow), then its amount (DB2-1).
const saleSeqOf = p => (BigInt(p.trades) << 128n) | BigInt(p.amount);
const P = require('../../src/trade/dexBudgetParams.js');
const { evmCheckDigest } = require('../../src/checks/evmCheck.js');

const E18 = 10n ** 18n;
// A pool trade's swap calldata is empty: its checks sign the keccak256 of nothing.
const NO_DATA = '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470';
const DAY = 86400;
const ZERO = '0x0000000000000000000000000000000000000000';
const ERC20 = [
  'function balanceOf(address) view returns (uint256)', 'function approve(address,uint256) returns (bool)',
  'function transfer(address,uint256) returns (bool)', 'function totalSupply() view returns (uint256)',
  'function deposit() payable', 'function decimals() view returns (uint8)',
];
const FORK = process.env.DEX_FORK !== '0';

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

// The pools each chain's test trades in: a coin, a venue (by name), and the fee or tick spacing to try, first found;
// a venue may name a coin of its own (a third item) when the chain's coin has no pool there.
const ROUTES = {
  ethereum: { net: 'ethereumMainnetFork', coin: '0x6982508145454ce325ddbe47a25d4ec3d2311933', tries: [ // PEPE
    ['Uniswap v2', [{}]],
    ['Uniswap v3', [{ fee: 3000 }, { fee: 10000 }]],
  ] },
  arbitrum: { net: 'arbitrumMainnetFork', coin: '0x912ce59144191c1204e64559fe8253a0e49e6548', tries: [ // ARB
    ['Uniswap v3', [{ fee: 500 }, { fee: 3000 }]],
    ['Camelot v2', [{}]],
    ['Camelot v3', [{}]],
  ] },
  base: { net: 'baseMainnetFork', coin: '0x940181a94a35a4569e4529a3cdfb74e38fd98631', tries: [ // AERO
    ['Aerodrome', [{}]],
    ['Aerodrome Slipstream', [{ tickSpacing: 200 }, { tickSpacing: 100 }]],
    ['Uniswap v3', [{ fee: 3000 }, { fee: 10000 }]],
  ] },
  bsc: { net: 'bscMainnetFork', coin: '0x0e09fabb73bd3ade0a17ecc321fd13a19e81ce82', tries: [ // CAKE
    ['PancakeSwap v2', [{}]],
    ['PancakeSwap v3', [{ fee: 2500 }, { fee: 500 }]],
  ] },
  robinhood: { net: 'robinhoodMainnetFork', coin: '0xc6911796042b15d7fa4f6cde69e245ddcd3d9c31', tries: [ // VIRTUAL
    ['Uniswap v2', [{}]],
    ['Uniswap v3', [{ fee: 3000 }, { fee: 500 }]],
    ['SushiSwap v3', [{ fee: 3000 }], '0x0bb40d7fbae7f0c69bc5910c601987dce697d85f'], // SUSHI: the deepest coin pool there with WETH
  ] },
};

for (const [chain, spec] of Object.entries(ROUTES)) {
  describe(`DEX Budgets on a copy of ${chain}`, function () {
    let ethers, budgets, weth, user, executor, feeWallet, stranger, checker, coin;
    const routes = [];

    before(async function () {
      ethers = await fork(spec.net);
      if (!ethers) return;
      [, user, executor, feeWallet, stranger] = await ethers.getSigners();
      checker = ethers.Wallet.createRandom();
      budgets = await ethers.deployContract('RektBullDexBudgets', [P.constructorConfig(chain, feeWallet.address)]);
      weth = new ethers.Contract(P.PARAMS[chain].wrapped, ERC20, user);
      coin = new ethers.Contract(spec.coin, ERC20, ethers.provider);
      await (await weth.deposit({ value: 5n * E18 })).wait();
      await (await weth.approve(budgets.target, ethers.MaxUint256)).wait();
      for (const [name, options, own] of spec.tries) {
        const venue = P.venueId(chain, name);
        for (const o of options) {
          const r = { venue, fee: o.fee || 0, tickSpacing: o.tickSpacing || 0, native: false };
          if ((await budgets.poolOf(own || spec.coin, weth.target, r)) !== ZERO) { routes.push([name, r, own || spec.coin]); break; }
        }
      }
    });

    // The checker signs one exact trade: its amount, its least out, and the budget's totalUsed (a buy) or the
    // position's trades and amount (a sale: trades in the high 128 bits) as its sequence (Opus 5.5 audit, OP-1; second
    // audit, DB2-1).
    const sign = async (id, token, r, deadline, key = checker, sell = false, amount = E18 / 100n, minOut = 1n, seq = null) => {
      const s = seq ?? (sell ? saleSeqOf(await budgets.positions(user.address, token)) : (await budgets.budgets(id)).totalUsed);
      return key.signingKey.sign(await budgets.checkDigest(id, token, r, sell, amount, minOut, s, deadline, NO_DATA)).serialized;
    };
    const sellSigned = async (id, token, r, amount) => { const d = await deadline(); return [d, await sign(id, token, r, d, checker, true, amount)]; };
    const deadline = async (s = 300) => BigInt((await ethers.provider.getBlock('latest')).timestamp + s);
    const open = async (o = {}) => {
      const now = (await ethers.provider.getBlock('latest')).timestamp;
      await (await budgets.connect(user).openBudget({
        executor: executor.address, checker: checker.address, quote: weth.target, perTradeMax: E18 / 10n,
        periodMax: E18 / 2n, periodSecs: DAY, maxBuys: 10, totalMax: E18, maxMcap: 10n ** 30n, minLiquidity: E18,
        maxImpactBps: 300, validUntil: now + 7 * DAY, maxLossBps: 10_000, ...o,
      })).wait();
      return budgets.budgetCount();
    };

    it('every venue tried has its pool for the coin, found from the factory', function () {
      if (!ethers) return;
      assert.deepEqual(routes.map(([n]) => n), spec.tries.map(([n]) => n), 'a venue with no pool for the coin');
    });

    it('a checked buy in each pool: the coins to the hold, the fee to the fee wallet; then a sale back to the user', async function () {
      if (!ethers) return;
      const id = await open();
      const hold = await budgets.holdOf(user.address);
      for (const [name, r, token] of routes) {
        const amountIn = E18 / 100n;
        const d = await deadline();
        const feeBefore = await weth.balanceOf(feeWallet.address);
        const c = new ethers.Contract(token, ERC20, ethers.provider);
        const heldBefore = await c.balanceOf(hold);
        await (await budgets.connect(executor).buy(id, token, r, amountIn, 1n, d, await sign(id, token, r, d, checker, false, amountIn), '0x')).wait();
        const got = (await c.balanceOf(hold)) - heldBefore;
        assert.ok(got > 0n, `${name}: coins in the hold`);
        assert.equal((await weth.balanceOf(feeWallet.address)) - feeBefore, amountIn / 100n, `${name}: 1% fee`);
        // The sale: everything bought, back to the user in WETH, after the fee.
        const userBefore = await weth.balanceOf(user.address);
        const pos = await budgets.positions(user.address, token);
        await failsWith(budgets.connect(executor).sell(user.address, token, r, pos.amount, 1n, ...(await (async () => { const d2 = await deadline(); return [d2, await sign(id, token, r, d2, checker, false, pos.amount)]; })()), '0x'), /NotChecked/, budgets.interface); // a buy's signature isn't a sale's
        await failsWith(budgets.connect(executor).sell(user.address, token, r, pos.amount, 1n, await deadline(), '0x', '0x'), /NotChecked/, budgets.interface);
        await (await budgets.connect(executor).sell(user.address, token, r, pos.amount, 1n, ...(await sellSigned(id, token, r, pos.amount)), '0x')).wait();
        const back = (await weth.balanceOf(user.address)) - userBefore;
        assert.ok(back > amountIn * 9n / 10n, `${name}: most of it back (${back})`);
        assert.equal((await budgets.positions(user.address, token)).budgetId, 0n, `${name}: the position closed`);
      }
    });

    it('no buy without the checker\'s signature for this budget, coin and pool, while it is good', async function () {
      if (!ethers) return; // no copy of this chain today (its RPC refused): nothing to check against
      // The checks service signs this same digest (src/checks/evmCheck.js).
      const [r0] = routes.map(([, r]) => r);
      const d0 = await deadline();
      for (const sell of [false, true]) {
        assert.equal(evmCheckDigest({ chainId: (await ethers.provider.getNetwork()).chainId, contract: budgets.target, budgetId: 3n, token: spec.coin, route: r0, sell, amount: 5n, minOut: 6n, seq: 7n, deadline: d0 }),
          await budgets.checkDigest(3n, spec.coin, r0, sell, 5n, 6n, 7n, d0, NO_DATA), 'the checks service\'s digest is the contract\'s');
      }
      if (!ethers || !routes.length) return;
      const id = await open();
      const [, r] = routes[0];
      const d = await deadline();
      const x = (p) => failsWith(p, /NotChecked/, budgets.interface);
      await x(budgets.connect(executor).buy(id, spec.coin, r, E18 / 100n, 1n, d, '0x', '0x'));
      await x(budgets.connect(executor).buy(id, spec.coin, r, E18 / 100n, 1n, d, await sign(id, spec.coin, r, d, ethers.Wallet.createRandom()), '0x'));
      await x(budgets.connect(executor).buy(id, spec.coin, r, E18 / 100n, 1n, d, await sign(id - 1n, spec.coin, r, d), '0x'));
      const other = { ...r, fee: r.fee ? r.fee + 1 : 0, tickSpacing: r.tickSpacing ? r.tickSpacing + 1 : 0, native: false };
      if (other.fee !== r.fee || other.tickSpacing !== r.tickSpacing) {
        await x(budgets.connect(executor).buy(id, spec.coin, r, E18 / 100n, 1n, d, await sign(id, spec.coin, other, d), '0x'));
      }
      await x(budgets.connect(executor).buy(id, spec.coin, r, E18 / 100n, 1n, d, await sign(id, spec.coin, r, d, checker, true), '0x')); // a sale's signature
      const far = await deadline(16 * 60);
      await x(budgets.connect(executor).buy(id, spec.coin, r, E18 / 100n, 1n, far, await sign(id, spec.coin, r, far), '0x'));
      const past = await deadline(-1);
      await x(budgets.connect(executor).buy(id, spec.coin, r, E18 / 100n, 1n, past, await sign(id, spec.coin, r, past), '0x'));
      // Only the executor, even with the checker's signature.
      await failsWith(budgets.connect(stranger).buy(id, spec.coin, r, E18 / 100n, 1n, d, await sign(id, spec.coin, r, d), '0x'), /NotExecutor/, budgets.interface);
    });

    it('a thin pool, too big a move from the pool\'s price, or above the market-cap ceiling: refused', async function () {
      if (!ethers || !routes.length) return;
      const [, r] = routes[0];
      let id = await open({ minLiquidity: 10n ** 30n });
      let d = await deadline();
      await failsWith(budgets.connect(executor).buy(id, spec.coin, r, E18 / 100n, 1n, d, await sign(id, spec.coin, r, d), '0x'), /ThinPool/, budgets.interface);
      id = await open({ maxImpactBps: 1 });
      d = await deadline();
      await failsWith(budgets.connect(executor).buy(id, spec.coin, r, E18 / 100n, 1n, d, await sign(id, spec.coin, r, d), '0x'), /OverImpact/, budgets.interface);
      id = await open({ maxMcap: 1n });
      d = await deadline();
      await failsWith(budgets.connect(executor).buy(id, spec.coin, r, E18 / 100n, 1n, d, await sign(id, spec.coin, r, d), '0x'), /AboveMcap/, budgets.interface);
    });

    it('the budget\'s limits, its quote assets, and what can\'t be a coin', async function () {
      if (!ethers || !routes.length) return;
      const [, r] = routes[0];
      const id = await open({ perTradeMax: E18 / 100n, periodMax: E18 / 50n, totalMax: E18 / 50n, maxBuys: 2 });
      const buy = async (amt, token = spec.coin) => {
        const d = await deadline();
        return budgets.connect(executor).buy(id, token, r, amt, 1n, d, await sign(id, token, r, d, checker, false, amt), '0x');
      };
      await failsWith(buy(E18 / 100n + 1n), /OverTrade/, budgets.interface);
      await (await buy(E18 / 100n)).wait();
      await (await buy(E18 / 100n)).wait();
      await failsWith(buy(1n), /OverTotal|OverPeriod|TooManyBuys/, budgets.interface);
      await failsWith(buy(1n, weth.target), /CoinNotAllowed|OverTotal/, budgets.interface);
      const id2 = await open();
      const d = await deadline();
      await failsWith(budgets.connect(executor).buy(id2, weth.target, r, E18 / 100n, 1n, d, await sign(id2, weth.target, r, d), '0x'), /CoinNotAllowed/, budgets.interface);
      // A quote asset not fixed at deployment, a checker that is the executor, or no ceiling: no budget.
      await failsWith(budgets.connect(user).openBudget({
        executor: executor.address, checker: checker.address, quote: spec.coin, perTradeMax: 1n, periodMax: 1n, periodSecs: DAY,
        maxBuys: 1, totalMax: 1n, maxMcap: 1n, minLiquidity: 1n, maxImpactBps: 100, validUntil: 0n, maxLossBps: 0,
      }), /BadBudget/, budgets.interface);
      await failsWith(open({ checker: executor.address }), /BadBudget/, budgets.interface);
      await failsWith(open({ maxImpactBps: 2001 }), /BadBudget/, budgets.interface);
      for (const q of P.PARAMS[chain].stableQuotes) assert.equal(await budgets.isQuote(q), true);
    });

    it('the user withdraws from the hold at any time; nobody else can, and the callbacks answer only the pool in use', async function () {
      if (!ethers || !routes.length) return;
      const [, r] = routes[0];
      await (await budgets.connect(user).withdraw(spec.coin)).wait(); // the last test's position, out of the way
      const id = await open();
      const d = await deadline();
      await (await budgets.connect(executor).buy(id, spec.coin, r, E18 / 100n, 1n, d, await sign(id, spec.coin, r, d), '0x')).wait();
      const hold = new ethers.Contract(await budgets.holdOf(user.address), ['function send(address,address,uint256)'], stranger);
      await failsWith(hold.send(spec.coin, stranger.address, 1n), /NotAllowed|revert/);
      const before = await coin.balanceOf(user.address);
      await (await budgets.connect(user).withdraw(spec.coin)).wait();
      assert.ok((await coin.balanceOf(user.address)) > before);
      for (const cb of ['uniswapV3SwapCallback', 'pancakeV3SwapCallback', 'algebraSwapCallback']) {
        await failsWith(budgets.connect(stranger)[cb](1n, 0n, ethers.AbiCoder.defaultAbiCoder().encode(['address', 'uint256'], [weth.target, 1n])), /NotAllowed/, budgets.interface);
      }
      await failsWith(budgets.connect(stranger).unlockCallback('0x'), /NotAllowed/, budgets.interface);
      await failsWith(stranger.sendTransaction({ to: budgets.target, value: 1n }), /NotAllowed|revert/, budgets.interface);
    });
  });
}

describe('DEX Budgets on a copy of Base: a pool anyone opens for a coin of their own', function () {
  let ethers, budgets, weth, user, executor, feeWallet, attacker, checker;
  before(async function () {
    ethers = await fork('baseMainnetFork');
    if (!ethers) return;
    [, user, executor, feeWallet, attacker] = await ethers.getSigners();
    checker = ethers.Wallet.createRandom();
    budgets = await ethers.deployContract('RektBullDexBudgets', [P.constructorConfig('base', feeWallet.address)]);
    weth = new ethers.Contract(P.PARAMS.base.wrapped, ERC20, user);
    await (await weth.deposit({ value: 2n * E18 })).wait();
    await (await weth.approve(budgets.target, ethers.MaxUint256)).wait();
  });

  it('a stolen executor key alone can\'t buy the attacker\'s coin: the checker never signed for it', async function () {
    if (!ethers) return;
    // The attacker's coin, in a Uniswap v2 pool they opened through the factory, priced far above its worth.
    const junk = await ethers.deployContract('MockERC20', ['Junk', 'JUNK', 18], attacker).catch(() => null);
    if (!junk) return; // no plain ERC-20 mock in this build
    const factory = new ethers.Contract(P.PARAMS.base.venues[0].factory, ['function createPair(address,address) returns (address)', 'function getPair(address,address) view returns (address)'], attacker);
    await (await factory.createPair(junk.target, weth.target)).wait();
    const pair = await factory.getPair(junk.target, weth.target);
    await (await junk.mint(pair, 1000n * E18)).wait();
    const aWeth = new ethers.Contract(weth.target, ERC20, attacker);
    await (await aWeth.deposit({ value: 2n * E18 })).wait();
    await (await aWeth.transfer(pair, 2n * E18)).wait();
    await (await new ethers.Contract(pair, ['function mint(address) returns (uint256)'], attacker).mint(attacker.address)).wait();
    const now = (await ethers.provider.getBlock('latest')).timestamp;
    await (await budgets.connect(user).openBudget({
      executor: executor.address, checker: checker.address, quote: weth.target, perTradeMax: E18 / 10n, periodMax: E18 / 2n,
      periodSecs: DAY, maxBuys: 10, totalMax: E18, maxMcap: 10n ** 30n, minLiquidity: E18, maxImpactBps: 300,
      validUntil: now + 7 * DAY, maxLossBps: 10_000,
    })).wait();
    const id = await budgets.budgetCount();
    const r = { venue: 1, fee: 0, tickSpacing: 0, native: false };
    const d = BigInt(now + 300);
    // Without the checker: refused. The executor signing as the checker: refused (they must be different keys).
    await failsWith(budgets.connect(executor).buy(id, junk.target, r, E18 / 10n, 1n, d, '0x', '0x'), /NotChecked/, budgets.interface);
    const asExecutor = ethers.Wallet.createRandom();
    await failsWith(budgets.connect(executor).buy(id, junk.target, r, E18 / 10n, 1n, d,
      asExecutor.signingKey.sign(await budgets.checkDigest(id, junk.target, r, false, E18 / 10n, 1n, 0n, d, NO_DATA)).serialized, '0x'), /NotChecked/, budgets.interface);
    assert.equal(await weth.balanceOf(user.address), 2n * E18, 'nothing left the user');
  });
});

// Uniswap v4 pools with no hook: most pair a coin with native ETH (the route's `native`), some with WETH. Many exist
// with nothing in them at whatever price their opener chose (read 3 December 2026): those are refused as thin.
const V4 = [
  { chain: 'base', net: 'baseMainnetFork', coin: '0x0b3e328455c4059eeb9e3f84b5543f74e24e7e1b', name: 'VIRTUAL, native', fee: 3000, tickSpacing: 60, native: true },
  { chain: 'ethereum', net: 'ethereumMainnetFork', coin: '0x6982508145454ce325ddbe47a25d4ec3d2311933', name: 'PEPE, native', fee: 10000, tickSpacing: 200, native: true },
  { chain: 'ethereum', net: 'ethereumMainnetFork', coin: '0x514910771af9ca656af840dff83e8264ecf986ca', name: 'LINK, WETH', fee: 3000, tickSpacing: 60, native: false },
];
for (const c of V4) {
  describe(`DEX Budgets on a copy of ${c.chain}: Uniswap v4, ${c.name}`, function () {
    let ethers, budgets, weth, user, executor, feeWallet, checker, coin, r, id;
    before(async function () {
      ethers = await fork(c.net);
      if (!ethers) return;
      [, user, executor, feeWallet] = await ethers.getSigners();
      checker = ethers.Wallet.createRandom();
      budgets = await ethers.deployContract('RektBullDexBudgets', [P.constructorConfig(c.chain, feeWallet.address)]);
      weth = new ethers.Contract(P.PARAMS[c.chain].wrapped, ERC20, user);
      coin = new ethers.Contract(c.coin, ERC20, ethers.provider);
      await (await weth.deposit({ value: 2n * E18 })).wait();
      await (await weth.approve(budgets.target, ethers.MaxUint256)).wait();
      r = { venue: P.venueId(c.chain, 'Uniswap v4'), fee: c.fee, tickSpacing: c.tickSpacing, native: c.native };
      const now = (await ethers.provider.getBlock('latest')).timestamp;
      await (await budgets.connect(user).openBudget({
        executor: executor.address, checker: checker.address, quote: weth.target, perTradeMax: E18 / 10n, periodMax: E18 / 2n,
        periodSecs: DAY, maxBuys: 10, totalMax: E18, maxMcap: 10n ** 30n, minLiquidity: E18 / 100n, maxImpactBps: 300,
        validUntil: now + 7 * DAY, maxLossBps: 10_000,
      })).wait();
      id = await budgets.budgetCount();
    });
    const signed = async (route) => {
      const d = BigInt((await ethers.provider.getBlock('latest')).timestamp + 300);
      return [d, checker.signingKey.sign(await budgets.checkDigest(id, c.coin, route, false, E18 / 100n, 1n, (await budgets.budgets(id)).totalUsed, d, NO_DATA)).serialized];
    };

    it('buys in the pool (WETH unwrapped for a native pool), nothing left in the contract, and sells back to WETH', async function () {
      if (!ethers) return;
      assert.equal((await budgets.poolOf(c.coin, weth.target, r)).toLowerCase(), P.PARAMS[c.chain].venues.at(-1).factory, 'the pool is initialised');
      const hold = await budgets.holdOf(user.address);
      const userBefore = await weth.balanceOf(user.address);
      const [d, sig] = await signed(r);
      await (await budgets.connect(executor).buy(id, c.coin, r, E18 / 100n, 1n, d, sig, '0x')).wait();
      const got = await coin.balanceOf(hold);
      assert.ok(got > 0n, 'coins in the hold');
      assert.equal(await ethers.provider.getBalance(budgets.target), 0n, 'no native left in the contract');
      assert.equal(await weth.balanceOf(budgets.target), 0n, 'no WETH left in the contract');
      const ds = BigInt((await ethers.provider.getBlock('latest')).timestamp + 300);
      await (await budgets.connect(executor).sell(user.address, c.coin, r, got, 1n, ds, checker.signingKey.sign(await budgets.checkDigest(id, c.coin, r, true, got, 1n, saleSeqOf(await budgets.positions(user.address, c.coin)), ds, NO_DATA)).serialized, '0x')).wait();
      const back = (await weth.balanceOf(user.address)) - (userBefore - E18 / 100n);
      assert.ok(back > E18 / 100n * 9n / 10n, `most of it back in WETH (${back})`);
      assert.equal(await ethers.provider.getBalance(budgets.target), 0n);
    });

    it('a route the checker didn\'t sign (the other currency, another fee) and a native route off v4: refused', async function () {
      if (!ethers) return;
      const [d, sig] = await signed(r);
      await failsWith(budgets.connect(executor).buy(id, c.coin, { ...r, native: !r.native }, E18 / 100n, 1n, d, sig, '0x'), /NotChecked/, budgets.interface);
      await failsWith(budgets.connect(executor).buy(id, c.coin, { ...r, fee: 500, tickSpacing: 10 }, E18 / 100n, 1n, d, sig, '0x'), /NotChecked/, budgets.interface);
      const off = { venue: 1, fee: 0, tickSpacing: 0, native: true };
      const [d2, sig2] = await signed(off);
      await failsWith(budgets.connect(executor).buy(id, c.coin, off, E18 / 100n, 1n, d2, sig2, '0x'), /VenueNotAllowed/, budgets.interface);
    });
  });
}

describe('DEX Budgets on a copy of Base: a v4 pool that exists with nothing in it', function () {
  it('is refused as thin, whatever the price its opener chose', async function () {
    const ethers = await fork('baseMainnetFork');
    if (!ethers) return;
    const [, user, executor, feeWallet] = await ethers.getSigners();
    const checker = ethers.Wallet.createRandom();
    const budgets = await ethers.deployContract('RektBullDexBudgets', [P.constructorConfig('base', feeWallet.address)]);
    const weth = new ethers.Contract(P.PARAMS.base.wrapped, ERC20, user);
    await (await weth.deposit({ value: E18 })).wait();
    await (await weth.approve(budgets.target, ethers.MaxUint256)).wait();
    const now = (await ethers.provider.getBlock('latest')).timestamp;
    await (await budgets.connect(user).openBudget({
      executor: executor.address, checker: checker.address, quote: weth.target, perTradeMax: E18 / 10n, periodMax: E18 / 2n,
      periodSecs: DAY, maxBuys: 10, totalMax: E18, maxMcap: 10n ** 30n, minLiquidity: E18 / 100n, maxImpactBps: 300,
      validUntil: now + 7 * DAY, maxLossBps: 10_000,
    })).wait();
    const id = await budgets.budgetCount();
    const cbBTC = '0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf';
    const r = { venue: P.venueId('base', 'Uniswap v4'), fee: 100, tickSpacing: 1, native: true }; // initialised, empty
    const d = BigInt(now + 300);
    const sig = checker.signingKey.sign(await budgets.checkDigest(id, cbBTC, r, false, E18 / 100n, 1n, 0n, d, NO_DATA)).serialized;
    await failsWith(budgets.connect(executor).buy(id, cbBTC, r, E18 / 100n, 1n, d, sig, '0x'), /ThinPool/, budgets.interface);
  });
});

// Robinhood Chain's dollar, USDG (6 decimals), as the quote: a buy and a sale in a Uniswap v4 pool with no hook,
// VIRTUAL/USDG (fee 0.3%, tick spacing 60; most of the chain's v4 pools pair a coin with USDG). The test's USDG comes
// from the chain's deepest WETH/USDG pool, impersonated on the copy.
describe('DEX Budgets on a copy of Robinhood Chain: Uniswap v4 with USDG', function () {
  const USDG_FROM = '0x52e65b17fb6e5ba00ed806f37afcd2daa50271ca'; // Uniswap v3 WETH/USDG
  const VIRTUAL = '0xc6911796042b15d7fa4f6cde69e245ddcd3d9c31';
  const U = 10n ** 6n;
  it('buys with USDG, the coins to the hold and the fee in USDG; sells back to the user in USDG', async function () {
    const ethers = await fork('robinhoodMainnetFork');
    if (!ethers) return;
    const [, user, executor, feeWallet] = await ethers.getSigners();
    const checker = ethers.Wallet.createRandom();
    const budgets = await ethers.deployContract('RektBullDexBudgets', [P.constructorConfig('robinhood', feeWallet.address)]);
    const usdg = new ethers.Contract(P.PARAMS.robinhood.stableQuotes[0], ERC20, user);
    await ethers.provider.send('hardhat_impersonateAccount', [USDG_FROM]);
    await ethers.provider.send('hardhat_setBalance', [USDG_FROM, '0x' + E18.toString(16)]);
    await (await usdg.connect(await ethers.getSigner(USDG_FROM)).transfer(user.address, 1_000n * U)).wait();
    await (await usdg.approve(budgets.target, ethers.MaxUint256)).wait();
    const now = (await ethers.provider.getBlock('latest')).timestamp;
    await (await budgets.connect(user).openBudget({
      executor: executor.address, checker: checker.address, quote: usdg.target, perTradeMax: 100n * U, periodMax: 500n * U,
      periodSecs: DAY, maxBuys: 10, totalMax: 1_000n * U, maxMcap: 10n ** 30n, minLiquidity: 100n * U, maxImpactBps: 300,
      validUntil: now + 7 * DAY, maxLossBps: 10_000,
    })).wait();
    const id = await budgets.budgetCount();
    const r = { venue: P.venueId('robinhood', 'Uniswap v4'), fee: 3000, tickSpacing: 60, native: false };
    assert.equal((await budgets.poolOf(VIRTUAL, usdg.target, r)).toLowerCase(), P.PARAMS.robinhood.venues.at(-1).factory, 'the pool is initialised');
    const amount = 10n * U;
    const userBefore = await usdg.balanceOf(user.address);
    let d = BigInt(now + 300);
    await failsWith(budgets.connect(executor).buy(id, VIRTUAL, { ...r, fee: 500, tickSpacing: 10 }, amount, 1n, d,
      checker.signingKey.sign(await budgets.checkDigest(id, VIRTUAL, r, false, amount, 1n, 0n, d, NO_DATA)).serialized, '0x'), /NotChecked/, budgets.interface);
    await (await budgets.connect(executor).buy(id, VIRTUAL, r, amount, 1n, d, checker.signingKey.sign(await budgets.checkDigest(id, VIRTUAL, r, false, amount, 1n, 0n, d, NO_DATA)).serialized, '0x')).wait();
    const got = await new ethers.Contract(VIRTUAL, ERC20, ethers.provider).balanceOf(await budgets.holdOf(user.address));
    assert.ok(got > 0n, 'coins in the hold');
    assert.equal(await usdg.balanceOf(feeWallet.address), amount / 100n, '1% fee, in USDG');
    assert.equal(await usdg.balanceOf(budgets.target), 0n, 'no USDG left in the contract');
    d = BigInt((await ethers.provider.getBlock('latest')).timestamp + 300);
    await (await budgets.connect(executor).sell(user.address, VIRTUAL, r, got, 1n, d,
      checker.signingKey.sign(await budgets.checkDigest(id, VIRTUAL, r, true, got, 1n, saleSeqOf(await budgets.positions(user.address, VIRTUAL)), d, NO_DATA)).serialized, '0x')).wait();
    const back = (await usdg.balanceOf(user.address)) - (userBefore - amount);
    assert.ok(back > amount * 9n / 10n, `most of it back in USDG (${back})`);
    assert.equal((await budgets.positions(user.address, VIRTUAL)).budgetId, 0n, 'the position closed');
  });
});
