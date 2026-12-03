/**
 * The DEX budget service's own calls, reads, events and errors (src/trade/dexBudgetTx.js) against the DEX Budgets
 * contract itself, on a copy of Base (latest block; skipped when its RPC can't be reached, or with DEX_FORK=0): the
 * user's wrap, approval and openBudget as the service encodes them open the budget it meant; budgets(), positions()
 * and the service's room() read back as it decodes them; every route the service tries is one the contract answers
 * poolOf for, and AERO's pools with WETH are among them; a buy simulated with the checks service's digest signed
 * returns what it delivers (how the service prices a buy), then lands with BudgetBought; a sale simulated with an
 * impossible minimum reverts with what it would bring (BelowMinimum, as the service reads it), then lands; the
 * user's withdraw and cancel. So the service can't drift from the contract.
 */
import assert from 'node:assert/strict';
import { describe, it, before } from 'node:test';
import { createRequire } from 'node:module';
import { network } from 'hardhat';

const require = createRequire(import.meta.url);
const tx = require('../../src/trade/dexBudgetTx.js');
const P = require('../../src/trade/dexBudgetParams.js');
const { evmCheckDigest } = require('../../src/checks/evmCheck.js');

const E18 = 10n ** 18n;
const DAY = 86400;
const AERO = '0x940181a94a35a4569e4529a3cdfb74e38fd98631';

describe('the DEX budget service\'s calls, against the DEX Budgets contract on a copy of Base', function () {
  let ethers, user, executor, feeWallet, checker, budgets, contract, id, route;
  const send = async (signer, c) => (await signer.sendTransaction({ to: c.to, data: c.data, value: BigInt(c.value) })).wait();
  const read = async (fn, args) => {
    const r = tx.BUDGETS.decodeFunctionResult(fn, await ethers.provider.call({ to: contract, data: tx.BUDGETS.encodeFunctionData(fn, args) }));
    return r.length === 1 ? r[0] : r;
  };
  const now = async () => (await ethers.provider.getBlock('latest')).timestamp;
  const signed = async (budgetId, r, sell) => {
    const deadline = BigInt((await now()) + 120);
    const digest = evmCheckDigest({ chainId: (await ethers.provider.getNetwork()).chainId, contract, budgetId, token: AERO, route: r, sell, deadline });
    return { deadline, sig: checker.signingKey.sign(digest).serialized };
  };

  before(async function () {
    if (process.env.DEX_FORK === '0') return;
    try {
      ({ ethers } = await network.create('baseMainnetFork'));
      await ethers.provider.send('evm_mine', []);
    } catch (e) { console.log(`  (skipping: ${String(e.message).slice(0, 120)})`); ethers = null; return; }
    [, user, executor, feeWallet] = await ethers.getSigners();
    checker = ethers.Wallet.createRandom();
    budgets = await ethers.deployContract('RektBullDexBudgets', [P.constructorConfig('base', feeWallet.address)]);
    contract = String(budgets.target).toLowerCase();
  });

  it('the routes the service tries are the contract\'s, and AERO\'s pools with WETH are found among them', async function () {
    if (!ethers) return;
    const weth = P.PARAMS.base.wrapped;
    const found = [];
    for (const r of tx.candidates('base', weth)) {
      const pool = String(await read('poolOf', [AERO, weth, tx.tuple(r)])).toLowerCase();
      if (pool !== ethers.ZeroAddress) found.push({ ...r, pool });
    }
    assert.ok(found.some(r => r.name === 'Aerodrome'), 'Aerodrome\'s classic pool');
    assert.ok(found.length >= 2, `pools found: ${found.map(r => tx.venueName('base', r)).join(', ')}`);
    route = found.find(r => r.name === 'Aerodrome');
    // Each venue the service names is the contract's, in its order.
    for (const [i, v] of P.PARAMS.base.venues.entries()) {
      const o = await read('venueOf', [i + 1]);
      assert.equal(String(o.factory).toLowerCase(), v.factory.toLowerCase());
    }
  });

  it('the user\'s wrap, approval and openBudget, encoded by the service, open the budget it meant', async function () {
    if (!ethers) return;
    const weth = P.PARAMS.base.wrapped;
    const p = {
      executor: executor.address, checker: checker.address, quote: weth, perTradeMax: E18 / 100n, periodMax: E18 / 20n, periodSecs: DAY, maxBuys: 5, totalMax: E18 / 10n,
      maxMcap: 10n ** 30n, minLiquidity: E18, maxImpactBps: 500, validUntil: (await now()) + 7 * DAY, maxLossBps: 10_000,
    };
    await send(user, tx.wrapCall(weth, E18 / 10n, 'WETH'));
    await send(user, tx.approveCall(weth, contract, E18 / 10n, 'WETH'));
    const receipt = await send(user, tx.openCall(contract, p));
    const ev = tx.events(receipt.logs, contract).find(e => e.name === 'BudgetOpened');
    assert.ok(ev);
    id = ev.args.id;
    assert.equal(String(ev.args.checker), checker.address);
    assert.equal(ev.args.minLiquidity, E18);
    assert.equal(Number(ev.args.maxImpactBps), 500);
    const b = await read('budgets', [id]);
    assert.equal(b.owner, user.address);
    assert.equal(b.checker, checker.address);
    assert.equal(tx.room(b, await read('recentOf', [id]), await now()).amount, E18 / 100n, 'room: the per-buy limit');
  });

  it('a buy priced by simulating it with the checker\'s signature, then sent; a sale priced by an impossible minimum, then sent', async function () {
    if (!ethers || !route) return;
    const r = route;
    const b = await signed(id, r, false);
    // Without the signature: refused, and the service reads why.
    let err = null;
    try { await ethers.provider.call({ from: executor.address, to: contract, data: tx.buyData(id, AERO, r, E18 / 100n, 1n, b.deadline, '0x') }); } catch (e) { err = e; }
    assert.equal(tx.budgetError(tx.revertData(err))?.name, 'NotChecked');
    const raw = await ethers.provider.call({ from: executor.address, to: contract, data: tx.buyData(id, AERO, r, E18 / 100n, 1n, b.deadline, b.sig) });
    const delivered = BigInt(tx.BUDGETS.decodeFunctionResult('buy', raw)[0]);
    assert.ok(delivered > 0n);
    const receipt = await (await executor.sendTransaction({ to: contract, data: tx.buyData(id, AERO, r, E18 / 100n, delivered * 99n / 100n, b.deadline, b.sig) })).wait();
    const bought = tx.events(receipt.logs, contract).find(e => e.name === 'BudgetBought');
    assert.equal(String(bought.args.pool).toLowerCase(), r.pool);
    const pos = await read('positions', [user.address, AERO]);
    assert.equal(pos.checker, checker.address, 'the position keeps its checker');
    // The sale: an impossible minimum says what it would bring; then it's sent with that, less a little.
    const s = await signed(id, r, true);
    err = null;
    try { await ethers.provider.call({ from: executor.address, to: contract, data: tx.sellData(user.address, AERO, r, pos.amount, tx.MAX_UINT, s.deadline, s.sig) }); } catch (e) { err = e; }
    const e = tx.budgetError(tx.revertData(err));
    assert.equal(e?.name, 'BelowMinimum');
    const back = BigInt(e.args[0]);
    assert.ok(back > (E18 / 100n) * 9n / 10n, `most of it back (${back})`);
    const sold = await (await executor.sendTransaction({ to: contract, data: tx.sellData(user.address, AERO, r, pos.amount, back * 99n / 100n, s.deadline, s.sig) })).wait();
    assert.ok(tx.events(sold.logs, contract).find(x => x.name === 'BudgetSold'));
    assert.equal((await read('positions', [user.address, AERO])).budgetId, 0n);
  });

  it('the user\'s withdraw and cancel, as the service encodes them', async function () {
    if (!ethers || !route) return;
    const b = await signed(id, route, false);
    await (await executor.sendTransaction({ to: contract, data: tx.buyData(id, AERO, route, E18 / 100n, 1n, b.deadline, b.sig) })).wait();
    const w = await send(user, tx.withdrawCall(contract, AERO));
    assert.ok(tx.events(w.logs, contract).find(x => x.name === 'PositionWithdrawn'));
    const c = await send(user, tx.cancelCall(contract, id));
    assert.ok(tx.events(c.logs, contract).find(x => x.name === 'BudgetCancelled'));
    assert.equal((await read('budgets', [id])).owner, ethers.ZeroAddress);
  });
});
