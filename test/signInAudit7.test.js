/**
 * Sign-in audit SI-7 (Info): unlinking the EVM wallet doesn't ask about, or end, automatic GMX trading. walletChange.whatEnds
 * and walletChange.end (auth/walletChange.js) cover Hyperliquid, Aster, the Polymarket Session Key and the Hyperliquid,
 * Aster and Polymarket follows, but not gmx_auto_grants or automatic gmx_copy_follows. GMX protects itself at use: its
 * next send sees the account's wallet changed, ends the grant and fails the queued row (gmx/auto.js execute), a pending
 * stop-loss included, and copies are skipped (queueSignals). So nothing is signed for the old wallet, but the unlink
 * dialog doesn't say GMX automatic trading (and its stop-losses) ends, which the page promises for the rest.
 *
 * The assertion states the SAFE expectation, so this test failed before the fix (it was the audit's proof) and passes with it.
 *
 *   TEST_DATABASE_URL=postgres://rb:rb@localhost:5432/rektbull_signaudit node --test --test-concurrency=1 test/signInAudit7.test.js
 */
const test = require('node:test');
const assert = require('node:assert');

const DB = process.env.TEST_DATABASE_URL;
Object.assign(process.env, { JWT_SECRET: 'test-secret', DATABASE_URL: DB || '' });

test('SI-7: unlinking the EVM wallet names, and ends, automatic GMX trading', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  t.after(() => db.getPool().end());
  const siwe = require('../src/auth/siwe');

  const W = '0x' + 'ab'.repeat(20);
  const { rows: [a] } = await db.query(`INSERT INTO accounts (wallet, solana_wallet) VALUES ($1, 'So1anaWa11et111111111111111111111111111111') RETURNING id`, [W]);
  await db.query(`INSERT INTO gmx_auto_grants (id, account_id, wallet, key_id, valid_until, max_trade_usd, max_day_usd, max_leverage, max_count, float_wei, top_up_wei, status)
    VALUES (gen_random_uuid(), $1, $2, 'gmx-sub-' || md5('k'), now() + interval '20 days', 100, 500, 5, 100, 0, 0, 'active')`, [a.id, W]);
  await db.query(`INSERT INTO gmx_copy_follows (id, account_id, leader, collateral_usdc, max_leverage, automatic) VALUES (gen_random_uuid(), $1, $2, 50, 3, true)`, [a.id, '0x' + 'cd'.repeat(20)]);

  const out = await siwe.unlinkWallet({ accountId: a.id, kind: 'evm' }).then(r => ({ unlinked: true, ended: r.ended || null }), e => ({ unlinked: false, code: e.code, ends: e.ends }));
  const { rows: [g] } = await db.query('SELECT status FROM gmx_auto_grants WHERE account_id = $1', [a.id]);
  t.diagnostic(JSON.stringify({ ...out, gmx_grant_after: g.status }));
  assert.ok(!out.unlinked && out.code === 'ends_automatic' && out.ends.some(e => /GMX/.test(e)),
    `SAFE: the unlink asks first, naming automatic GMX trading (got ${JSON.stringify(out)}; GMX grant now ${g.status})`);
});
