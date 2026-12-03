/**
 * Budgets' client (docs/BUDGET_ORDERS.md): the order program's budget instructions, accounts and events as the
 * service reads and writes them (src/trade/solanaOrderProgram.js), the budget transactions
 * (src/trade/solanaBudgetTx.js) and the direct PumpSwap v2 trades (src/trade/pumpSwap.js). The program runs the same
 * transactions in solana/programs/rektbull-orders/tests/budget_client.rs (against the stand-in exchange) and
 * tests/pumpswap_js.rs (against PumpSwap's real program, on copies of mainnet).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const k = require('@solana/kit');

Object.assign(process.env, { DATABASE_URL: process.env.TEST_DATABASE_URL || '', JWT_SECRET: 'test-secret' });
const op = require('../src/trade/solanaOrderProgram');
const btx = require('../src/trade/solanaBudgetTx');
const ps = require('../src/trade/pumpSwap');
const ex = require('../src/trade/solanaExecutor');

const PROGRAM = 'CYiK4necGUc4CZZmGM9CALRAurATaE1qR3dc6UJoUAsZ';
const SOL = 1_000_000_000n;
const sha8 = s => crypto.createHash('sha256').update(s).digest().subarray(0, 8);
const key = a => Buffer.from(k.getAddressEncoder().encode(k.address(a)));
const u64 = n => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const i64 = n => { const b = Buffer.alloc(8); b.writeBigInt64LE(BigInt(n)); return b; };

test('the client speaks the program\'s budget layouts: instruction ids, the budget and position accounts, the events', async () => {
  for (const [name, d] of Object.entries({ place_budget: op.DISC.placeBudget, cancel_budget: op.DISC.cancelBudget, budget_buy: op.DISC.budgetBuy, budget_sell: op.DISC.budgetSell, withdraw_position: op.DISC.withdrawPosition, dex_buy: op.DISC.dexBuy, dex_sell: op.DISC.dexSell })) {
    assert.deepEqual(d, sha8(`global:${name}`), name);
  }
  assert.equal(op.BUDGET_SPACE, 692, '8 + Budget::INIT_SPACE (checked in budget_client.rs too)');
  assert.equal(op.POSITION_SPACE, 227, '8 + Position::INIT_SPACE');
  const user = ex.fromSeed(Buffer.alloc(32, 7)).address;
  const exec = ex.fromSeed(Buffer.alloc(32, 9)).address;
  const { instruction } = await op.placeBudget({ program: PROGRAM, owner: user, nonce: 1n, executor: exec, perTradeMax: 1n, periodMax: 2n, periodSecs: 3600, maxBuys: 4, totalMax: 5n, maxMcapLamports: 6n, validUntil: 7, maxLossBps: 5000 });
  assert.equal(instruction.data.length, 8 + 8 + 32 + 8 * 3 + 1 + 8 * 3 + 2 + 32 + 8, 'BudgetParams in Borsh');
  assert.deepEqual(Buffer.from(instruction.data.subarray(-40)), Buffer.alloc(40), 'no checker (the default address) and no minimum depth unless asked');
  const checked = await op.placeBudget({ program: PROGRAM, owner: user, nonce: 1n, executor: exec, perTradeMax: 1n, periodMax: 2n, periodSecs: 3600, maxBuys: 4, totalMax: 5n, maxMcapLamports: 6n, validUntil: 7, maxLossBps: 5000, checker: user, minLiquidity: 9n });
  assert.deepEqual(Buffer.from(checked.instruction.data.subarray(-40)), Buffer.concat([key(user), u64(9n)]));

  // A budget account as the program writes it, read back: only the remembered buys that hold an amount.
  const recent = Buffer.alloc(32 * 16);
  i64(1000).copy(recent, 0); u64(SOL / 10n).copy(recent, 8);
  i64(90_000).copy(recent, 16); u64(SOL / 5n).copy(recent, 24);
  const budget = Buffer.concat([op.DISC.budget, key(user), key(exec), u64(SOL / 5n), u64(SOL / 2n), i64(86400), Buffer.from([4]),
    u64(SOL), u64(3n * SOL / 10n), u64(150n * SOL), i64(200_000), Buffer.from([0x88, 0x13]), recent, u64(1), Buffer.from([253]),
    key(exec), u64(40n * SOL)]);
  const b = op.decodeBudget(budget);
  assert.equal(budget.length, op.BUDGET_SPACE);
  assert.deepEqual({ ...b, recent: b.recent.length }, { owner: user, executor: exec, perTradeMax: SOL / 5n, periodMax: SOL / 2n, periodSecs: 86400n, maxBuys: 4, totalMax: SOL, totalUsed: 3n * SOL / 10n, maxMcapLamports: 150n * SOL, validUntil: 200_000n, maxLossBps: 5000, recent: 2, nonce: 1n, bump: 253, checker: exec, minLiquidity: 40n * SOL });
  // What it may still spend, as the program's rolling window counts it: at 100,000 the buy at 90,000 still counts
  // (0.2 of the 0.5 a day), the one at 1,000 doesn't; the total has 0.7 left; the per-trade limit is 0.2.
  assert.deepEqual(op.budgetRoom(b, 100_000), { amount: SOL / 5n, buysLeft: 3, periodUsed: SOL / 5n });
  assert.equal(op.budgetRoom(b, 200_001).amount, 0n, 'expired');
  assert.equal(op.decodeBudget(Buffer.alloc(692)), null, 'not a budget');
  assert.equal(op.decodeBudget(Buffer.concat([budget.subarray(0, -40), Buffer.alloc(40)])).checker, null, 'no checker');

  const pos = Buffer.concat([op.DISC.position, key(user), key(user), key(exec), key(exec), key(op.WSOL), Buffer.from([0x88, 0x13]), u64(SOL / 10n), u64(1_000_000n), i64(1234), Buffer.from([255]), Buffer.alloc(32)]);
  const p = op.decodePosition(pos);
  assert.deepEqual(p, { owner: user, budget: user, executor: exec, payer: exec, mint: op.WSOL, maxLossBps: 5000, cost: SOL / 10n, amount: 1_000_000n, openedAt: 1234n, bump: 255, checker: null });
  // The exit rule's floor, as the program works it out: half the coins cost 0.05; 50% of that, rounded up.
  assert.equal(op.sellFloor(p, 500_000n), SOL / 40n);
  assert.equal(op.sellFloor({ ...p, maxLossBps: 10000 }, 500_000n), 0n);

  const bought = Buffer.concat([op.DISC.budgetBought, key(user), key(user), key(op.WSOL), key(exec), ...[100n, 99n, 1n, 7n, 8n].map(u64)]);
  const sold = Buffer.concat([op.DISC.budgetSold, key(exec), key(user), key(op.WSOL), ...[5n, 60n, 1n, 50n, 25n].map(u64)]);
  assert.deepEqual(op.budgetEvents([`Program data: ${bought.toString('base64')}`, 'Program log: x', `Program data: ${sold.toString('base64')}`]), [
    { type: 'bought', budget: user, owner: user, mint: op.WSOL, position: exec, amountIn: 100n, paid: 99n, fee: 1n, delivered: 7n, supply: 8n },
    { type: 'sold', position: exec, owner: user, mint: op.WSOL, sold: 5n, delivered: 60n, fee: 1n, cost: 50n, floor: 25n },
  ]);
});

test('what the checker signs, and the Ed25519 instruction that carries it, byte for byte as the program reads them', async () => {
  const [user, exec, coin, pool] = [7, 9, 13, 21].map(n => ex.fromSeed(Buffer.alloc(32, n)).address);
  const m = op.checkMessage({ program: PROGRAM, target: user, coin, venue: op.P.raydiumCpmm, pool, sell: true, amount: 5n, minOut: 6n, seq: 7n, deadline: 8 });
  assert.equal(m.length, 16 + 32 * 5 + 1 + 8 * 4, "the program's CHECK_LEN");
  assert.equal(m.subarray(0, 16).toString(), 'RektBull check 1');
  assert.deepEqual(m.subarray(16, 48), key(PROGRAM));
  assert.deepEqual(m.subarray(144, 176), key(pool));
  assert.equal(m[176], 1, 'a sale');
  assert.deepEqual(m.subarray(177), Buffer.concat([u64(5n), u64(6n), u64(7n), i64(8)]));
  const sig = Buffer.alloc(64, 3);
  const ix = op.checkInstruction({ checker: exec, signature: sig, message: m });
  assert.equal(ix.programAddress, op.P.ed25519);
  assert.equal(ix.accounts.length, 0);
  const d = Buffer.from(ix.data);
  const f = i => d.readUInt16LE(2 + 2 * i);
  assert.deepEqual([d[0], f(0), f(1), f(2), f(3), f(4), f(5), f(6)], [1, 48, 0xffff, 16, 0xffff, 112, m.length, 0xffff], 'one signature, everything in this instruction');
  assert.deepEqual(d.subarray(16, 48), key(exec));
  assert.deepEqual(d.subarray(48, 112), sig);
  assert.deepEqual(d.subarray(112), m);
  assert.throws(() => op.checkInstruction({ checker: exec, signature: Buffer.alloc(63), message: m }), /64 bytes/);
});

test('the transactions the program\'s own test runs are today\'s code (solana/programs/rektbull-orders/tests/budget_client.json)', async () => {
  const fixture = require('../solana/scripts/budget_client_fixture');
  assert.equal(fs.readFileSync(fixture.OUT, 'utf8'), await fixture.text(), 'rebuild it: node solana/scripts/budget_client_fixture.js');
});

test('PumpSwap v2: the docs\' fixed addresses, the pool\'s layout, the buyback recipients, the canonical pool, 17 accounts', async () => {
  const f = await ps.fixed();
  // PumpSwap's docs (docs/instructions/PUMP_SWAP_TRADE_V2.md) give these two addresses: our derivations match them.
  assert.equal(f.globalConfig, 'ADyA8hdefvWN2dbGGWFotbzWxrAvLW83WG6QCVXvJKqw');
  assert.equal(f.feeConfig, '5PHirr8joyTMp9JMm6nW7hNDVyEYdkzDqazxPD7RaTjx');
  // The pool PumpSwap's migration made for a pump.fun coin, as copied from mainnet (solana/fixtures/venues).
  assert.equal(await ps.canonicalPool('DFev755KT1b6nkfAFNj1fyRQMwoVzNywsSBEBamepump'), '8kgpaa3Nab4iNKGPMBtrAfwCNBNvmgmD2Hex7ZFdhPov');

  // A pool account in the IDL's layout, read back; the virtual quote reserves are signed.
  const mint = 'DFev755KT1b6nkfAFNj1fyRQMwoVzNywsSBEBamepump';
  const [base, quote] = ['5f1PDt3zyEqp8kwDRVj2iYVUaBxueqCUXkppDx9FptjJ', '4J36myJRdNdEeHBvvLSc1EeyXK37PLdGkZUCAyXRdXhw'];
  const vq = Buffer.alloc(16); vq.writeBigUInt64LE(BigInt.asUintN(64, -5n), 0); vq.writeBigInt64LE(-1n, 8); // -5 as an i128
  const pool = Buffer.concat([ps.DISC.pool, Buffer.from([254]), Buffer.alloc(2), key(f.globalConfig), key(mint), key(op.WSOL), key(f.feeConfig), key(base), key(quote), u64(42), key(f.globalConfig), Buffer.from([0, 0]), vq, Buffer.alloc(40)]);
  const s = ps.poolState(pool);
  assert.deepEqual([s.baseMint, s.quoteMint, s.poolBase, s.poolQuote, s.cashback, s.virtualQuote], [mint, op.WSOL, base, quote, false, -5n]);
  assert.equal(ps.supportsV2(s), true);
  assert.equal(ps.supportsV2({ ...s, cashback: true }), false, 'a cashback coin\'s pool: PumpSwap\'s error 6079');

  // GlobalConfig's buyback recipients, at byte 643 (checked against the copy of mainnet's in pumpswap_js_fixture.js).
  const g = Buffer.alloc(949);
  key(mint).copy(g, ps.BUYBACK_AT); key(base).copy(g, ps.BUYBACK_AT + 7 * 32);
  assert.deepEqual(ps.buybackRecipients(g), [mint, base]);

  const user = ex.fromSeed(Buffer.alloc(32, 7)).address;
  const swap = await ps.buySwap({ pool: '8kgpaa3Nab4iNKGPMBtrAfwCNBNvmgmD2Hex7ZFdhPov', state: s, trader: user, baseProgram: op.P.token2022, spend: SOL / 10n, minBase: 5n, buyback: mint });
  assert.equal(swap.programId, ps.AMM);
  assert.equal(swap.accounts.length, 17, 'v2: 17 accounts, no remaining accounts');
  assert.deepEqual(swap.accounts.filter(a => a.isSigner).map(a => a.pubkey), [user], 'only the trader signs');
  assert.equal(swap.accounts[14].pubkey, await op.ataOf(mint, op.P.token, op.WSOL), 'the buyback recipient\'s wrapped-SOL account');
  assert.deepEqual(Buffer.from(swap.data, 'base64'), Buffer.concat([sha8('global:buy_exact_quote_in_v2'), u64(SOL / 10n), u64(5)]));
  const sale = await ps.sellSwap({ pool: '8kgpaa3Nab4iNKGPMBtrAfwCNBNvmgmD2Hex7ZFdhPov', state: s, trader: user, baseProgram: op.P.token2022, amount: 9n, minQuote: 1n, buyback: mint });
  assert.deepEqual(Buffer.from(sale.data, 'base64'), Buffer.concat([sha8('global:sell_v2'), u64(9), u64(1)]));
  await assert.rejects(ps.buySwap({ pool: 'x', state: { ...s, cashback: true }, trader: user, baseProgram: op.P.token, spend: 1n, minBase: 1n }), /cashback/);

  // Quotes before fees, and the pool's market cap.
  const r = { baseReserve: 1_000_000n, quoteReserve: 1_000n };
  assert.equal(ps.quoteBuy(r, 1_000n), 500_000n);
  assert.equal(ps.quoteSell(r, 1_000_000n), 500n);
  assert.equal(ps.marketCap(r, 10_000_000n), 10_000n);
});

test('a budget buy\'s transaction: the hold\'s account opened by the executor, the coins delivered to the hold, nothing signed by the user', async () => {
  const user = ex.fromSeed(Buffer.alloc(32, 7)).address;
  const exec = ex.fromSeed(Buffer.alloc(32, 9)).address;
  const coin = ex.fromSeed(Buffer.alloc(32, 13)).address;
  const swap = { programId: op.P.pumpAmm, data: Buffer.alloc(8).toString('base64'), accounts: [] };
  const budget = await op.budgetOf(PROGRAM, user, 1n);
  const b = await btx.buyInstructions({ program: PROGRAM, executor: exec, owner: user, budget, token: coin, tokenProgram: op.P.token, feeWallet: exec, swap, amountIn: SOL / 10n, minOut: 1n });
  assert.equal(b.hold, await op.holdOf(PROGRAM, user));
  assert.equal(b.holdCoin, await op.ataOf(b.hold, op.P.token, coin));
  const ix = b.instructions.at(-1);
  const signers = ix.accounts.filter(a => a.role === k.AccountRole.WRITABLE_SIGNER || a.role === k.AccountRole.READONLY_SIGNER).map(a => a.address);
  assert.deepEqual(signers, [exec], 'only the executor signs a buy');
  assert.equal(ix.accounts[12].address, b.holdCoin, 'the coins go to the hold');
  assert.equal(ix.accounts[14].address, await op.positionOf(PROGRAM, user, coin));
  const w = await btx.withdrawInstructions({ program: PROGRAM, owner: user, token: coin, tokenProgram: op.P.token, payer: exec });
  const wsigners = w.instructions.at(-1).accounts.filter(a => a.role === k.AccountRole.READONLY_SIGNER || a.role === k.AccountRole.WRITABLE_SIGNER).map(a => a.address);
  assert.deepEqual(wsigners, [user], 'only the user withdraws');
});
