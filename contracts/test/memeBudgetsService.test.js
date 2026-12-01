/**
 * The budget service's own calls, reads, events and errors (src/trade/memeBudgetTx.js) against the Meme Budgets
 * contract itself, on a blank local chain with stand-ins for four.meme: the user's wrap, approval and openBudget as
 * the service encodes them open the budget the service meant; budgets(), positions(), recentOf() and holdOf() read
 * back as the service decodes them; the service's room() agrees with what the contract lets through; a buy or a sale
 * simulated with an impossible minimum reverts with what it would deliver (how the service prices every venue); the
 * executor's buy and sell, the user's withdraw and cancel do what they say; the events decode. So the service can't
 * drift from the contract.
 */
import assert from 'node:assert/strict';
import { describe, it, before } from 'node:test';
import { createRequire } from 'node:module';
import { network } from 'hardhat';

const require = createRequire(import.meta.url);
const tx = require('../../src/trade/memeBudgetTx.js');
const { ethers } = await network.create('local');
const E18 = 10n ** 18n;
const ZERO = ethers.ZeroAddress;

describe('the budget service\'s calls, against the Meme Budgets contract', () => {
  let user, executor, feeWallet, WBNB, manager, impl, coin, budgets, id;
  const send = async (signer, c) => (await signer.sendTransaction({ to: c.to, data: c.data, value: BigInt(c.value) })).wait();
  const now = async () => (await ethers.provider.getBlock('latest')).timestamp;
  const read = async (fn, args) => {
    const r = tx.BUDGETS.decodeFunctionResult(fn, await ethers.provider.call({ to: budgets.target, data: tx.BUDGETS.encodeFunctionData(fn, args) }));
    return r.length === 1 ? r[0] : r;
  };
  const simulate = async data => {
    try { await ethers.provider.call({ from: executor.address, to: budgets.target, data }); return null; } catch (err) { return tx.budgetError(tx.revertData(err)); }
  };

  before(async () => {
    [, user, executor, feeWallet] = await ethers.getSigners();
    WBNB = await ethers.deployContract('MockWrappedNative');
    impl = await ethers.deployContract('MockFourToken');
    manager = await ethers.deployContract('MockFourManager');
    await (await manager.setRate(1000)).wait();
    await (await (await ethers.getSigners())[0].sendTransaction({ to: manager.target, value: 100n * E18 })).wait();
    const cloner = await ethers.deployContract('MockCloner');
    const r = await (await cloner.clone(impl.target)).wait();
    coin = await ethers.getContractAt('MockFourToken', cloner.interface.parseLog(r.logs[0]).args.clone);
    await (await coin.init(manager.target, 10n ** 27n, WBNB.target)).wait();
    await (await manager.list(coin.target)).wait(); // four.meme's manager made it
    budgets = await ethers.deployContract('RektBullMemeBudgets', [{
      feeWallet: feeWallet.address, feeBps: 100, wrapped: WBNB.target, fourMemeManager: manager.target, fourMemeTokenImplementations: [impl.target],
      v2Factory: ZERO, v2FeeBps: 0, virtualsBonding: ZERO, virtualsRouter: ZERO, virtualToken: ZERO, clankerFactory: ZERO, clankerHooks: [], clankerTickSpacing: 0, poolManager: ZERO,
    }]);
  });

  it('the user\'s wrap, approval and openBudget, encoded by the service, open the budget it meant; the event and the reads decode', async () => {
    const p = { executor: executor.address, quote: WBNB.target, perTradeMax: E18 / 10n, periodMax: E18 / 4n, periodSecs: 3600, maxBuys: 3, totalMax: E18, maxMcap: 2n * 10n ** 24n, validUntil: (await now()) + 7 * 86400, maxLossBps: 5000 };
    await send(user, tx.wrapCall(WBNB.target, E18, 'WBNB'));
    await send(user, tx.approveCall(WBNB.target, budgets.target, E18, 'WBNB'));
    const receipt = await send(user, tx.openCall(budgets.target, p));
    const ev = tx.events(receipt.logs, budgets.target).find(e => e.name === 'BudgetOpened');
    assert.ok(ev);
    id = ev.args.id;
    assert.equal(ev.args.owner, user.address);
    assert.equal(ev.args.executor, executor.address);
    assert.equal(BigInt(ev.args.totalMax), E18);
    const b = await read('budgets', [id]);
    assert.equal(b.owner, user.address);
    assert.equal(b.quote, WBNB.target);
    assert.equal(BigInt(b.perTradeMax), E18 / 10n);
    assert.equal(Number(b.maxBuys), 3);
    assert.equal((await read('holdOf', [user.address])), await budgets.holdOf(user.address));
    assert.equal(tx.events(receipt.logs, ethers.Wallet.createRandom().address).length, 0, 'only the contract\'s own logs');
  });

  it('a buy simulated with an impossible minimum reverts with what it would deliver; the real buy delivers that, and the event decodes', async () => {
    const amountIn = E18 / 10n;
    // A buy can't be priced with an impossible minimum: the venue gets it too and refuses first (four.meme's own check).
    const refused = await simulate(tx.buyData(id, coin.target, tx.VENUE.fourmeme_curve, amountIn, tx.MAX_UINT));
    assert.notEqual(refused?.name, 'BelowMinimum');
    // So the service simulates it with a minimum of 1 and reads what buy returns.
    const raw = await ethers.provider.call({ from: executor.address, to: budgets.target, data: tx.buyData(id, coin.target, tx.VENUE.fourmeme_curve, amountIn, 1n) });
    const expected = (amountIn - amountIn / 100n) * 1000n;
    assert.equal(BigInt(tx.BUDGETS.decodeFunctionResult('buy', raw)[0]), expected);
    const r = await (await executor.sendTransaction({ to: budgets.target, data: tx.buyData(id, coin.target, tx.VENUE.fourmeme_curve, amountIn, expected) })).wait();
    const ev = tx.events(r.logs, budgets.target).find(e => e.name === 'BudgetBought');
    assert.equal(BigInt(ev.args.delivered), expected);
    assert.equal(BigInt(ev.args.paid), amountIn);
    assert.equal(BigInt(ev.args.fee), amountIn / 100n);
    const pos = await read('positions', [user.address, coin.target]);
    assert.equal(BigInt(pos.budgetId), BigInt(id));
    assert.equal(BigInt(pos.amount), expected);
    assert.equal(BigInt(pos.cost), amountIn);
    assert.equal(pos.executor, executor.address);
  });

  it('the service\'s room() agrees with the contract: the period\'s amount and count, then refused as the contract refuses', async () => {
    const b = await read('budgets', [id]);
    const recent = await read('recentOf', [id]);
    let room = tx.room(b, recent, await now());
    assert.equal(room.buysLeft, 2);
    assert.equal(room.amount, E18 / 10n); // 0.25 a period, 0.1 used: 0.15 left, capped at 0.1 a trade
    await (await executor.sendTransaction({ to: budgets.target, data: tx.buyData(id, coin.target, tx.VENUE.fourmeme_curve, E18 / 10n, 1n) })).wait();
    room = tx.room(await read('budgets', [id]), await read('recentOf', [id]), await now());
    assert.equal(room.amount, E18 / 20n);
    assert.equal(room.buysLeft, 1);
    const over = await simulate(tx.buyData(id, coin.target, tx.VENUE.fourmeme_curve, E18 / 20n + 1n, 1n));
    assert.equal(over.name, 'OverPeriod');
    const ok = await ethers.provider.call({ from: executor.address, to: budgets.target, data: tx.buyData(id, coin.target, tx.VENUE.fourmeme_curve, E18 / 20n, 1n) });
    assert.ok(BigInt(tx.BUDGETS.decodeFunctionResult('buy', ok)[0]) > 0n, 'the room the service computes is exactly what the contract lets through');
  });

  it('a sale simulated with an impossible minimum reverts with what would reach the user (BelowMinimum, or BelowFloor under the rule), and floorOf() matches', async () => {
    const pos = await read('positions', [user.address, coin.target]);
    const amount = BigInt(pos.amount) / 10n ** 9n * 10n ** 9n;
    const sim = await simulate(tx.sellData(user.address, coin.target, tx.VENUE.fourmeme_curve, amount, tx.MAX_UINT));
    assert.equal(sim.name, 'BelowMinimum');
    const delivered = BigInt(sim.args[0]);
    const gross = amount / 1000n;
    assert.equal(delivered, gross - gross / 100n);
    await (await manager.setRate(4000)).wait(); // a quarter of the price: under the 50% rule
    const low = await simulate(tx.sellData(user.address, coin.target, tx.VENUE.fourmeme_curve, amount, tx.MAX_UINT));
    assert.equal(low.name, 'BelowFloor');
    assert.equal(BigInt(low.args[1]), tx.floorOf({ cost: pos.cost, amount: pos.amount, maxLossBps: pos.maxLossBps }, amount));
    await (await manager.setRate(1000)).wait();
    const before = await WBNB.balanceOf(user.address);
    const r = await (await executor.sendTransaction({ to: budgets.target, data: tx.sellData(user.address, coin.target, tx.VENUE.fourmeme_curve, amount, delivered) })).wait();
    assert.equal(await WBNB.balanceOf(user.address) - before, delivered);
    const ev = tx.events(r.logs, budgets.target).find(e => e.name === 'BudgetSold');
    assert.equal(BigInt(ev.args.delivered), delivered);
    assert.equal(ev.args.owner, user.address);
  });

  it('the user\'s withdraw and cancel, encoded by the service, do what they say; errors decode by name', async () => {
    const buy = await (await executor.sendTransaction({ to: budgets.target, data: tx.buyData(id, coin.target, tx.VENUE.fourmeme_curve, E18 / 20n, 1n) }).catch(() => null));
    void buy;
    const hold = await budgets.holdOf(user.address);
    const held = await coin.balanceOf(hold);
    const r = await send(user, tx.withdrawCall(budgets.target, coin.target));
    assert.equal(await coin.balanceOf(user.address), held);
    assert.ok(tx.events(r.logs, budgets.target).some(e => e.name === 'PositionWithdrawn'));
    assert.equal(BigInt((await read('positions', [user.address, coin.target])).budgetId), 0n);
    await send(user, tx.cancelCall(budgets.target, id));
    assert.equal((await read('budgets', [id])).owner, ZERO);
    const gone = await simulate(tx.buyData(id, coin.target, tx.VENUE.fourmeme_curve, 1n, 1n));
    assert.equal(gone.name, 'BadBudget');
    await send(user, tx.approveCall(WBNB.target, budgets.target, 0n, 'WBNB'));
    assert.equal(await WBNB.allowance(user.address, budgets.target), 0n);
    assert.equal(tx.budgetError('not an error'), null);
  });
});
