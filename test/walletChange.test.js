/**
 * Unlinking the account's EVM wallet ends the automatic trading it approved (src/auth/walletChange.js, OPEN_ITEMS 9):
 * asked first, then ended in the unlink's transaction, as a revoke ends it. Runs only when TEST_DATABASE_URL is set.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const DB = process.env.TEST_DATABASE_URL;

test('an EVM wallet change ends the automatic trading that wallet approved', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  Object.assign(process.env, { DATABASE_URL: DB, JWT_SECRET: 'test-secret' });
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  t.after(() => db.getPool().end());
  const siwe = require('../src/auth/siwe');
  const { errorHandler } = require('../src/app');

  const W = '0x' + 'ab'.repeat(20);
  const { rows: [a] } = await db.query(`INSERT INTO accounts (wallet, solana_wallet) VALUES ($1, 'So1anaWa11et111111111111111111111111111111') RETURNING id`, [W]);
  const { rows: [hl] } = await db.query(`INSERT INTO hl_auto_grants (id, account_id, wallet, agent_address, valid_until, max_trade_usd, max_day_usd, max_leverage)
    VALUES (gen_random_uuid(), $1, $2, '0xagent', now() + interval '10 days', 50, 200, 3) RETURNING id`, [a.id, W]);
  await db.query(`WITH k AS (INSERT INTO aster_agent_keys (id, account_id, key_id, status) VALUES (gen_random_uuid(), $1, 'aster-agent-' || md5(random()::text), 'granted') RETURNING id)
    INSERT INTO aster_auto_grants (id, account_id, wallet, agent_address, ip_whitelist, valid_until, max_trade_usd, max_day_usd, max_leverage, agent_key_id, terms, terms_chain_id, terms_signature)
    SELECT gen_random_uuid(), $1, $2, '0xagent', '1.2.3.4', now() + interval '10 days', 50, 200, 3, k.id, '{}', 56, '0x' FROM k`, [a.id, W]);
  await db.query(`INSERT INTO polymarket_sessions (id, account_id, signer, wallet, session_signer, valid_until, stop_at, max_order_usd, max_day_usd)
    VALUES (gen_random_uuid(), $1, $2, '0xdeposit', '0xsession', extract(epoch from now() + interval '180 days')::bigint, now() + interval '30 days', 10, 50)`, [a.id, W]);
  const { rows: [follow] } = await db.query(`INSERT INTO hl_copy_follows (id, account_id, leader, trade_usd, max_leverage, stop_loss_pct) VALUES (gen_random_uuid(), $1, '0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd', 20, 2, 10) RETURNING id`, [a.id]);
  const { rows: [pm] } = await db.query(`INSERT INTO polymarket_copy_follows (id, account_id, leader, order_usd, automatic) VALUES (gen_random_uuid(), $1, '0xefefefefefefefefefefefefefefefefefefefef', 5, true) RETURNING id`, [a.id]);
  await db.query(`INSERT INTO hl_auto_intents (id, account_id, grant_id, coin, side, source) VALUES (gen_random_uuid(), $1, $2, 'BTC', 'long', 'agent')`, [a.id, hl.id]);

  // Asked first: nothing changes, and the page is told what would end.
  const err = await siwe.unlinkWallet({ accountId: a.id, kind: 'evm' }).then(() => null, e => e);
  assert.ok(err, 'not unlinked without confirming');
  assert.deepEqual([err.status, err.code], [409, 'ends_automatic']);
  assert.match(err.message, /automatic trading on Hyperliquid, automatic trading on Aster, automatic trading on Polymarket \(its Session Key\), copying 1 trader on Hyperliquid or Aster and copying 1 Polymarket trader automatically/);
  assert.match(err.message, /stop each one on its page first/, 'says how to remove the keys on the venues too');
  assert.equal((await db.query('SELECT wallet FROM accounts WHERE id = $1', [a.id])).rows[0].wallet, W, 'still linked');
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM hl_auto_grants WHERE status = 'active'`)).rows[0].n, 1, 'nothing ended');
  // The page gets the code and the list (the error handler passes them on).
  let sent;
  errorHandler(err, { path: '/v1/auth/unlink' }, { status() { return this; }, json(b) { sent = b; } }, () => {});
  assert.deepEqual([sent.code, sent.ends.length, sent.confirm.wallet], ['ends_automatic', 5, W]);

  // The answer counts only for what the page showed (#214 review): a bare yes, another wallet, or a list that has
  // changed since is asked again, nothing ended.
  for (const answer of [true, { ...err.confirm, wallet: '0x' + 'cd'.repeat(20) }, { ...err.confirm, ends: err.confirm.ends.slice(1) }]) {
    const again = await siwe.unlinkWallet({ accountId: a.id, kind: 'evm', confirmEnds: answer }).then(() => null, e => e);
    assert.equal(again?.code, 'ends_automatic', JSON.stringify(answer));
  }
  assert.equal((await db.query('SELECT wallet FROM accounts WHERE id = $1', [a.id])).rows[0].wallet, W, 'still linked');

  // Confirmed: unlinked, and all of it ended in the same transaction.
  const out = await siwe.unlinkWallet({ accountId: a.id, kind: 'evm', confirmEnds: err.confirm });
  assert.equal(out.account.wallet, null);
  assert.deepEqual(out.ended, { hyperliquid: 1, aster: 1, polymarket: 1, follows: 1, polymarket_automatic_copies: 1, gmx: 0, gmx_automatic_copies: 0 });
  const one = async sql => (await db.query(sql, [a.id])).rows[0];
  assert.equal((await one(`SELECT status FROM hl_auto_grants WHERE account_id = $1`)).status, 'revoked');
  assert.equal((await one(`SELECT status FROM aster_auto_grants WHERE account_id = $1`)).status, 'revoked');
  assert.equal((await one(`SELECT status FROM polymarket_sessions WHERE account_id = $1`)).status, 'revoked');
  assert.match((await one(`SELECT status, error FROM hl_auto_intents WHERE account_id = $1`)).error, /EVM wallet was unlinked/, 'a queued order is cancelled, unsent');
  assert.deepEqual(Object.values(await db.query(`SELECT status, stop_reason FROM hl_copy_follows WHERE id = $1`, [follow.id]).then(r => r.rows[0])), ['stopped', 'Your EVM wallet was unlinked from the account.']);
  const p = (await db.query(`SELECT status, automatic FROM polymarket_copy_follows WHERE id = $1`, [pm.id])).rows[0];
  assert.deepEqual([p.status, p.automatic], ['active', false], 'the Polymarket follow stays, copying by hand only');

  // An approval being recorded while the unlink commits waits for it, then finds the wallet gone and records nothing
  // (#214 review): every grant and Session Key writer checks this in its own transaction.
  const walletChange = require('../src/auth/walletChange');
  await db.query(`UPDATE accounts SET wallet = $2 WHERE id = $1`, [a.id, W]);
  assert.equal(await db.tx(c => walletChange.stillLinked(c, a.id, W)), true);
  assert.equal(await db.tx(c => walletChange.stillLinked(c, a.id, '0x' + 'cd'.repeat(20))), false, 'another wallet');
  let release; const held = new Promise(r => { release = r; });
  const unlinking = db.tx(async c => {
    await c.query('SELECT id FROM accounts WHERE id = $1 FOR UPDATE', [a.id]);
    await c.query('UPDATE accounts SET wallet = NULL WHERE id = $1', [a.id]);
    await held;
  });
  await new Promise(r => setTimeout(r, 100));
  let answered = null;
  const recording = db.tx(c => walletChange.stillLinked(c, a.id, W)).then(v => { answered = v; });
  await new Promise(r => setTimeout(r, 200));
  assert.equal(answered, null, 'waits for the unlink');
  release(); await unlinking; await recording;
  assert.equal(answered, false, 'then sees the wallet gone');
  for (const f of ['hyperliquid/auto.js', 'aster/auto.js', 'polymarket/auto.js']) {
    assert.match(require('fs').readFileSync(require('path').join(__dirname, '..', 'src', f), 'utf8'), /walletChange\.stillLinked\(/, f);
  }

  // Nothing on: unlinked at once, with nothing to confirm; a Solana unlink never asks.
  await db.query(`UPDATE accounts SET wallet = $2 WHERE id = $1`, [a.id, W]);
  const plain = await siwe.unlinkWallet({ accountId: a.id, kind: 'evm' });
  assert.deepEqual([plain.account.wallet, plain.ended], [null, undefined]);
  await db.query(`UPDATE accounts SET wallet = $2 WHERE id = $1`, [a.id, W]);
  await db.query(`INSERT INTO hl_auto_grants (id, account_id, wallet, agent_address, valid_until, max_trade_usd, max_day_usd, max_leverage)
    VALUES (gen_random_uuid(), $1, $2, '0xagent2', now() + interval '10 days', 50, 200, 3)`, [a.id, W]);
  const sol = await siwe.unlinkWallet({ accountId: a.id, kind: 'solana' });
  assert.equal(sol.account.solana_wallet, null);
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM hl_auto_grants WHERE status = 'active'`)).rows[0].n, 1, 'the EVM wallet\'s grant stays on');
});
