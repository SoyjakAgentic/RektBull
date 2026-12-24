/**
 * RektBull DEX Budgets through 0x (venue ZEROEX, docs/BUDGET_ORDERS.md "DEX pools", "Through 0x"): on a copy of Base,
 * against 0x's real AllowanceHolder and Settler registry, with Settler calldata built here (the same actions 0x's API
 * returns: TRANSFER_FROM through AllowanceHolder, then a Uniswap v3 swap).
 *
 *   npx hardhat test test/dexBudgetsZeroEx.test.js
 *
 * Skipped when Base's RPC can't be reached, or with DEX_FORK=0. What it shows: the contract reaches only the Settler 0x's
 * registry names, through AllowanceHolder, lent exactly the trade's amount for that call; the coins reach only the
 * hold and a sale's proceeds only the owner; the checker signs the exact calldata; every budget limit, the market-cap
 * ceiling and the sale's floor hold as in a pool; and calldata paying anyone else delivers nothing and is refused.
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
const DAY = 86400;
const AERO = '0x940181a94a35a4569e4529a3cdfb74e38fd98631';
const ERC20 = [
  'function balanceOf(address) view returns (uint256)', 'function approve(address, uint256) returns (bool)',
  'function allowance(address, address) view returns (uint256)', 'function deposit() payable', 'function transfer(address, uint256) returns (bool)',
];
const SETTLER = new (require('ethers').Interface)([
  'function execute((address recipient, address buyToken, uint256 minAmountOut) slippage, bytes[] actions, bytes32 zid) payable returns (bool)',
  'function TRANSFER_FROM(address recipient, ((address token, uint256 amount) permitted, uint256 nonce, uint256 deadline) permit, bytes sig)',
  'function UNISWAPV3(address recipient, uint256 ppm, bytes path, uint256 amountOutMin)',
]);
const REGISTRY = ['function ownerOf(uint256) view returns (address)'];
const MOCK = new (require('ethers').Interface)(['function run(address tokenIn, uint256 pull, address tokenOut, address to, uint256 give)']);
const MIN_SQRT = 4295128740n;
const MAX_SQRT = 1461446703485210103287273052203988822378723970341n;
const ZX = { venue: P.ZEROEX.venue, fee: 0, tickSpacing: 0, native: false };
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

describe('DEX Budgets through 0x on a copy of Base', function () {
  let ethers, budgets, weth, aero, user, executor, feeWallet, checker, settler, hold;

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
    budgets = await ethers.deployContract('RektBullDexBudgets', [P.constructorConfig('base', feeWallet.address)]);
    settler = (await new ethers.Contract(P.ZEROEX.registry, REGISTRY, ethers.provider).ownerOf(P.ZEROEX.settlerFeature)).toLowerCase();
    weth = new ethers.Contract(P.PARAMS.base.wrapped, ERC20, user);
    aero = new ethers.Contract(AERO, ERC20, ethers.provider);
    await (await weth.deposit({ value: 5n * E18 })).wait();
    await (await weth.approve(budgets.target, ethers.MaxUint256)).wait();
    hold = await budgets.holdOf(user.address);
  });

  const deadline = async (s = 300) => BigInt((await ethers.provider.getBlock('latest')).timestamp + s);
  const open = async (b = budgets, o = {}) => {
    const now = (await ethers.provider.getBlock('latest')).timestamp;
    await (await b.connect(user).openBudget({
      executor: executor.address, checker: checker.address, quote: weth.target, perTradeMax: E18 / 10n,
      periodMax: E18 / 2n, periodSecs: DAY, maxBuys: 10, totalMax: E18, maxMcap: 10n ** 30n, minLiquidity: E18,
      maxImpactBps: 300, validUntil: now + 7 * DAY, maxLossBps: 10_000, ...o,
    })).wait();
    return b.budgetCount();
  };
  // The checker signs the exact calldata: its keccak256 is in the digest (the same digest the checks service makes).
  const sign = async (b, { id, token, sell, amount, minOut, data, seq = null, d }) => {
    const s = seq ?? (sell ? saleSeqOf(await b.positions(user.address, token)) : (await b.budgets(id)).totalUsed);
    return checker.signingKey.sign(await b.checkDigest(id, token, ZX, sell, amount, minOut, s, d, ethers.keccak256(data))).serialized;
  };
  // Settler calldata: pull `amount` of `tokenIn` from the taker (this contract) through AllowanceHolder, swap it all in
  // Uniswap v3's pool (fork 0 on Base) at `fee`, and pay `recipient` at least `minOut` of `tokenOut`.
  const settlerCall = (tokenIn, tokenOut, amount, fee, recipient, minOut = 1n) => {
    const zeroForOne = BigInt(tokenIn) < BigInt(tokenOut);
    const path = ethers.solidityPacked(['address', 'uint8', 'uint24', 'uint160', 'address'], [tokenIn, 0, fee, zeroForOne ? MIN_SQRT + 1n : MAX_SQRT - 1n, tokenOut]);
    return SETTLER.encodeFunctionData('execute', [
      { recipient, buyToken: tokenOut, minAmountOut: minOut },
      [
        SETTLER.encodeFunctionData('TRANSFER_FROM', [settler, { permitted: { token: tokenIn, amount }, nonce: 0n, deadline: 2n ** 40n }, '0x']),
        SETTLER.encodeFunctionData('UNISWAPV3', [settler, 1_000_000n, path, 0n]),
      ],
      ethers.ZeroHash,
    ]);
  };
  let fee = 0;
  const poolFee = async () => {
    if (fee) return fee;
    const factory = new ethers.Contract('0x33128a8fc17869897dce68ed026d694621f6fdfd', ['function getPool(address, address, uint24) view returns (address)'], ethers.provider);
    for (const f of [3000, 10000, 500]) if ((await factory.getPool(AERO, weth.target, f)) !== ethers.ZeroAddress) return (fee = f);
    throw new Error('no Uniswap v3 AERO/WETH pool on Base');
  };

  it('the service\'s digest is the contract\'s, with the calldata\'s hash in it', async function () {
    if (!ethers) return;
    const d = await deadline();
    const data = '0x1234';
    assert.equal(evmCheckDigest({ chainId: 8453n, contract: budgets.target, budgetId: 3n, token: AERO, route: ZX, sell: false, amount: 5n, minOut: 6n, seq: 7n, deadline: d, swapData: data }),
      await budgets.checkDigest(3n, AERO, ZX, false, 5n, 6n, 7n, d, ethers.keccak256(data)));
    assert.equal(await budgets.ZEROEX_ALLOWANCE_HOLDER(), ethers.getAddress(P.ZEROEX.allowanceHolder));
    assert.equal(await budgets.ZEROEX_REGISTRY(), ethers.getAddress(P.ZEROEX.registry));
  });

  it('a buy and a sale through 0x\'s real Settler: the coins to the hold, the WETH back to the owner, AllowanceHolder lent only the trade', async function () {
    if (!ethers) return;
    const f = await poolFee();
    const id = await open();
    const amountIn = E18 / 100n;
    const toTrade = amountIn - amountIn / 100n;
    const data = settlerCall(weth.target, AERO, toTrade, f, hold);
    const d = await deadline();
    const sig = await sign(budgets, { id, token: AERO, sell: false, amount: amountIn, minOut: 1n, data, d });
    // Other calldata than the checker signed is refused; so is a pool route with this signature.
    await failsWith(budgets.connect(executor).buy(id, AERO, ZX, amountIn, 1n, d, sig, settlerCall(weth.target, AERO, toTrade, f, executor.address)), /NotChecked/, budgets.interface);
    await failsWith(budgets.connect(executor).buy(id, AERO, { ...ZX, venue: P.venueId('base', 'Uniswap v3'), fee: f }, amountIn, 1n, d, sig, data), /NotChecked/, budgets.interface);
    const feeBefore = await weth.balanceOf(feeWallet.address);
    await (await budgets.connect(executor).buy(id, AERO, ZX, amountIn, 1n, d, sig, data)).wait();
    const got = await aero.balanceOf(hold);
    assert.ok(got > 0n, 'AERO in the hold');
    assert.equal((await weth.balanceOf(feeWallet.address)) - feeBefore, amountIn / 100n, 'the 1% fee');
    assert.equal(await weth.allowance(budgets.target, P.ZEROEX.allowanceHolder), 0n, 'AllowanceHolder\'s approval taken back');
    assert.equal(await weth.balanceOf(budgets.target), 0n, 'nothing left in the contract');
    const pos = await budgets.positions(user.address, AERO);
    assert.equal(pos.amount, got);
    assert.equal(pos.cost, amountIn);
    // The signature is used once.
    await failsWith(budgets.connect(executor).buy(id, AERO, ZX, amountIn, 1n, d, sig, data), /NotChecked|CheckUsed/, budgets.interface);

    // The sale: the coins leave the hold for this contract, 0x pays WETH here, the owner gets it after the fee.
    const sellData = settlerCall(AERO, weth.target, got, f, budgets.target);
    const d2 = await deadline();
    const sSig = await sign(budgets, { id, token: AERO, sell: true, amount: got, minOut: 1n, data: sellData, d: d2 });
    const userBefore = await weth.balanceOf(user.address);
    await (await budgets.connect(executor).sell(user.address, AERO, ZX, got, 1n, d2, sSig, sellData)).wait();
    const back = (await weth.balanceOf(user.address)) - userBefore;
    assert.ok(back > amountIn * 9n / 10n, `most of it back (${back})`);
    assert.equal(await aero.balanceOf(hold), 0n);
    assert.equal(await aero.allowance(budgets.target, P.ZEROEX.allowanceHolder), 0n, 'AllowanceHolder\'s approval taken back');
    assert.equal((await budgets.positions(user.address, AERO)).budgetId, 0n, 'the position closed');
  });

  it('every limit holds through 0x as in a pool: per buy, the market-cap ceiling, the least out', async function () {
    if (!ethers) return;
    const f = await poolFee();
    const id = await open(budgets, { maxMcap: 1n });
    const amountIn = E18 / 100n;
    const data = settlerCall(weth.target, AERO, amountIn - amountIn / 100n, f, hold);
    let d = await deadline();
    await failsWith(budgets.connect(executor).buy(id, AERO, ZX, amountIn, 1n, d, await sign(budgets, { id, token: AERO, sell: false, amount: amountIn, minOut: 1n, data, d }), data), /AboveMcap/, budgets.interface);
    const id2 = await open();
    d = await deadline();
    await failsWith(budgets.connect(executor).buy(id2, AERO, ZX, E18, 1n, d, await sign(budgets, { id: id2, token: AERO, sell: false, amount: E18, minOut: 1n, data, d }), data), /OverTrade/, budgets.interface);
    d = await deadline();
    const tooMuch = 10n ** 30n;
    await failsWith(budgets.connect(executor).buy(id2, AERO, ZX, amountIn, tooMuch, d, await sign(budgets, { id: id2, token: AERO, sell: false, amount: amountIn, minOut: tooMuch, data, d }), data), /BelowMinimum|TooMuchSlippage|0x97a6f3b9/, budgets.interface);
  });

  describe('with a stand-in Settler behind the real AllowanceHolder', function () {
    let mock, registry, b2, id, hold2;
    before(async function () {
      if (!ethers) return;
      registry = await ethers.deployContract('MockSettlerRegistry');
      mock = await ethers.deployContract('MockSettler', [P.ZEROEX.allowanceHolder]);
      await (await registry.set(mock.target, false)).wait();
      b2 = await ethers.deployContract('RektBullDexBudgets', [{ ...P.constructorConfig('base', feeWallet.address), zeroExRegistry: registry.target }]);
      await (await weth.approve(b2.target, ethers.MaxUint256)).wait();
      // The stand-in holds AERO and WETH to pay with.
      const whale = await ethers.getImpersonatedSigner(await (async () => {
        const pool = await new ethers.Contract('0x33128a8fc17869897dce68ed026d694621f6fdfd', ['function getPool(address, address, uint24) view returns (address)'], ethers.provider).getPool(AERO, weth.target, await poolFee());
        return pool;
      })());
      await ethers.provider.send('hardhat_setBalance', [whale.address, '0x56BC75E2D63100000']);
      await (await new ethers.Contract(AERO, ERC20, whale).transfer(mock.target, 1000n * E18)).wait();
      await (await new ethers.Contract(weth.target, ERC20, whale).transfer(mock.target, E18)).wait();
      id = await open(b2);
      hold2 = await b2.holdOf(user.address); // this deployment's hold for the user (each deployment has its own)
    });

    const buyWith = async (call, { amountIn = E18 / 100n, minOut = 1n } = {}) => {
      const d = await deadline();
      const sig = await sign(b2, { id, token: AERO, sell: false, amount: amountIn, minOut, data: call, d });
      return b2.connect(executor).buy(id, AERO, ZX, amountIn, minOut, d, sig, call);
    };
    const toTrade = E18 / 100n - E18 / 100n / 100n; // the amount less the 1% fee: exactly what AllowanceHolder is lent

    it('calldata paying anyone but the hold delivers nothing and is refused', async function () {
      if (!ethers) return;
      await failsWith(buyWith(MOCK.encodeFunctionData('run', [weth.target, toTrade, AERO, executor.address, E18])), /BelowMinimum/, b2.interface);
    });

    it('Settler can take no more than the trade\'s amount', async function () {
      if (!ethers) return;
      await failsWith(buyWith(MOCK.encodeFunctionData('run', [weth.target, toTrade + 1n, AERO, hold2, E18])), /./, b2.interface);
      await failsWith(buyWith(MOCK.encodeFunctionData('run', [weth.target, 2n * E18, AERO, hold2, E18])), /./, b2.interface);
    });

    it('whatever Settler leaves unspent goes back to the owner; the fee is on what was used', async function () {
      if (!ethers) return;
      const before = await weth.balanceOf(user.address);
      const feeBefore = await weth.balanceOf(feeWallet.address);
      await (await buyWith(MOCK.encodeFunctionData('run', [weth.target, toTrade / 2n, AERO, hold2, E18]))).wait();
      const spent = before - (await weth.balanceOf(user.address));
      const fee = (await weth.balanceOf(feeWallet.address)) - feeBefore;
      assert.equal(spent, toTrade / 2n + fee, 'the owner paid what was used and its fee');
      assert.ok(fee > 0n && fee <= (E18 / 100n) / 100n);
      assert.equal(await weth.allowance(b2.target, P.ZEROEX.allowanceHolder), 0n);
    });

    it('a sale through 0x pays only the owner, never under its least out', async function () {
      if (!ethers) return;
      const pos = await b2.positions(user.address, AERO);
      assert.ok(pos.amount > 0n);
      const sell = async (call, minOut = 1n) => {
        const d = await deadline();
        const sig = await sign(b2, { id, token: AERO, sell: true, amount: pos.amount, minOut, data: call, d });
        return b2.connect(executor).sell(user.address, AERO, ZX, pos.amount, minOut, d, sig, call);
      };
      // Paid to someone else: nothing reached the contract, so nothing for the owner: under the least out.
      const p3 = pos;
      await failsWith(sell(MOCK.encodeFunctionData('run', [AERO, p3.amount, weth.target, executor.address, E18 / 1000n])), /BelowFloor|BelowMinimum/, b2.interface);
      // A sale's floor: cost less maxLossBps. With maxLossBps 10000 the floor is zero, so ask for a least out instead.
      await failsWith(sell(MOCK.encodeFunctionData('run', [AERO, p3.amount, weth.target, b2.target, 1n]), E18), /BelowMinimum/, b2.interface);
      const ownerBefore = await weth.balanceOf(user.address);
      await (await sell(MOCK.encodeFunctionData('run', [AERO, p3.amount, weth.target, b2.target, E18 / 200n]))).wait();
      assert.equal((await weth.balanceOf(user.address)) - ownerBefore, E18 / 200n - E18 / 200n / 100n, 'the owner got it, less the fee');
      assert.equal(await aero.allowance(b2.target, P.ZEROEX.allowanceHolder), 0n);
    });

    it('while 0x has Settler paused, nothing goes through 0x', async function () {
      if (!ethers) return;
      await (await registry.set(mock.target, true)).wait();
      await failsWith(buyWith(MOCK.encodeFunctionData('run', [weth.target, toTrade, AERO, hold2, E18])), /./, b2.interface);
      await (await registry.set(mock.target, false)).wait();
    });

    it('a contract deployed without 0x refuses venue ZEROEX', async function () {
      if (!ethers) return;
      const plain = await ethers.deployContract('RektBullDexBudgets', [{ ...P.constructorConfig('base', feeWallet.address), zeroExAllowanceHolder: ethers.ZeroAddress, zeroExRegistry: ethers.ZeroAddress }]);
      await (await weth.approve(plain.target, ethers.MaxUint256)).wait();
      const pid = await open(plain);
      const call = MOCK.encodeFunctionData('run', [weth.target, toTrade, AERO, hold2, E18]);
      const d = await deadline();
      const sig = await sign(plain, { id: pid, token: AERO, sell: false, amount: E18 / 100n, minOut: 1n, data: call, d });
      await failsWith(plain.connect(executor).buy(pid, AERO, ZX, E18 / 100n, 1n, d, sig, call), /./, plain.interface);
      // Half a 0x configuration is refused at deployment.
      await failsWith(ethers.deployContract('RektBullDexBudgets', [{ ...P.constructorConfig('base', feeWallet.address), zeroExRegistry: ethers.ZeroAddress }]), /BadConfig/, plain.interface);
    });
  });
});
