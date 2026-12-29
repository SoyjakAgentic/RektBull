/**
 * Second payouts audit (29 December 2026, docs/AUDIT_BRIEF.md): PO-1 to PO-5, each a check that failed before its fix.
 * Nothing here touches a real key, network or funds: RPC, prices and the payout signer are replaced.
 */
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const DB = process.env.TEST_DATABASE_URL;
const ADMIN = '0x00000000000000000000000000000000000ad417';
Object.assign(process.env, { JWT_SECRET: 'test-secret', DATABASE_URL: DB || '', ADMIN_WALLETS: ADMIN, RPC_URLS_BASE: 'http://rpc.test', RPC_URLS_BSC: 'http://rpc.test', RPC_URLS_ETHEREUM: 'http://rpc.test', RPC_URLS_SOLANA: 'http://rpc.test' });
for (const k of ['REFERRAL_USER_DAILY_USD', 'REFERRAL_REVIEW_USD', 'REFERRAL_PAYOUT_DAILY_USD', 'REFERRAL_FLAG_DAILY_USD']) delete process.env[k];

const { ethers } = require('ethers');

test('PO-1 (server.js): the worker and the trade service load the owner\'s settings before any job starts, and don\'t start without them', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/server.js'), 'utf8');
  const load = src.indexOf("if ((role === 'worker' || role === 'trade' || role === 'all') && env.databaseUrl) await require('./admin/settings').reload();");
  assert.ok(load > 0, 'the settings are loaded, awaited, at start (an error stops the start: main() exits)');
  for (const first of ["const job = (name, ms, fn) => setInterval(() => jobs.run(name, fn), ms);", "setInterval(() => jobs.run('trade'"]) {
    assert.ok(src.indexOf(first) > load, `before the jobs start (${first.slice(0, 40)}…)`);
  }
});

test('second payouts audit: PO-1 to PO-5', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  t.after(() => db.getPool().end());

  // A fake EVM chain: a mempool by nonce, receipts for what's mined, a large float and gas. Every call's endpoints kept.
  const chain = { pool: new Map(), receipts: new Map(), count: 0, head: 1000, calls: [] };
  const rpc = require('../src/providers/rpc');
  rpc.evmRpc = async (_c, method, params, opts) => {
    chain.calls.push({ method, urls: opts?.urls || null });
    if (method === 'eth_call') return ethers.toBeHex(10n ** 30n, 32);
    if (method === 'eth_getBalance') return ethers.toBeHex(10n ** 18n);
    if (method === 'eth_getTransactionCount') return ethers.toBeHex(chain.count);
    if (method === 'eth_blockNumber') return ethers.toBeHex(chain.head);
    if (chain.down && opts?.urls && ['eth_getTransactionReceipt', 'eth_blockNumber'].includes(method)) throw new Error('our endpoint is down');
    if (method === 'eth_getTransactionReceipt') return chain.receipts.get(params[0]) || null;
    if (method === 'eth_sendRawTransaction') { chain.pool.set(ethers.Transaction.from(params[0]).nonce, params[0]); return ethers.keccak256(params[0]); }
    throw new Error(`unexpected RPC ${method}`);
  };
  rpc.solanaRpc = async m => { throw new Error(`unexpected Solana RPC ${m}`); };

  const settings = require('../src/admin/settings');
  const services = require('../src/admin/services');
  const points = require('../src/rewards/points');
  const referrals = require('../src/rewards/referrals');
  const payouts = require('../src/rewards/payouts');
  const key = ethers.Wallet.createRandom();
  let onSign = null;
  payouts.setSigners({ evm: { provider: {}, getAddress: async () => key.address, populateTransaction: async tx => ({ ...tx, gasLimit: 80000n, maxFeePerGas: 2n, maxPriorityFeePerGas: 1n, type: 2 }), signTransaction: async tx => { if (onSign) await onSign(); return key.signTransaction(tx); } } });

  const ins = wallet => db.query(`INSERT INTO accounts (wallet, wallet_linked_at) VALUES ($1, now() - interval '3 days') RETURNING *`, [wallet]).then(r => r.rows[0]);
  // A referrer with $30 of referral cash past its hold, who asks for all of it in USDC on Base, signed by their wallet.
  const queuedWithdrawal = async () => {
    const w = ethers.Wallet.createRandom();
    const R = await ins(w.address.toLowerCase());
    const E = await ins(ethers.Wallet.createRandom().address.toLowerCase());
    await referrals.attach(E, (await referrals.codeFor(R.id)).code);
    await points.credit({ accountId: E.id, source: 'perps', ref: crypto.randomUUID(), feeUsd: 100 }); // 30% of $100 to R
    await db.query(`UPDATE referral_cash SET available_at = now() - interval '1 minute' WHERE account_id = $1`, [R.id]);
    const pr = await referrals.prepareWithdrawal(R, { asset: 'usdc_base', amount_usd: 30 });
    const q = await referrals.confirmWithdrawal(R, pr.id, await w.signMessage(pr.message));
    assert.strictEqual(q.status, 'queued');
    return { ...q, R };
  };
  const onItsWayUsd = async () => Number((await db.query(`SELECT COALESCE(SUM(amount_usd), 0) AS n FROM referral_withdrawals WHERE status IN ('sending', 'sent')`)).rows[0].n);
  const fresh = async () => { await db.query('DELETE FROM referral_withdrawals'); chain.pool.clear(); chain.receipts.clear(); chain.calls.length = 0; };

  await t.test('PO-1 (Low, fixed) the owner\'s all-accounts daily limit holds in a trade service that has just started', async () => {
    await settings.set('referrals', { payout_daily_usd: 50 }, { wallet: ADMIN, action: 'referral_limits', reason: 'hold payouts to $50 a day while we look' });
    for (let i = 0; i < 3; i++) await queuedWithdrawal();
    settings.reset(); // a just-started process: no copy of the admin settings yet
    assert.strictEqual(settings.get('referrals'), undefined);
    await payouts.tick();
    assert.strictEqual(await onItsWayUsd(), 30, 'only $30 of $90 goes out under the owner\'s $50 limit, read from the database');
    await settings.set('referrals', null, { wallet: ADMIN, action: 'referral_limits', reason: 'test cleanup' });
    await fresh();
  });

  await t.test('PO-2 (Info, fixed) a withdrawal\'s asset is one RektBull pays in, never a name from Object\'s prototype', async () => {
    const R = await ins(ethers.Wallet.createRandom().address.toLowerCase());
    for (const asset of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
      assert.strictEqual(payouts.configured(asset), false, asset);
      await assert.rejects(referrals.prepareWithdrawal(R, { asset, amount_usd: 30 }), e => e.status === 400 && /asset must be one of/.test(e.message), asset);
    }
    await assert.rejects(db.query(`INSERT INTO referral_withdrawals (account_id, asset, amount_usd, to_address, message) VALUES ($1, 'constructor', 30, $2, 'x')`, [R.id, R.wallet]), /referral_withdrawals_asset_known/);
  });

  await t.test('PO-3 (Info, fixed) paid or failed only on our own endpoint, and a revert only 12 blocks deep', async () => {
    await queuedWithdrawal();
    await payouts.tick();
    const { rows: [w] } = await db.query(`SELECT * FROM referral_withdrawals WHERE status = 'sending'`);
    assert.ok(w, 'signed and sent');
    // Reverted in the head block: not yet final, so it stays on its way.
    chain.receipts.set(w.tx_hash, { status: '0x0', blockNumber: ethers.toBeHex(chain.head) });
    chain.calls.length = 0;
    await payouts.tick();
    assert.strictEqual((await db.query('SELECT status FROM referral_withdrawals WHERE id = $1', [w.id])).rows[0].status, 'sending', 'a revert 0 blocks deep fails nothing');
    const receiptReads = chain.calls.filter(c => c.method === 'eth_getTransactionReceipt');
    assert.ok(receiptReads.length && receiptReads.every(c => JSON.stringify(c.urls) === JSON.stringify(['http://rpc.test'])), 'receipts read on our own endpoint only, never the public fallback');
    // 12 blocks later it's final: failed, and its amount available again.
    chain.head += 12;
    await payouts.tick();
    assert.strictEqual((await db.query('SELECT status FROM referral_withdrawals WHERE id = $1', [w.id])).rows[0].status, 'failed');
    // With no endpoint of our own, nothing is settled either way.
    await fresh();
    await queuedWithdrawal();
    await payouts.tick();
    const { rows: [w2] } = await db.query(`SELECT * FROM referral_withdrawals WHERE status = 'sending'`);
    chain.receipts.set(w2.tx_hash, { status: '0x1', blockNumber: ethers.toBeHex(chain.head) });
    const own = process.env.RPC_URLS_BASE;
    delete process.env.RPC_URLS_BASE;
    try {
      await payouts.confirm(w2);
      assert.strictEqual((await db.query('SELECT status FROM referral_withdrawals WHERE id = $1', [w2.id])).rows[0].status, 'sending', 'not marked paid from a public endpoint');
    } finally { process.env.RPC_URLS_BASE = own; }
    await payouts.confirm(w2);
    assert.strictEqual((await db.query('SELECT status FROM referral_withdrawals WHERE id = $1', [w2.id])).rows[0].status, 'sent');
    await fresh();
  });

  await t.test("CodeRabbit on #270: a payout whose status can't be read on our own endpoint is still broadcast again and marked stuck", async () => {
    // EVM: our endpoint fails on every read. Nothing is settled and no speed-up is signed, but the signed transfer goes
    // out again and, after 30 minutes, the owner is told.
    await queuedWithdrawal();
    await payouts.tick();
    let { rows: [w] } = await db.query(`UPDATE referral_withdrawals SET sent_at = now() - interval '31 minutes', speed_up_requested_at = now() WHERE status = 'sending' RETURNING *`);
    let signed = 0;
    onSign = async () => { signed++; };
    chain.down = true;
    chain.calls.length = 0;
    try { await payouts.confirm(w); } finally { chain.down = false; onSign = null; }
    assert.ok(chain.calls.some(c => c.method === 'eth_sendRawTransaction'), 'broadcast again');
    assert.strictEqual(signed, 0, 'no speed-up signed while its receipts can\'t be read');
    ({ rows: [w] } = await db.query('SELECT * FROM referral_withdrawals WHERE id = $1', [w.id]));
    assert.strictEqual(w.status, 'sending', 'neither paid nor failed');
    assert.ok(w.stuck_at, 'marked stuck');
    assert.deepStrictEqual(w.prior_hashes, []);
    // With no endpoint of our own set, the same: no receipt read, so no speed-up signed, only the broadcast.
    const ownBase = process.env.RPC_URLS_BASE;
    delete process.env.RPC_URLS_BASE;
    onSign = async () => { signed++; };
    chain.calls.length = 0;
    try { await payouts.confirm(w); } finally { process.env.RPC_URLS_BASE = ownBase; onSign = null; }
    assert.strictEqual(signed, 0, 'no speed-up signed without an endpoint of our own');
    assert.ok(chain.calls.some(c => c.method === 'eth_sendRawTransaction'), 'broadcast again');
    assert.ok(!chain.calls.some(c => c.method === 'eth_getTransactionReceipt'), 'no receipt read on a public endpoint');
    await fresh();

    // Solana: the status read fails, or no endpoint of our own is set any more (a restart without RPC_URLS_SOLANA).
    const R = await ins(ethers.Wallet.createRandom().address.toLowerCase());
    const sol = [];
    const before = rpc.solanaRpc;
    rpc.solanaRpc = async (method, _params, opts) => {
      sol.push({ method, urls: opts?.urls || null });
      if (method === 'getSignatureStatuses') throw new Error('our endpoint is down');
      if (method === 'getBlockHeight') return 100;
      if (method === 'sendTransaction') return 'sig';
      throw new Error(`unexpected Solana RPC ${method}`);
    };
    const own = process.env.RPC_URLS_SOLANA;
    try {
      for (const unset of [false, true]) {
        if (unset) delete process.env.RPC_URLS_SOLANA;
        sol.length = 0;
        const { rows: [s] } = await db.query(
          `INSERT INTO referral_withdrawals (account_id, asset, to_address, amount_usd, message, status, tx_hash, raw_tx, last_valid_block_height, sent_at)
           VALUES ($1, 'sol', 'So1ana1111111111111111111111111111111111111', 10, 'x', 'sending', $2, 'AAAA', 200, now() - interval '31 minutes') RETURNING *`, [R.id, `sig${unset}`]);
        await payouts.confirm(s);
        const { rows: [after] } = await db.query('SELECT * FROM referral_withdrawals WHERE id = $1', [s.id]);
        assert.strictEqual(after.status, 'sending', `neither paid nor failed (no endpoint: ${unset})`);
        assert.ok(after.stuck_at, `marked stuck (no endpoint: ${unset})`);
        assert.ok(sol.some(c => c.method === 'sendTransaction'), `broadcast again (no endpoint: ${unset})`);
        assert.strictEqual(sol.some(c => c.method === 'getSignatureStatuses'), !unset, 'its status read only on our own endpoint');
      }
    } finally { process.env.RPC_URLS_SOLANA = own; rpc.solanaRpc = before; }
    await fresh();
  });

  await t.test('PO-4 (Info, fixed) a pause made while a pass runs stops the rest of its payouts', async () => {
    for (let i = 0; i < 3; i++) await queuedWithdrawal();
    let signed = 0;
    onSign = async () => { if (++signed === 1) await services.set('referral_payouts', 'paused', { wallet: ADMIN, reason: 'something looks wrong' }); };
    try { await payouts.tick(); } finally { onSign = null; }
    assert.strictEqual(signed, 1, 'only the payout being signed when the pause came was signed');
    assert.strictEqual(await onItsWayUsd(), 30);
    await services.set('referral_payouts', 'on', { wallet: ADMIN, reason: 'test cleanup' });
    await fresh();
  });

  await t.test('PO-5 (Info, fixed) a block that can\'t be read stops the payout, rather than counting as none', async () => {
    const q = await queuedWithdrawal();
    const read = settings.read;
    settings.read = async k => { if (String(k).startsWith('blocked:')) throw new Error('database read failed'); return read(k); };
    try { await payouts.tick(); } finally { settings.read = read; }
    const { rows: [row] } = await db.query('SELECT status, status_detail, raw_tx FROM referral_withdrawals WHERE id = $1', [q.id]);
    assert.deepStrictEqual([row.status, row.raw_tx], ['queued', null], 'nothing signed');
    assert.match(row.status_detail, /database read failed/);
    await payouts.tick();
    assert.strictEqual((await db.query('SELECT status FROM referral_withdrawals WHERE id = $1', [q.id])).rows[0].status, 'queued', 'waits for its retry time');
    await fresh();
  });
});
