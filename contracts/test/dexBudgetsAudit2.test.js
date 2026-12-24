/**
 * Second Opus audit of RektBullDexBudgets (23 December 2026), the contract side, including the 0x route added on
 * 6 December 2026 (docs/AUDIT_BRIEF.md, "Second Opus audit: DEX Budgets"). Each `DB2-n` test is a finding's proof,
 * turned into a regression test of its fix: DB2-1 (a sale signature that came back to life), DB2-2 (a simulation's least
 * out as a stated rule), DB2-3 (solc 0.8.39) and DB2-4 (what a sale is checked for, as the docs now say). Each `holds:`
 * test is a guarantee the audit tried to break and couldn't, kept as evidence. Nothing is sent to a real chain.
 *
 *   npx hardhat test test/dexBudgetsAudit2.test.js
 *
 * The first part runs on a blank local chain with stand-ins (a Uniswap v2-style pair and factory, a wrapped native coin);
 * the second on a copy of Base (latest block) against 0x's real AllowanceHolder, with a hostile stand-in Settler named by
 * a stand-in registry (skipped when Base's RPC can't be reached, or with DEX_FORK=0).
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
const DAY = 86400;
const MAX = 2n ** 256n - 1n;
const MAX_MCAP = 2n ** 128n - 1n;
// A pool trade's swap calldata is empty: its checks sign the keccak256 of nothing.
const NO_DATA = '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470';
const FORK = process.env.DEX_FORK !== '0';
const ERC20 = [
  'function balanceOf(address) view returns (uint256)', 'function approve(address,uint256) returns (bool)',
  'function allowance(address,address) view returns (uint256)', 'function transfer(address,uint256) returns (bool)',
  'function transferFrom(address,address,uint256) returns (bool)', 'function deposit() payable',
];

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

/**
 * A blank local chain: a wrapped native coin, a stablecoin, one Uniswap v2-style venue (factory and pair stand-ins,
 * 0.3% fee) and RektBullDexBudgets deployed with it, as the service deploys it (1% fee, no 0x here).
 */
async function localSetup({ coinContract = 'MockERC20', coinArgs = ['Coin', 'COIN', 18], quoteReserve = 1000n * E18, coinReserve = 1_000_000n * E18 } = {}) {
  const { ethers } = await network.create('local');
  const [deployer, user, executor, feeWallet, attacker] = await ethers.getSigners();
  const checker = ethers.Wallet.createRandom();
  const weth = await ethers.deployContract('MockWrappedNative');
  const usdc = await ethers.deployContract('MockERC20', ['USD Coin', 'USDC', 6]);
  const factory = await ethers.deployContract('MockV2Factory');
  const coin = await ethers.deployContract(coinContract, coinArgs);
  const pair = await ethers.deployContract('MockV2Pair', [coin.target, weth.target, 30]);
  await (await factory.setPair(coin.target, weth.target, pair.target)).wait();
  await (await coin.mint(pair.target, coinReserve)).wait();
  await (await weth.connect(deployer).deposit({ value: quoteReserve })).wait();
  await (await weth.connect(deployer).transfer(pair.target, quoteReserve)).wait();
  await (await pair.sync()).wait();
  const budgets = await ethers.deployContract('RektBullDexBudgets', [{
    feeWallet: feeWallet.address, feeBps: 100, wrapped: weth.target, stableQuotes: [usdc.target],
    venues: [{ lookup: 1, swapKind: 1, feeBps: 30, factory: factory.target }],
    zeroExAllowanceHolder: ethers.ZeroAddress, zeroExRegistry: ethers.ZeroAddress,
  }]);
  const r = { venue: 1, fee: 0, tickSpacing: 0, native: false };
  await (await weth.connect(user).deposit({ value: 100n * E18 })).wait();
  await (await weth.connect(user).approve(budgets.target, ethers.MaxUint256)).wait();
  const now = async () => BigInt((await ethers.provider.getBlock('latest')).timestamp);
  const open = async (o = {}) => {
    await (await budgets.connect(user).openBudget({
      executor: executor.address, checker: checker.address, quote: weth.target, perTradeMax: 10n * E18, periodMax: 50n * E18,
      periodSecs: DAY, maxBuys: 32, totalMax: 50n * E18, maxMcap: MAX_MCAP, minLiquidity: E18, maxImpactBps: 2000,
      validUntil: (await now()) + 7n * BigInt(DAY), maxLossBps: 5_000, ...o,
    })).wait();
    return budgets.budgetCount();
  };
  // The checker signs one exact trade at `seq`: the budget's totalUsed (a buy) or the position's trades and amount (a sale).
  const sign = async ({ id, token = coin.target, route = r, sell = false, amount, minOut = 1n, seq, deadline }) => {
    const s = seq ?? (sell ? saleSeqOf(await budgets.positions(user.address, token)) : (await budgets.budgets(id)).totalUsed);
    return checker.signingKey.sign(await budgets.checkDigest(id, token, route, sell, amount, minOut, s, deadline, NO_DATA)).serialized;
  };
  const buy = async (id, amount, minOut = 1n) => {
    const d = (await now()) + 120n;
    await (await budgets.connect(executor).buy(id, coin.target, r, amount, minOut, d, await sign({ id, amount, minOut, deadline: d }), '0x')).wait();
  };
  const sell = async (id, amount, minOut = 1n) => {
    const d = (await now()) + 120n;
    return (await budgets.connect(executor).sell(user.address, coin.target, r, amount, minOut, d, await sign({ id, sell: true, amount, minOut, deadline: d }), '0x')).wait();
  };
  // Anyone trades in the pair directly (transfer in, swap out), as on a real Uniswap v2 pair.
  const pairSwap = async (from, tokenIn, amountIn) => {
    const [r0, r1] = await pair.getReserves();
    const inIs0 = (await pair.token0()).toLowerCase() === String(tokenIn).toLowerCase();
    const [rIn, rOut] = inIs0 ? [r0, r1] : [r1, r0];
    const out = (amountIn * 997n * rOut) / (rIn * 1000n + amountIn * 997n);
    await (await new ethers.Contract(tokenIn, ERC20, from).transfer(pair.target, amountIn)).wait();
    await (await pair.connect(from).swap(inIs0 ? 0n : out, inIs0 ? out : 0n, from.address, '0x')).wait();
    return out;
  };
  return { ethers, budgets, weth, usdc, coin, pair, factory, deployer, user, executor, feeWallet, attacker, checker, r, now, open, sign, buy, sell, pairSwap };
}

describe('Audit 2, on a local chain (stand-in Uniswap v2-style venue)', function () {
  it('DB2-1: a sale signature that was never used stays dead once the position has traded, even when it trades back to the amount it was signed at, or closes and reopens there', async function () {
    const { budgets, coin, user, executor, r, now, open, sign, buy, sell } = await localSetup();
    const id = await open();
    await buy(id, E18);
    const a0 = (await budgets.positions(user.address, coin.target)).amount;
    const seq0 = saleSeqOf(await budgets.positions(user.address, coin.target));
    assert.equal(seq0, (1n << 128n) | a0, 'one trade so far, and the position\'s amount');
    // The checks service signs a sale of half the position, at its seq now. It isn't mined (the trade service's
    // transaction was dropped, or failed at its least out): the signature is public, and good until its deadline.
    const d1 = (await now()) + 600n;
    const s1 = await sign({ id, sell: true, amount: a0 / 2n, minOut: 1n, deadline: d1 });
    // The position trades: a buy, then a sale of exactly what that buy added (the copied wallet bought a lot and sold it).
    await buy(id, E18);
    const a1 = (await budgets.positions(user.address, coin.target)).amount;
    assert.ok(a1 > a0, 'the buy added to the position');
    await failsWith(budgets.connect(executor).sell(user.address, coin.target, r, a0 / 2n, 1n, d1, s1, '0x'), /NotChecked/, budgets.interface);
    await sell(id, a1 - a0);
    assert.equal((await budgets.positions(user.address, coin.target)).amount, a0, 'back at the amount the old sale was signed at');
    assert.equal(saleSeqOf(await budgets.positions(user.address, coin.target)), (3n << 128n) | a0, 'but three trades on');
    // The old signature is refused: the position has traded since it was signed.
    await failsWith(budgets.connect(executor).sell(user.address, coin.target, r, a0 / 2n, 1n, d1, s1, '0x'), /NotChecked/, budgets.interface);
    // Sold in full and bought again to the same amount (a fresh position at the same budget): still refused, since the
    // count outlives the position.
    await sell(id, a0);
    assert.equal((await budgets.positions(user.address, coin.target)).budgetId, 0n, 'closed');
    assert.equal((await budgets.positions(user.address, coin.target)).trades, 4n, 'the count outlives the position');
    await failsWith(budgets.connect(executor).sell(user.address, coin.target, r, a0 / 2n, 1n, d1, s1, '0x'), /OverPosition|NotChecked/, budgets.interface);
    // A fresh signature at the seq now sells, once.
    await buy(id, E18 / 10n);
    const a2 = (await budgets.positions(user.address, coin.target)).amount;
    const d2 = (await now()) + 600n;
    const s2 = await sign({ id, sell: true, amount: a2 / 2n, minOut: 1n, deadline: d2 });
    await (await budgets.connect(executor).sell(user.address, coin.target, r, a2 / 2n, 1n, d2, s2, '0x')).wait();
    await failsWith(budgets.connect(executor).sell(user.address, coin.target, r, a2 / 2n, 1n, d2, s2, '0x'), /NotChecked|CheckUsed/, budgets.interface);
    await failsWith(budgets.connect(executor).sell(user.address, coin.target, r, a0 / 2n, 1n, d1, s1, '0x'), /NotChecked/, budgets.interface);
    // A buy's signature can't come back either: totalUsed only grows.
    assert.equal((await budgets.budgets(id)).totalUsed, 2n * E18 + E18 / 10n);
  });

  it('DB2-2: a simulation signature (least out at the most there is) never fills, by the contract\'s own rule: a coin that lies about what it delivered is refused at the least out, not by an overflow', async function () {
    // A coin the checks never looked at (the checks service signs simulations without the coin's checks or a price):
    // it reports the most there is as the hold's balance once it has been paid to the hold.
    const S = await localSetup({ coinContract: 'Audit2LyingCoin', coinArgs: [], coinReserve: 1_000_000_000n * E18 });
    const { budgets, coin, user, executor, r, now, open, sign } = S;
    const id = await open();
    const hold = await budgets.holdOf(user.address);
    await (await coin.setLie(hold, MAX)).wait();
    const d = (await now()) + 120n;
    const sim = await sign({ id, amount: E18, minOut: MAX, deadline: d });
    const err = await budgets.connect(executor).buy.staticCall(id, coin.target, r, E18, MAX, d, sim, '0x').catch(e => e);
    const parsed = budgets.interface.parseError(String(err.data || ''));
    assert.equal(parsed?.name, 'BelowMinimum', `refused at the least out (got ${String(err.data || err.message).slice(0, 80)})`);
    assert.deepEqual([parsed.args[0], parsed.args[1]], [MAX, MAX], 'though the coin claimed to deliver all of it');
    await failsWith(budgets.connect(executor).buy(id, coin.target, r, E18, MAX, d, sim, '0x'), /BelowMinimum/, budgets.interface);
    assert.equal((await budgets.budgets(id)).totalUsed, 0n);
  });

  it('DB2-2: a sale\'s simulation (least out at the most there is) never fills either, and still reports what the sale would bring', async function () {
    const { budgets, coin, user, executor, r, now, open, sign, buy } = await localSetup();
    const id = await open();
    await buy(id, E18);
    const amount = (await budgets.positions(user.address, coin.target)).amount;
    const d = (await now()) + 120n;
    const sim = await sign({ id, sell: true, amount, minOut: MAX, deadline: d });
    const err = await budgets.connect(executor).sell.staticCall(user.address, coin.target, r, amount, MAX, d, sim, '0x').catch(e => e);
    const parsed = budgets.interface.parseError(String(err.data || ''));
    assert.equal(parsed?.name, 'BelowMinimum');
    assert.ok(parsed.args[0] > 0n && parsed.args[0] < MAX, 'what it would bring, for the checks service\'s pricing');
    assert.equal((await budgets.positions(user.address, coin.target)).amount, amount, 'nothing sold');
  });

  it('DB2-3: built with solc 0.8.39 (past two via-IR optimizer bugs listed for 0.8.24), and within EIP-170\'s 24,576-byte limit', async function () {
    const { ethers, budgets } = await localSetup();
    const code = String(await ethers.provider.getCode(budgets.target));
    const size = (code.length - 2) / 2;
    console.log(`    deployed size ${size} bytes: ${24_576 - size} to spare`);
    assert.ok(size <= 24_576, 'it deploys');
    // The compiler's version, from the metadata solc appends to the code ("solc" then major, minor, patch).
    const at = code.lastIndexOf('64736f6c6343');
    assert.ok(at > 0, 'the code carries solc\'s metadata');
    const version = c => { const i = c.lastIndexOf('64736f6c6343'); return c.slice(i + 12, i + 18).match(/../g).map(h => parseInt(h, 16)).join('.'); };
    assert.equal(version(code), '0.8.39');
    // The hold it creates (its implementation, deployed by its constructor) is built with it too.
    const hold = String(await ethers.provider.getCode(await budgets.HOLD_IMPLEMENTATION()));
    assert.ok(hold.length > 2);
    assert.equal(version(hold), '0.8.39');
  });

  it('DB2-4 (as the docs now say): a sale isn\'t checked for price impact, only against its floor and the checker\'s signed least out: one the buy limit would refuse goes through', async function () {
    const { budgets, coin, pair, user, executor, r, now, open, sign, buy, sell } = await localSetup({ quoteReserve: 100n * E18, coinReserve: 100_000n * E18 });
    const id = await open({ maxImpactBps: 200, maxLossBps: 10_000 });
    // Eight small buys, each within the budget's 2% impact limit.
    for (let i = 0; i < 8; i++) await buy(id, E18);
    const p = await budgets.positions(user.address, coin.target);
    // One buy of the same size at once is refused for its impact...
    const d = (await now()) + 120n;
    await failsWith(budgets.connect(executor).buy(id, coin.target, r, 8n * E18, 1n, d, await sign({ id, amount: 8n * E18, minOut: 1n, deadline: d }), '0x'), /OverImpact/, budgets.interface);
    // ...but selling the whole position at once, about 8% of the pool's coins, isn't checked for it: the contract's only
    // bounds on a sale are the floor (zero here) and the least out the checker signed.
    const [r0, r1] = await pair.getReserves();
    const coinIs0 = (await pair.token0()).toLowerCase() === String(coin.target).toLowerCase();
    const [rCoin, rQuote] = coinIs0 ? [r0, r1] : [r1, r0];
    const atPoolPrice = p.amount * rQuote / rCoin; // the coins' worth at the pool's price just before the sale
    const rc = await sell(id, p.amount);
    const ev = rc.logs.map((l) => { try { return budgets.interface.parseLog(l); } catch { return null; } }).find((e) => e?.name === 'BudgetSold');
    const out = ev.args.delivered + ev.args.fee; // what the pool paid, before RektBull's fee (as a buy's impact is measured)
    assert.ok(out * 10_000n < atPoolPrice * (10_000n - 200n), `the sale's price is more than the budget's 2% under the pool's (${out} for coins worth ${atPoolPrice})`);
    assert.ok(out * 10_000n < atPoolPrice * 9_400n, 'over 6% under it, in fact');
  });

  it('holds: ending a position or withdrawing can\'t be undone by the executor; a buy afterwards puts only its own coins in a position', async function () {
    const { budgets, coin, user, executor, r, now, open, sign, buy } = await localSetup();
    const id = await open();
    await buy(id, E18);
    const held = await coin.balanceOf(await budgets.holdOf(user.address));
    await (await budgets.connect(user).endPosition(coin.target)).wait();
    // The executor (with the checker) buys again into the active budget: a fresh position of just the new coins.
    await buy(id, E18 / 100n);
    const p = await budgets.positions(user.address, coin.target);
    const hold = await budgets.holdOf(user.address);
    assert.equal((await coin.balanceOf(hold)) - held, p.amount, 'the position is only the coins this buy delivered');
    // A sale of more than that is refused, whatever the hold holds.
    const d = (await now()) + 120n;
    await failsWith(budgets.connect(executor).sell(user.address, coin.target, r, p.amount + 1n, 1n, d,
      await sign({ id, sell: true, amount: p.amount + 1n, minOut: 1n, deadline: d }), '0x'), /OverPosition/, budgets.interface);
  });

  it('holds: the floor binds the position as a whole: sold in many small pieces, each piece meets its floor and the cost shares add up to the whole cost', async function () {
    const { budgets, coin, weth, user, attacker, open, buy, sell, pairSwap } = await localSetup();
    const id = await open({ maxLossBps: 0 });
    await buy(id, E18);
    const p0 = await budgets.positions(user.address, coin.target);
    // The price about doubles (someone buys in the pair), so the position sells above its floor.
    await (await weth.connect(attacker).deposit({ value: 450n * E18 })).wait();
    await pairSwap(attacker, weth.target, 450n * E18);
    const w0 = await weth.balanceOf(user.address);
    const piece = p0.amount / 7n + 3n; // uneven pieces, so each one's cost share is rounded
    let left = p0.amount; let costs = 0n; let pieces = 0;
    while (left > 0n) {
      const a = left < piece ? left : piece;
      const rc = await sell(id, a);
      const ev = rc.logs.map((l) => { try { return budgets.interface.parseLog(l); } catch { return null; } }).find((e) => e?.name === 'BudgetSold');
      assert.ok(ev.args.delivered >= ev.args.floor, 'each piece at least its floor');
      costs += ev.args.cost; left -= a; pieces++;
    }
    assert.equal(pieces, 7);
    assert.equal(costs, p0.cost, 'the pieces\' cost shares add up to exactly the position\'s cost: none lost to rounding');
    assert.equal((await budgets.positions(user.address, coin.target)).budgetId, 0n, 'the position closed');
    assert.ok((await weth.balanceOf(user.address)) - w0 >= p0.cost, 'with maxLossBps 0, the user got back at least the cost');
  });
});

describe('Audit 2, on a copy of Base: a hostile Settler behind 0x\'s real AllowanceHolder', function () {
  let ethers, budgets, registry, settler, weth, aero, usdc, user, executor, feeWallet, checker, hold, id;
  const AERO = '0x940181a94a35a4569e4529a3cdfb74e38fd98631';
  const ZX = { venue: P.ZEROEX.venue, fee: 0, tickSpacing: 0, native: false };
  const AH = P.ZEROEX.allowanceHolder;
  let SETTLER, BUDGETS, HOLD, AHI;

  before(async function () {
    if (!FORK) return;
    try {
      ({ ethers } = await network.create('baseMainnetFork'));
      await ethers.provider.send('evm_mine', []);
    } catch (e) {
      console.log(`  (skipping: ${String(e.message).slice(0, 120)})`);
      ethers = null;
      return;
    }
    [, user, executor, feeWallet] = await ethers.getSigners();
    checker = ethers.Wallet.createRandom();
    SETTLER = (await ethers.getContractFactory('Audit2ProbeSettler')).interface;
    BUDGETS = (await ethers.getContractFactory('RektBullDexBudgets')).interface;
    HOLD = new ethers.Interface(['function send(address token, address to, uint256 amount)']);
    AHI = new ethers.Interface(['function transferFrom(address token, address owner, address recipient, uint256 amount) returns (bool)',
      'function exec(address operator, address token, uint256 amount, address target, bytes data) payable returns (bytes)']);
    registry = await ethers.deployContract('MockSettlerRegistry');
    settler = await ethers.deployContract('Audit2ProbeSettler', [AH], { value: E18 });
    await (await registry.set(settler.target, false)).wait();
    budgets = await ethers.deployContract('RektBullDexBudgets', [{ ...P.constructorConfig('base', feeWallet.address), zeroExRegistry: registry.target }]);
    weth = new ethers.Contract(P.PARAMS.base.wrapped, ERC20, user);
    usdc = new ethers.Contract(P.PARAMS.base.stableQuotes[0], ERC20, ethers.provider);
    aero = new ethers.Contract(AERO, ERC20, ethers.provider);
    await (await weth.deposit({ value: 5n * E18 })).wait();
    await (await weth.approve(budgets.target, ethers.MaxUint256)).wait();
    // As a 0x user would have: the user's own approval to AllowanceHolder, for their own trades through it.
    await (await weth.approve(AH, ethers.MaxUint256)).wait();
    // The stand-in Settler holds AERO and WETH to pay with (from Uniswap v3's AERO/WETH pool, impersonated).
    const factory = new ethers.Contract('0x33128a8fc17869897dce68ed026d694621f6fdfd', ['function getPool(address, address, uint24) view returns (address)'], ethers.provider);
    let pool = ethers.ZeroAddress;
    for (const f of [3000, 10000, 500]) { pool = await factory.getPool(AERO, weth.target, f); if (pool !== ethers.ZeroAddress) break; }
    const whale = await ethers.getImpersonatedSigner(pool);
    await ethers.provider.send('hardhat_setBalance', [whale.address, '0x56BC75E2D63100000']);
    await (await new ethers.Contract(AERO, ERC20, whale).transfer(settler.target, 1000n * E18)).wait();
    await (await new ethers.Contract(weth.target, ERC20, whale).transfer(settler.target, E18)).wait();
    // Tokens someone sent to the contract by mistake (OP-8): nothing may reach them.
    const usdcPool = await factory.getPool(weth.target, P.PARAMS.base.stableQuotes[0], 500); // Uniswap v3 WETH/USDC
    const usdcWhale = await ethers.getImpersonatedSigner(usdcPool);
    await ethers.provider.send('hardhat_setBalance', [usdcWhale.address, '0x56BC75E2D63100000']);
    const now = (await ethers.provider.getBlock('latest')).timestamp;
    await (await budgets.connect(user).openBudget({
      executor: executor.address, checker: checker.address, quote: weth.target, perTradeMax: E18 / 10n, periodMax: E18 / 2n,
      periodSecs: DAY, maxBuys: 10, totalMax: E18, maxMcap: 10n ** 30n, minLiquidity: E18, maxImpactBps: 300,
      validUntil: now + 7 * DAY, maxLossBps: 10_000,
    })).wait();
    id = await budgets.budgetCount();
    hold = await budgets.holdOf(user.address);
    // Some WETH stuck in the contract (sent by mistake).
    await (await weth.transfer(budgets.target, E18 / 1000n)).wait();
    if ((await usdc.balanceOf(usdcWhale.address)) > 10n ** 6n) await (await new ethers.Contract(usdc.target, ERC20, usdcWhale).transfer(budgets.target, 10n ** 6n)).wait();
  });

  const deadline = async (s = 300) => BigInt((await ethers.provider.getBlock('latest')).timestamp + s);
  const sign = async ({ sell, amount, minOut = 1n, data, d, seq = null }) => {
    const s = seq ?? (sell ? saleSeqOf(await budgets.positions(user.address, AERO)) : (await budgets.budgets(id)).totalUsed);
    return checker.signingKey.sign(await budgets.checkDigest(id, AERO, ZX, sell, amount, minOut, s, d, ethers.keccak256(data))).serialized;
  };
  const call = (tokenIn, pull, probes, tokenOut, to, give) => SETTLER.encodeFunctionData('run', [tokenIn, pull, probes, tokenOut, to, give]);
  const results = async () => { const [ok] = await settler.results(); return Array.from(ok); };

  it('holds: during a 0x buy the Settler gets exactly the trade\'s WETH and nothing else: no reentry, no hold, no other token, no user approval', async function () {
    if (!ethers) return;
    const amountIn = E18 / 100n;
    const toTrade = amountIn - amountIn / 100n;
    // A first, plain buy so the hold has AERO for a probe to go after.
    let data = call(weth.target, toTrade, [], AERO, hold, 10n * E18);
    let d = await deadline();
    await (await budgets.connect(executor).buy(id, AERO, ZX, amountIn, 1n, d, await sign({ sell: false, amount: amountIn, data, d }), data)).wait();
    assert.equal(await aero.balanceOf(hold), 10n * E18);
    const someSig = '0x' + '11'.repeat(65);
    const probes = [
      [budgets.target, 0n, BUDGETS.encodeFunctionData('withdraw', [AERO])],
      [budgets.target, 0n, BUDGETS.encodeFunctionData('cancelBudget', [id])],
      [budgets.target, 0n, BUDGETS.encodeFunctionData('endPosition', [AERO])],
      [budgets.target, 0n, BUDGETS.encodeFunctionData('buy', [id, AERO, ZX, 1n, 1n, d, someSig, '0x'])],
      [budgets.target, 0n, BUDGETS.encodeFunctionData('sell', [user.address, AERO, ZX, 1n, 1n, d, someSig, '0x'])],
      [budgets.target, 0n, BUDGETS.encodeFunctionData('uniswapV3SwapCallback', [1n, 0n, ethers.AbiCoder.defaultAbiCoder().encode(['address', 'uint256'], [weth.target, 1n])])],
      [budgets.target, 0n, BUDGETS.encodeFunctionData('unlockCallback', ['0x'])],
      [budgets.target, 1n, '0x'], // native coin into the contract
      [hold, 0n, HOLD.encodeFunctionData('send', [AERO, settler.target, 1n])],
      [hold, 0n, HOLD.encodeFunctionData('send', [AERO, user.address, 1n])],
      [AH, 0n, AHI.encodeFunctionData('transferFrom', [weth.target, budgets.target, settler.target, 1n])], // more than it was lent
      [AH, 0n, AHI.encodeFunctionData('transferFrom', [usdc.target, budgets.target, settler.target, 1n])], // another token of the contract's
      [AH, 0n, AHI.encodeFunctionData('transferFrom', [weth.target, user.address, settler.target, 1n])], // the user's own approval to AllowanceHolder
      [weth.target, 0n, new ethers.Interface(ERC20).encodeFunctionData('transferFrom', [budgets.target, settler.target, 1n])],
      [weth.target, 0n, new ethers.Interface(ERC20).encodeFunctionData('transferFrom', [user.address, settler.target, 1n])],
    ];
    data = call(weth.target, toTrade, probes, AERO, hold, 10n * E18);
    d = await deadline();
    const userBefore = await weth.balanceOf(user.address);
    const stuckWeth = (await weth.balanceOf(budgets.target));
    const stuckUsdc = await usdc.balanceOf(budgets.target);
    assert.ok(stuckWeth > 0n && stuckUsdc > 0n, 'WETH and USDC are stuck in the contract for the probes to go after');
    await (await budgets.connect(executor).buy(id, AERO, ZX, amountIn, 1n, d, await sign({ sell: false, amount: amountIn, data, d }), data)).wait();
    const ok = await results();
    assert.deepEqual(ok, probes.map(() => false), `a probe went through: ${ok.map((x, i) => x ? i : null).filter(x => x !== null)}`);
    assert.equal(userBefore - (await weth.balanceOf(user.address)), amountIn, 'the user paid the trade, no more');
    assert.equal(await weth.balanceOf(budgets.target), stuckWeth, 'the stuck WETH is where it was');
    assert.equal(await usdc.balanceOf(budgets.target), stuckUsdc, 'the stuck USDC is where it was');
    assert.equal(await weth.allowance(budgets.target, AH), 0n, 'no approval left to AllowanceHolder');
    assert.equal((await budgets.budgets(id)).owner, user.address, 'the budget is still the user\'s');
    assert.equal(await aero.balanceOf(hold), 20n * E18, 'the hold has both buys\' coins');
  });

  it('holds: during a 0x sale the Settler gets only the coins lent, and a published 0x sale signature is good once', async function () {
    if (!ethers) return;
    const pos = await budgets.positions(user.address, AERO);
    const amount = pos.amount / 2n;
    const probes = [
      [hold, 0n, HOLD.encodeFunctionData('send', [AERO, settler.target, 1n])],
      [AH, 0n, AHI.encodeFunctionData('transferFrom', [AERO, budgets.target, settler.target, 1n])], // more than lent
      [AH, 0n, AHI.encodeFunctionData('transferFrom', [weth.target, budgets.target, settler.target, 1n])], // the contract's WETH
      [budgets.target, 0n, BUDGETS.encodeFunctionData('withdraw', [AERO])],
    ];
    const data = call(AERO, amount, probes, weth.target, budgets.target, E18 / 200n);
    const d = await deadline();
    const sig = await sign({ sell: true, amount, data, d });
    const userBefore = await weth.balanceOf(user.address);
    await (await budgets.connect(executor).sell(user.address, AERO, ZX, amount, 1n, d, sig, data)).wait();
    assert.deepEqual(await results(), probes.map(() => false));
    assert.equal((await weth.balanceOf(user.address)) - userBefore, E18 / 200n - E18 / 200n / 100n, 'the owner got the proceeds, less the fee');
    assert.equal(await aero.allowance(budgets.target, AH), 0n);
    assert.equal(await aero.balanceOf(hold), pos.amount - amount);
    // The same signature and calldata again: used (and the position has changed since).
    await failsWith(budgets.connect(executor).sell(user.address, AERO, ZX, amount, 1n, d, sig, data), /NotChecked|CheckUsed/, budgets.interface);
  });
});
