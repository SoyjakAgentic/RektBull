/**
 * CK2-1 on a copy of Base (latest block; skipped when its RPC can't be reached, or with DEX_FORK=0), the reviewer's proof
 * turned into a regression test: someone opens a Uniswap v3 pool at the 0.03% tier (enabled on Base, unused for
 * AERO/WETH) with AERO about 22% over its market, and later re-ranges it to bid WETH about 18% under it. The checks
 * service's own code (src/checks/service.js, its checker key standing in for KMS) now refuses to sign a copy's buy or the
 * position's sale there: a pool trade's least out must be within CHECKS_POOL_PRICE_GAP_BPS (3%) of its own 0x price for
 * the same trade. 0x's price is stood in by the coin's market, Aerodrome's AERO/WETH pool, as the contract itself prices
 * a trade there. In the market's own pool, at half that gap under its price (what the trade service asks), the same buy
 * and sale are signed and carried out.
 */
import assert from 'node:assert/strict';
import { describe, it, before } from 'node:test';
import { createRequire } from 'node:module';
import { network } from 'hardhat';

const require = createRequire(import.meta.url);
const tx = require('../../src/trade/dexBudgetTx.js');
const P = require('../../src/trade/dexBudgetParams.js');

const E18 = 10n ** 18n;
const DAY = 86400;
const AERO = '0x940181a94a35a4569e4529a3cdfb74e38fd98631';
const WETH = P.PARAMS.base.wrapped.toLowerCase();
const AERO_POOL = '0x7f670f78b17dec44d5ef68a48740b6f8849cc2e6'; // Aerodrome's classic AERO/WETH pool, the coin's market
const VE_AERO = '0xebf418fe2512e7e6bd9b87a8f0f294acdc67e6b4'; // holds AERO: the attacker's coins come from here (the market isn't moved)
const NPM = '0x03a520b32c04bf3beef7beb72e919cf822ed34f1'; // Uniswap v3's NonfungiblePositionManager on Base
const UNI3_FACTORY = P.PARAMS.base.venues[P.venueId('base', 'Uniswap v3') - 1].factory;
const FEE = 300; // Uniswap v3's 0.03% tier on Base (tick spacing 6)
const ETH_USD = 3000;

const isqrt = n => { if (n < 2n) return n; let x = n, y = (x + 1n) / 2n; while (y < x) { x = y; y = (x + n / x) / 2n; } return x; };
const pct = (a, b) => Number(a * 10_000n / b) / 100;

describe('CK2-1 on a copy of Base: the checks service refuses a buy and a sale in a pool someone just opened, about a fifth from the price each way, and signs them in the market at its price', function () {
  let ethers, user, executor, feeWallet, attacker, contract, id, service, checkEvm, provider, blockTs;
  let npm, weth, aero, trapPool, rWeth, rAero, startWeth, startAero, buyTrap, deadline;
  const AERO_ROUTE = { venue: P.venueId('base', 'Aerodrome'), fee: 0, tickSpacing: 0, native: false };
  const TRAP_ROUTE = { venue: P.venueId('base', 'Uniswap v3'), fee: FEE, tickSpacing: 0, native: false };
  const read = async (fn, args) => {
    const r = tx.BUDGETS.decodeFunctionResult(fn, await ethers.provider.call({ to: contract, data: tx.BUDGETS.encodeFunctionData(fn, args) }));
    return r.length === 1 ? r[0] : r;
  };
  const revertOf = async data => {
    try { await ethers.provider.call({ from: executor.address, to: contract, data }); return null; } catch (e) { return tx.budgetError(tx.revertData(e)); }
  };
  const tickOf = async () => Number((await new ethers.Contract(trapPool, ['function slot0() view returns (uint160, int24, uint16, uint16, uint16, uint8, bool)'], ethers.provider).slot0())[1]);
  const pull = async pos => {
    await (await npm.decreaseLiquidity({ tokenId: pos.tokenId, liquidity: pos.liquidity, amount0Min: 0n, amount1Min: 0n, deadline })).wait();
    await (await npm.collect({ tokenId: pos.tokenId, recipient: attacker.address, amount0Max: 2n ** 128n - 1n, amount1Max: 2n ** 128n - 1n })).wait();
  };
  const mint = async (lower, upper, a0, a1) => {
    const args = { token0: WETH, token1: AERO, fee: FEE, tickLower: lower, tickUpper: upper, amount0Desired: a0, amount1Desired: a1, amount0Min: 0n, amount1Min: 0n, recipient: attacker.address, deadline };
    const out = await npm.mint.staticCall(args);
    await (await npm.mint(args)).wait();
    return out;
  };

  before(async function () {
    if (process.env.DEX_FORK === '0') return;
    try {
      ({ ethers } = await network.create('baseMainnetFork'));
      await ethers.provider.send('evm_mine', []);
    } catch (e) { console.log(`  (skipping: ${String(e.message).slice(0, 120)})`); ethers = null; return; }
    [, user, executor, feeWallet, attacker] = await ethers.getSigners();

    // The checks service, in this process: its checker key is a throwaway wallet standing in for KMS (KmsSigner's two
    // calls), since a dev key may sign only on test networks and this copy is chain 8453.
    const checkerKey = ethers.Wallet.createRandom();
    const kms = require('../../src/trade/kmsSigner.js');
    kms.KmsSigner = class { async getAddress() { return checkerKey.address; } async signDigest(d) { return checkerKey.signingKey.sign(d).serialized; } };
    for (const m of ['../../src/checks/keys.js', '../../src/checks/service.js']) delete require.cache[require.resolve(m)];
    service = require('../../src/checks/service.js');
    const env = require('../../src/config/env.js');

    contract = String((await ethers.deployContract('RektBullDexBudgets', [P.constructorConfig('base', feeWallet.address)])).target).toLowerCase();
    Object.assign(env, { dexBudgets: { base: contract }, kmsCheckerKeyVersion: 'stand-in', devCheckerKey: '', dexBudgetsChecker: checkerKey.address.toLowerCase(),
      databaseUrl: '', nodeEnv: 'test', memeBudgetsExecutor: '', memeOrdersExecutor: '', sessionKeyAddress: '', checksTtlSeconds: 120, checksMaxPriceGapBps: 2000, checksPoolGapBps: 300 });
    // Its own price for the coin, as it reads it: DexScreener's (stood in by the coin's deepest pool, Aerodrome's, at
    // this block) against WETH's from RektBull's prices.
    const amm = new ethers.Contract(AERO_POOL, ['function getReserves() view returns (uint256, uint256, uint256)', 'function token0() view returns (address)'], ethers.provider);
    [rWeth, rAero] = await amm.getReserves();
    assert.equal(String(await amm.token0()).toLowerCase(), WETH);
    const aeroUsd = Number(rWeth) / Number(rAero) * ETH_USD;
    require('../../src/providers/dexscreener.js').pairs = async (_c, tokens) => Object.fromEntries(tokens.map(t => [t, { price_usd: aeroUsd, liquidity_usd: 1e7 }]));
    require('../../src/providers/prices.js').usdPrice = async () => ETH_USD;
    provider = { call: t => ethers.provider.call({ to: t.to, data: t.data }) }; // the checks service's own reads of this copy
    // 0x's price for the same trade (the checks service's reference in a pool), stood in by the coin's market: what the
    // contract itself would deliver in Aerodrome's pool, by its own simulation.
    const marketOut = async ({ side, amount }) => {
      const req = { chain: 'base', budgetId: id.toString(), token: AERO, route: AERO_ROUTE, side, amount: String(amount), simulate: true, ...(side === 'sell' ? { owner: user.address } : {}) };
      const s = await service.checkEvm(req, { provider, now: () => blockTs });
      const data = side === 'buy' ? tx.buyData(id, AERO, AERO_ROUTE, BigInt(amount), tx.MAX_UINT, BigInt(s.deadline), s.signature, '0x')
        : tx.sellData(user.address, AERO, AERO_ROUTE, BigInt(amount), tx.MAX_UINT, BigInt(s.deadline), s.signature, '0x');
      const e = await revertOf(data);
      assert.equal(e?.name, 'BelowMinimum');
      return BigInt(e.args[0]);
    };
    checkEvm = async req => {
      blockTs = (await ethers.provider.getBlock('latest')).timestamp;
      return service.checkEvm(req, { provider, now: () => blockTs, priceZeroEx: marketOut, coinCheck: async () => ({ passed: true, checks: [{ check: 'token_risk', ok: true, detail: 'stand-in', source: 'test' }] }) });
    };
    const now = (await ethers.provider.getBlock('latest')).timestamp;
    deadline = now + 3 * 3600;

    // The user's budget: 1 WETH, at most 5% price impact, a pool depth of 1 WETH, a floor at half the cost.
    const p = { executor: executor.address, checker: checkerKey.address, quote: WETH, perTradeMax: E18, periodMax: E18, periodSecs: DAY, maxBuys: 5, totalMax: E18,
      maxMcap: 10n ** 30n, minLiquidity: E18, maxImpactBps: 500, validUntil: now + 7 * DAY, maxLossBps: 5000 };
    for (const c of [tx.wrapCall(WETH, E18, 'WETH'), tx.approveCall(WETH, contract, E18, 'WETH'), tx.openCall(contract, p)]) {
      const receipt = await (await user.sendTransaction({ to: c.to, data: c.data, value: BigInt(c.value) })).wait();
      const ev = tx.events(receipt.logs, contract).find(e => e.name === 'BudgetOpened');
      if (ev) id = ev.args.id;
    }

    // Whoever sets the pool up: WETH, and AERO from a holder (so Aerodrome's market isn't moved).
    npm = new ethers.Contract(NPM, [
      'function createAndInitializePoolIfNecessary(address token0, address token1, uint24 fee, uint160 sqrtPriceX96) payable returns (address)',
      'function mint((address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper, uint256 amount0Desired, uint256 amount1Desired, uint256 amount0Min, uint256 amount1Min, address recipient, uint256 deadline)) payable returns (uint256 tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)',
      'function decreaseLiquidity((uint256 tokenId, uint128 liquidity, uint256 amount0Min, uint256 amount1Min, uint256 deadline)) payable returns (uint256, uint256)',
      'function collect((uint256 tokenId, address recipient, uint128 amount0Max, uint128 amount1Max)) payable returns (uint256, uint256)',
    ], attacker);
    const ERC20 = ['function deposit() payable', 'function approve(address,uint256) returns (bool)', 'function balanceOf(address) view returns (uint256)', 'function transfer(address,uint256) returns (bool)'];
    weth = new ethers.Contract(WETH, ERC20, attacker);
    aero = new ethers.Contract(AERO, ERC20, attacker);
    await ethers.provider.send('hardhat_impersonateAccount', [VE_AERO]);
    await ethers.provider.send('hardhat_setBalance', [VE_AERO, '0x' + (10n ** 18n).toString(16)]);
    const holder = await ethers.getSigner(VE_AERO);
    await (await aero.connect(holder).transfer(attacker.address, 12_000n * E18)).wait();
    await (await weth.deposit({ value: 3n * E18 })).wait();
    await (await weth.approve(NPM, 2n ** 255n)).wait();
    await (await aero.approve(NPM, 2n ** 255n)).wait();
    [startWeth, startAero] = [await weth.balanceOf(attacker.address), await aero.balanceOf(attacker.address)];
  });

  it('the buy: refused in a pool opened with AERO about 22% over its market (the contract\'s own depth and price-impact checks would pass it); signed and bought in the market at its price', async function () {
    if (!ethers) return;
    // What 1 WETH buys in the coin's market (Aerodrome), by the contract's own simulation.
    const s0 = await checkEvm({ chain: 'base', budgetId: id.toString(), token: AERO, route: AERO_ROUTE, side: 'buy', amount: E18.toString(), simulate: true });
    const e0 = await revertOf(tx.buyData(id, AERO, AERO_ROUTE, E18, tx.MAX_UINT, BigInt(s0.deadline), s0.signature, '0x'));
    assert.equal(e0?.name, 'BelowMinimum');
    const market = BigInt(e0.args[0]);

    // The pool: AERO/WETH at the 0.03% tier, none before; opened with AERO at 1.22 times its market, both tokens around it.
    const uni3 = new ethers.Contract(UNI3_FACTORY, ['function getPool(address,address,uint24) view returns (address)'], ethers.provider);
    assert.equal(await uni3.getPool(AERO, WETH, FEE), ethers.ZeroAddress, 'no such pool before');
    await (await npm.createAndInitializePoolIfNecessary(WETH, AERO, FEE, isqrt(rAero * 100n * (1n << 192n) / (rWeth * 122n)))).wait();
    trapPool = String(await uni3.getPool(AERO, WETH, FEE)).toLowerCase();
    const t0 = Math.floor(await tickOf() / 6) * 6;
    buyTrap = await mint(t0 - 60, t0 + 66, 15n * E18 / 10n, 12_000n * E18);
    assert.equal(String(await read('poolOf', [AERO, WETH, tx.tuple(TRAP_ROUTE)])).toLowerCase(), trapPool, 'the contract\'s own lookup finds it: a pool of a listed venue');

    // The (compromised) trade service prices the copy there with a simulation's signature, then asks for the real one a
    // hair under it: refused now, since that's about a fifth under the market's price for the same buy.
    const s1 = await checkEvm({ chain: 'base', budgetId: id.toString(), token: AERO, route: TRAP_ROUTE, side: 'buy', amount: E18.toString(), simulate: true });
    const e1 = await revertOf(tx.buyData(id, AERO, TRAP_ROUTE, E18, tx.MAX_UINT, BigInt(s1.deadline), s1.signature, '0x'));
    assert.equal(e1?.name, 'BelowMinimum', 'past the contract\'s depth, price-impact and ceiling checks, which come first');
    const trapOut = BigInt(e1.args[0]);
    assert.ok(trapOut * 100n < market * 85n, `the pool gives under 85% of the market (${pct(trapOut, market)}%)`);
    await assert.rejects(checkEvm({ chain: 'base', budgetId: id.toString(), token: AERO, route: TRAP_ROUTE, side: 'buy', amount: E18.toString(), minOut: (trapOut * 9990n / 10_000n).toString() }),
      /more than 3% under 0x's price for the same trade, across the chain's pools/);

    // In the coin's market, at half the gap under the market's price (what the trade service asks): signed and bought.
    const minOut = market * 9850n / 10_000n;
    const signed = await checkEvm({ chain: 'base', budgetId: id.toString(), token: AERO, route: AERO_ROUTE, side: 'buy', amount: E18.toString(), minOut: minOut.toString() });
    const r = await (await executor.sendTransaction({ to: contract, data: tx.buyData(id, AERO, AERO_ROUTE, E18, minOut, BigInt(signed.deadline), signed.signature, '0x') })).wait();
    const bought = tx.events(r.logs, contract).find(e => e.name === 'BudgetBought');
    assert.equal(String(bought.args.pool).toLowerCase(), AERO_POOL, 'bought in the market');
    const got = BigInt(bought.args.delivered);
    console.log(`    buy: the trap pool refused at ${pct(trapOut, market)}% of the market; in the market, ${ethers.formatEther(got)} AERO, ${pct(got, market)}% of the ${ethers.formatEther(market)} it simulated`);
    assert.ok(got * 100n >= market * 97n, 'at least 97% of what its market gives');
  });

  it('the sale: refused into the same pool, now bidding WETH about 18% under the market; signed and sold in the market at its price', async function () {
    if (!ethers || !buyTrap) return;
    const pos = await read('positions', [user.address, AERO]);
    // What selling it in its market (Aerodrome) would bring, by the contract's own simulation.
    const s0 = await checkEvm({ chain: 'base', budgetId: id.toString(), token: AERO, route: AERO_ROUTE, side: 'sell', owner: user.address, amount: pos.amount.toString(), simulate: true });
    const e0 = await revertOf(tx.sellData(user.address, AERO, AERO_ROUTE, pos.amount, tx.MAX_UINT, BigInt(s0.deadline), s0.signature, '0x'));
    assert.equal(e0?.name, 'BelowMinimum');
    const market = BigInt(e0.args[0]);

    // The buy's liquidity out (the user's WETH with it); WETH put in just above AERO at 0.82 of its market, WETH only.
    await pull(buyTrap);
    const target = Math.floor(Math.log(Number(rAero) * 100 / (Number(rWeth) * 82)) / Math.log(1.0001));
    const lower = (Math.floor(target / 6) + 1) * 6;
    assert.ok(lower > await tickOf(), 'above the pool\'s price: nothing in between, which a sale crosses for nothing');
    const saleTrap = await mint(lower, lower + 60, 15n * E18 / 10n, 0n);

    const s1 = await checkEvm({ chain: 'base', budgetId: id.toString(), token: AERO, route: TRAP_ROUTE, side: 'sell', owner: user.address, amount: pos.amount.toString(), simulate: true });
    const e1 = await revertOf(tx.sellData(user.address, AERO, TRAP_ROUTE, pos.amount, tx.MAX_UINT, BigInt(s1.deadline), s1.signature, '0x'));
    assert.equal(e1?.name, 'BelowMinimum', 'the contract would sell there');
    const trapOut = BigInt(e1.args[0]);
    assert.ok(trapOut * 100n < market * 85n, `the pool pays under 85% of the market (${pct(trapOut, market)}%)`);
    await assert.rejects(checkEvm({ chain: 'base', budgetId: id.toString(), token: AERO, route: TRAP_ROUTE, side: 'sell', owner: user.address, amount: pos.amount.toString(), minOut: (trapOut * 9990n / 10_000n).toString() }),
      /more than 3% under 0x's price for the same trade, across the chain's pools/);

    // In the market, at half the gap under its price: signed and sold, the whole position.
    const minOut = market * 9850n / 10_000n;
    const signed = await checkEvm({ chain: 'base', budgetId: id.toString(), token: AERO, route: AERO_ROUTE, side: 'sell', owner: user.address, amount: pos.amount.toString(), minOut: minOut.toString() });
    const before = await weth.balanceOf(user.address);
    const r = await (await executor.sendTransaction({ to: contract, data: tx.sellData(user.address, AERO, AERO_ROUTE, pos.amount, minOut, BigInt(signed.deadline), signed.signature, '0x') })).wait();
    const sold = tx.events(r.logs, contract).find(e => e.name === 'BudgetSold');
    assert.equal(String(sold.args.pool).toLowerCase(), AERO_POOL, 'sold in the market');
    const got = (await weth.balanceOf(user.address)) - before;
    assert.equal((await read('positions', [user.address, AERO])).budgetId, 0n, 'the whole position');
    console.log(`    sale: the trap pool refused at ${pct(trapOut, market)}% of the market; in the market, ${ethers.formatEther(got)} WETH, ${pct(got, market)}% of the ${ethers.formatEther(market)} it simulated`);
    assert.ok(got * 100n >= market * 97n, 'at least 97% of what its market pays');
    // The round trip: the user's 1 WETH comes back less only the two 1% fees and the market's own fees and price impact.
    assert.ok(got > 9n * E18 / 10n, `the user's 1 WETH came back as ${ethers.formatEther(got)} WETH`);
    await pull(saleTrap);
  });
});
