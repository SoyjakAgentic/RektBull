/**
 * The Opus 5.5 audit of RektBullDexBudgets (3 December 2026), its proofs turned into regression tests: each showed an
 * attack working (docs/AUDIT_BRIEF.md, section 8), and now shows it refused. On copies of Ethereum and Base (latest
 * block, public RPCs; nothing is sent to a real chain).
 *
 *   npx hardhat test nodejs test/dexBudgetsOpus.test.js
 *
 * Amounts are sized from the pool's reserves at test time. The attacker's capital comes from hardhat_setBalance and
 * hardhat_setStorageAt (in reality a flash loan or their own funds).
 */
import assert from 'node:assert/strict';
import { describe, it, before } from 'node:test';
import { network } from 'hardhat';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
// A sale's seq, as the contract computes it: the position's trades (they only grow), then its amount (DB2-1).
const saleSeqOf = p => (BigInt(p.trades) << 128n) | BigInt(p.amount);
const P = require('../../src/trade/dexBudgetParams.js');

const E18 = 10n ** 18n;
// A pool trade's swap calldata is empty: its checks sign the keccak256 of nothing.
const NO_DATA = '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470';
const DAY = 86400;
const ERC20 = [
  'function balanceOf(address) view returns (uint256)', 'function approve(address,uint256) returns (bool)',
  'function transfer(address,uint256) returns (bool)', 'function totalSupply() view returns (uint256)',
  'function deposit() payable',
];
const PAIR = [
  'function getReserves() view returns (uint112,uint112,uint32)', 'function token0() view returns (address)',
  'function swap(uint256,uint256,address,bytes)',
];
const PEPE = '0x6982508145454ce325ddbe47a25d4ec3d2311933';
const PEPE_BALANCE_SLOT = 1n; // read onchain: keccak(holder, 1) holds balanceOf(holder)
const v2Out = (a, rIn, rOut) => (a * 997n * rOut) / (rIn * 1000n + a * 997n);
const hex = (v) => '0x' + v.toString(16);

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
  const c = await network.create(name);
  await c.ethers.provider.send('evm_mine', []);
  return c.ethers;
}

/** A copy of Ethereum with the contract deployed as the service would, and PEPE/WETH's Uniswap v2 pair. */
async function ethereumSetup() {
  const ethers = await fork('ethereumMainnetFork');
  const signers = await ethers.getSigners();
  const [, executor, feeWallet, attacker] = signers;
  const users = signers.slice(4, 7);
  const checker = ethers.Wallet.createRandom();
  const budgets = await ethers.deployContract('RektBullDexBudgets', [P.constructorConfig('ethereum', feeWallet.address)]);
  const weth = new ethers.Contract(P.PARAMS.ethereum.wrapped, ERC20, ethers.provider);
  const pepe = new ethers.Contract(PEPE, ERC20, ethers.provider);
  const r = { venue: P.venueId('ethereum', 'Uniswap v2'), fee: 0, tickSpacing: 0, native: false };
  const pairAddr = await budgets.poolOf(PEPE, weth.target, r);
  const pair = new ethers.Contract(pairAddr, PAIR, ethers.provider);
  const pepeIs0 = (await pair.token0()).toLowerCase() === PEPE;
  const reserves = async () => {
    const [a, b] = await pair.getReserves();
    return pepeIs0 ? { q: b, c: a } : { q: a, c: b }; // q: WETH, c: PEPE
  };
  for (const s of [attacker, ...users]) await ethers.provider.send('hardhat_setBalance', [s.address, hex(100_000n * E18)]);
  const now = async () => BigInt((await ethers.provider.getBlock('latest')).timestamp);
  // The checker signs one exact trade at the budget's spend so far (a buy) or the position's coins (a sale).
  const sign = async (id, token, route, sell, amount, minOut, deadline, owner = null) => {
    const seq = sell ? saleSeqOf(await budgets.positions(owner, token)) : (await budgets.budgets(id)).totalUsed;
    return checker.signingKey.sign(await budgets.checkDigest(id, token, route, sell, amount, minOut, seq, deadline, NO_DATA)).serialized;
  };
  // The service's way to price a trade: simulated with a least out no trade meets (its signature can never fill).
  const simulate = async (args) => {
    const { id, token = PEPE, route = r, sell = false, amount, deadline, owner } = args;
    const sig = await sign(id, token, route, sell, amount, ethers.MaxUint256, deadline, owner);
    try {
      if (sell) await budgets.connect(executor).sell.staticCall(owner, token, route, amount, ethers.MaxUint256, deadline, sig, '0x');
      else await budgets.connect(executor).buy.staticCall(id, token, route, amount, ethers.MaxUint256, deadline, sig, '0x');
    } catch (e) {
      const err = budgets.interface.parseError(String(e.data || '').match(/0x[0-9a-f]{8,}/i)?.[0] || '0x');
      if (err?.name === 'BelowMinimum') return err.args[0];
      throw e;
    }
    throw new Error('the simulation filled');
  };
  // An honest trade: priced by simulation, signed at that less 1%, sent.
  const honestBuy = async (id, amount) => {
    const d = (await now()) + 120n;
    const minOut = (await simulate({ id, amount, deadline: d })) * 99n / 100n;
    const sig = await sign(id, PEPE, r, false, amount, minOut, d);
    await (await budgets.connect(executor).buy(id, PEPE, r, amount, minOut, d, sig, '0x')).wait();
    return { d, sig, minOut, amount };
  };
  const honestSale = async (id, owner, amount) => {
    const d = (await now()) + 120n;
    const minOut = (await simulate({ id, sell: true, owner, amount, deadline: d })) * 99n / 100n;
    const sig = await sign(id, PEPE, r, true, amount, minOut, d, owner);
    await (await budgets.connect(executor).sell(owner, PEPE, r, amount, minOut, d, sig, '0x')).wait();
    return { d, sig, minOut, amount };
  };
  // The attacker trades in the pair directly (transfer in, swap out), as anyone can.
  const pairSwap = async (from, tokenIn, amountIn) => {
    const { q, c } = await reserves();
    const inIsPepe = tokenIn === PEPE;
    const out = inIsPepe ? v2Out(amountIn, c, q) : v2Out(amountIn, q, c);
    await (await new ethers.Contract(tokenIn, ERC20, from).transfer(pairAddr, amountIn)).wait();
    const outIs0 = inIsPepe ? !pepeIs0 : pepeIs0;
    await (await pair.connect(from).swap(outIs0 ? out : 0n, outIs0 ? 0n : out, from.address, '0x')).wait();
    return out;
  };
  const givePepe = async (to, amount) => {
    const slot = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['address', 'uint256'], [to, PEPE_BALANCE_SLOT]));
    await ethers.provider.send('hardhat_setStorageAt', [PEPE, slot, ethers.toBeHex(amount, 32)]);
    assert.equal(await pepe.balanceOf(to), amount, 'PEPE balance written');
  };
  const fund = async (s, amount) => {
    await (await weth.connect(s).deposit({ value: amount })).wait();
    await (await weth.connect(s).approve(budgets.target, ethers.MaxUint256)).wait();
  };
  const open = async (user, o) => {
    await (await budgets.connect(user).openBudget({
      executor: executor.address, checker: checker.address, quote: weth.target, periodSecs: DAY, maxBuys: 8,
      minLiquidity: E18, maxImpactBps: 300, validUntil: (await now()) + 7n * BigInt(DAY), maxLossBps: 5_000, ...o,
    })).wait();
    return budgets.budgetCount();
  };
  return { ethers, budgets, weth, pepe, executor, feeWallet, attacker, users, checker, r, pair, reserves, now, sign, simulate, honestBuy, honestSale, pairSwap, givePepe, fund, open };
}


describe('Opus 5.5 audit, OP-1 to OP-3: a checker signature is one exact trade, once (copy of Ethereum, PEPE/WETH Uniswap v2)', function () {
  let S;
  before(async function () { S = await ethereumSetup(); });

  it('OP-1 (sale): the executor key alone can\'t reuse a published sale signature to sell the rest of a position at its floor in a dumped pool', async function () {
    const { budgets, weth, executor, attacker, users, r, reserves, pairSwap, givePepe, fund, open, honestBuy, honestSale } = S;
    const { q: q0 } = await reserves();
    const size = q0 / 400n;
    const positions = [];
    for (const user of users) {
      await fund(user, size);
      const id = await open(user, { perTradeMax: size, periodMax: size, totalMax: size, maxImpactBps: 500, maxMcap: 10n ** 36n });
      await honestBuy(id, size);
      // The followed wallet sells a tenth: the checks service signs exactly that sale, and the service sends it.
      const tenth = (await budgets.positions(user.address, PEPE)).amount / 10n;
      const sale = await honestSale(id, user.address, tenth);
      const left = await budgets.positions(user.address, PEPE);
      positions.push({ user, id, sale, amount: left.amount });
    }
    // The attacker holds the executor key and nothing else: dump PEPE into the pool, then try the published signatures.
    const { c } = await reserves();
    const dump = c / 4n;
    await givePepe(attacker.address, dump);
    const wethGot = await pairSwap(attacker, PEPE, dump);
    for (const p of positions) {
      const before = await weth.balanceOf(p.user.address);
      // The whole rest, at least 1: not what was signed.
      await failsWith(budgets.connect(executor).sell(p.user.address, PEPE, r, p.amount, 1n, p.sale.d, p.sale.sig, '0x'), /NotChecked/, budgets.interface);
      // The signed amount and least out again: the position has changed since (and the signature was used).
      await failsWith(budgets.connect(executor).sell(p.user.address, PEPE, r, p.sale.amount, p.sale.minOut, p.sale.d, p.sale.sig, '0x'), /NotChecked|CheckUsed/, budgets.interface);
      assert.equal((await budgets.positions(p.user.address, PEPE)).amount, p.amount, 'the position is untouched');
      assert.equal(await weth.balanceOf(p.user.address), before);
    }
    await pairSwap(attacker, (await S.weth.getAddress()), wethGot);
  });

  it('OP-1 (buy): a published buy signature can\'t buy again, nor another amount, nor at a lower least out', async function () {
    const { budgets, executor, attacker, users, r, reserves, pepe, pairSwap, weth, fund, open, honestBuy } = S;
    const { q: q0, c: c0 } = await reserves();
    const small = q0 / 20_000n;
    const trade = q0 / 400n;
    const mcap0 = (await pepe.totalSupply()) * q0 / c0;
    const opened = [];
    for (const user of users) {
      await (await budgets.connect(user).withdraw(PEPE)).wait();
      await fund(user, small + 2n * trade);
      const id = await open(user, { perTradeMax: trade, periodMax: small + 2n * trade, totalMax: small + 2n * trade, maxImpactBps: 300, maxMcap: 10n * mcap0 });
      opened.push({ user, id, b: await honestBuy(id, small) });
    }
    const start = await reserves();
    await (await weth.connect(attacker).deposit({ value: start.q })).wait();
    const coins = await pairSwap(attacker, weth.target, start.q); // PEPE's price x4
    for (const o of opened) {
      const used = (await budgets.budgets(o.id)).totalUsed;
      await failsWith(budgets.connect(executor).buy(o.id, PEPE, r, trade, 1n, o.b.d, o.b.sig, '0x'), /NotChecked/, budgets.interface);
      await failsWith(budgets.connect(executor).buy(o.id, PEPE, r, o.b.amount, 1n, o.b.d, o.b.sig, '0x'), /NotChecked/, budgets.interface);
      await failsWith(budgets.connect(executor).buy(o.id, PEPE, r, o.b.amount, o.b.minOut, o.b.d, o.b.sig, '0x'), /NotChecked|CheckUsed/, budgets.interface);
      assert.equal((await budgets.budgets(o.id)).totalUsed, used, 'nothing more spent');
    }
    await pairSwap(attacker, PEPE, coins);
  });

  it('OP-2: an honest buy front-run to 4x fails at the least out the checker signed (priced before the move)', async function () {
    const { budgets, weth, pepe, executor, attacker, users, r, reserves, now, sign, simulate, pairSwap, fund, open } = S;
    const user = users[0];
    await (await budgets.connect(user).withdraw(PEPE)).wait();
    const { q: q0, c: c0 } = await reserves();
    const trade = q0 / 400n;
    await fund(user, trade);
    const id = await open(user, { perTradeMax: trade, periodMax: trade, totalMax: trade, maxImpactBps: 300, maxMcap: 10n * (await pepe.totalSupply()) * q0 / c0 });
    const d = (await now()) + 120n;
    const minOut = (await simulate({ id, amount: trade, deadline: d })) * 99n / 100n;
    const sig = await sign(id, PEPE, r, false, trade, minOut, d);
    await (await weth.connect(attacker).deposit({ value: q0 })).wait();
    const coins = await pairSwap(attacker, weth.target, q0);
    await failsWith(budgets.connect(executor).buy(id, PEPE, r, trade, minOut, d, sig, '0x'), /BelowMinimum/, budgets.interface);
    await pairSwap(attacker, PEPE, coins);
    // Back at the price it was signed for, it goes through.
    await (await budgets.connect(executor).buy(id, PEPE, r, trade, minOut, d, sig, '0x')).wait();
  });

  it('OP-3: a signature made days ahead dies once the budget trades in between (it names the budget\'s spend so far)', async function () {
    const { ethers, budgets, executor, users, r, now, sign, fund, open, honestBuy } = S;
    const user = users[1];
    await (await budgets.connect(user).withdraw(PEPE)).wait();
    await fund(user, E18);
    const id = await open(user, { perTradeMax: E18 / 100n, periodMax: E18 / 10n, totalMax: E18 / 10n, maxImpactBps: 500, maxMcap: 10n ** 36n, validUntil: (await now()) + 20n * BigInt(DAY) });
    const later = (await now()) + 10n * BigInt(DAY);
    const sig = await sign(id, PEPE, r, false, E18 / 100n, 1n, later); // signed today, at a spend of 0
    await honestBuy(id, E18 / 100n);
    await ethers.provider.send('evm_increaseTime', [10 * DAY - 600]);
    await ethers.provider.send('evm_mine', []);
    await failsWith(budgets.connect(executor).buy(id, PEPE, r, E18 / 100n, 1n, later, sig, '0x'), /NotChecked/, budgets.interface);
  });
});

describe('Opus 5.5 audit, OP-4: native coin forced into the contract (copy of Base, VIRTUAL/ETH Uniswap v4, no hook)', function () {
  it('blocks no v4 buy and goes to no user: only each trade\'s own native coin is wrapped', async function () {
    const ethers = await fork('baseMainnetFork');
    const [, user, executor, feeWallet, griefer] = await ethers.getSigners();
    const checker = ethers.Wallet.createRandom();
    const budgets = await ethers.deployContract('RektBullDexBudgets', [P.constructorConfig('base', feeWallet.address)]);
    const weth = new ethers.Contract(P.PARAMS.base.wrapped, ERC20, user);
    await (await weth.deposit({ value: 2n * E18 })).wait();
    await (await weth.approve(budgets.target, ethers.MaxUint256)).wait();
    const VIRTUAL = '0x0b3e328455c4059eeb9e3f84b5543f74e24e7e1b';
    const r = { venue: P.venueId('base', 'Uniswap v4'), fee: 3000, tickSpacing: 60, native: true };
    const now = BigInt((await ethers.provider.getBlock('latest')).timestamp);
    await (await budgets.connect(user).openBudget({
      executor: executor.address, checker: checker.address, quote: weth.target, perTradeMax: E18 / 10n, periodMax: E18 / 2n,
      // The impact limit isn't what this tests, and this is a live pool: wide enough that a 0.1 WETH buy passes as it thins.
      periodSecs: DAY, maxBuys: 10, totalMax: E18, maxMcap: 10n ** 30n, minLiquidity: E18 / 100n, maxImpactBps: 2000,
      validUntil: now + 7n * BigInt(DAY), maxLossBps: 10_000,
    })).wait();
    const id = await budgets.budgetCount();
    const d = now + 120n;
    const signFor = async (amount) => checker.signingKey.sign(await budgets.checkDigest(id, VIRTUAL, r, false, amount, 1n, (await budgets.budgets(id)).totalUsed, d, NO_DATA)).serialized;
    const fed = E18 / 20n;
    const feeder = await ethers.getContractFactory('OpusForceFeed', griefer);
    await (await griefer.sendTransaction(await feeder.getDeployTransaction(budgets.target, { value: fed }))).wait();
    assert.equal(await ethers.provider.getBalance(budgets.target), fed, 'native coin in the contract, receive() never asked');
    // A 0.01 WETH buy goes through, and the user pays for what they bought, not less: the 0.05 isn't theirs.
    const before = await weth.balanceOf(user.address);
    const tx = await (await budgets.connect(executor).buy(id, VIRTUAL, r, E18 / 100n, 1n, d, await signFor(E18 / 100n), '0x')).wait();
    const ev = tx.logs.map((l) => { try { return budgets.interface.parseLog(l); } catch { return null; } }).find((e) => e?.name === 'BudgetBought');
    const spent = before - (await weth.balanceOf(user.address));
    assert.equal(ev.args.paid, spent, 'paid is the user\'s net spend');
    assert.ok(spent > 0n && spent <= E18 / 100n, `the user spent ${spent}, within the buy`);
    assert.equal(await ethers.provider.getBalance(budgets.target), fed, 'the forced coin is left alone');
    // A bigger buy doesn't hand it out either.
    const before2 = await weth.balanceOf(user.address);
    await (await budgets.connect(executor).buy(id, VIRTUAL, r, E18 / 10n, 1n, d, await signFor(E18 / 10n), '0x')).wait();
    assert.ok(before2 - (await weth.balanceOf(user.address)) > E18 / 10n - fed, 'no forced coin refunded as the user\'s');
    assert.equal(await ethers.provider.getBalance(budgets.target), fed);
  });
});

describe('Opus 5.5 audit, sound: a pool from Aerodrome Slipstream\'s second factory (copy of Base)', function () {
  it('buys and sells through it like the first factory (same callback and slot0), when the pool is still there', async function () {
    const ethers = await fork('baseMainnetFork');
    const [, user, executor, feeWallet] = await ethers.getSigners();
    const checker = ethers.Wallet.createRandom();
    const budgets = await ethers.deployContract('RektBullDexBudgets', [P.constructorConfig('base', feeWallet.address)]);
    const weth = new ethers.Contract(P.PARAMS.base.wrapped, ERC20, user);
    await (await weth.deposit({ value: E18 })).wait();
    await (await weth.approve(budgets.target, ethers.MaxUint256)).wait();
    const MEY = '0x8bfac1b375bf2894d6f12fb2eb48b1c1a7916789';
    const r = { venue: P.venueId('base', 'Aerodrome Slipstream (new)'), fee: 0, tickSpacing: 200, native: false };
    const pool = await budgets.poolOf(MEY, weth.target, r);
    if (pool === '0x0000000000000000000000000000000000000000') { console.log('    (skipped: no pool)'); return; }
    if ((await weth.balanceOf(pool)) < E18 / 10n) { console.log('    (skipped: pool too thin today)'); return; }
    const now = BigInt((await ethers.provider.getBlock('latest')).timestamp);
    await (await budgets.connect(user).openBudget({
      executor: executor.address, checker: checker.address, quote: weth.target, perTradeMax: E18 / 1000n, periodMax: E18 / 100n,
      periodSecs: DAY, maxBuys: 10, totalMax: E18 / 100n, maxMcap: 10n ** 36n, minLiquidity: 1n, maxImpactBps: 2000,
      validUntil: now + 7n * BigInt(DAY), maxLossBps: 10_000,
    })).wait();
    const id = await budgets.budgetCount();
    const d = now + 120n;
    await (await budgets.connect(executor).buy(id, MEY, r, E18 / 1000n, 1n, d,
      checker.signingKey.sign(await budgets.checkDigest(id, MEY, r, false, E18 / 1000n, 1n, 0n, d, NO_DATA)).serialized, '0x')).wait();
    const pos = await budgets.positions(user.address, MEY);
    assert.ok(pos.amount > 0n);
    await (await budgets.connect(executor).sell(user.address, MEY, r, pos.amount, 1n, d,
      checker.signingKey.sign(await budgets.checkDigest(id, MEY, r, true, pos.amount, 1n, pos.amount, d, NO_DATA)).serialized, '0x')).wait();
    assert.equal((await budgets.positions(user.address, MEY)).budgetId, 0n);
  });
});
