/**
 * Sign-in audit SI-5: deleting the account's data (POST /v1/me/delete, privacy/myData.js deleteMine) is refused while a
 * trade permission, a Hyperliquid, Aster or GMX grant, a Polymarket Session Key or an open order is on, "so no
 * permission is left running" (OPEN_ITEMS 10), but not while an automatic-trading budget is open: a Solana sniper budget
 * (sol_budgets), a BNB Chain/Base meme budget (meme_budgets) or a DEX copy budget (dex_budgets). The deletion goes
 * ahead, removes the account's alert channels, and the budget keeps buying (trade/sniper.js and trade/memeBudgets.js
 * select every open budget) with its trade and exit alerts going to no channel.
 *
 * Each assertion states the SAFE expectation, so this test failed before the fix (it was the audit's proof) and passes with it.
 *
 *   TEST_DATABASE_URL=postgres://rb:rb@localhost:5432/rektbull_signaudit node --test --test-concurrency=1 test/signInAudit5.test.js
 */
const test = require('node:test');
const assert = require('node:assert');

const DB = process.env.TEST_DATABASE_URL;
Object.assign(process.env, { JWT_SECRET: 'test-secret', DATABASE_URL: DB || '' });

test('SI-5: deleting data is refused while an automatic-trading budget is open', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  t.after(() => db.getPool().end());
  const myData = require('../src/privacy/myData');

  const SOL = 'So1anaWa11et111111111111111111111111111111';
  const mk = async () => (await db.query(`INSERT INTO accounts (wallet, solana_wallet) VALUES ('0x' || substr(md5(random()::text) || md5(random()::text), 1, 40), NULL) RETURNING id, wallet`)).rows[0];
  const budgets = {
    sol_budgets: async a => db.query(`INSERT INTO sol_budgets (account_id, owner, address, program, nonce, executor, per_trade, period_max, period_secs, max_buys, total_max, max_mcap, max_loss_bps, valid_until, state, confirmed_at)
      VALUES ($1, $2, $3, 'Prog111', 1, 'Exec111', 1000000, 5000000, 86400, 5, 10000000, 1000000000, 5000, now() + interval '10 days', 'open', now())`, [a.id, SOL, `Budget${a.id}`]),
    meme_budgets: async a => db.query(`INSERT INTO meme_budgets (account_id, chain, contract, owner, executor, quote, quote_symbol, kind, per_trade, period_max, period_secs, max_buys, total_max, max_mcap, max_loss_bps, valid_until, state, confirmed_at)
      VALUES ($1, 'base', '0x' || repeat('11', 20), $2, '0x' || repeat('22', 20), '0x' || repeat('33', 20), 'WETH', 'snipe', 1, 5, 86400, 5, 10, 1000000, 5000, now() + interval '10 days', 'open', now())`, [a.id, a.wallet]),
    dex_budgets: async a => db.query(`INSERT INTO dex_budgets (account_id, chain, contract, owner, executor, checker, quote, quote_symbol, quote_decimals, per_trade, period_max, period_secs, max_buys, total_max, max_mcap, min_liquidity, max_impact_bps, max_loss_bps, valid_until, state)
      VALUES ($1, 'base', '0x' || repeat('11', 20), $2, '0x' || repeat('22', 20), '0x' || repeat('44', 20), '0x' || repeat('33', 20), 'USDC', 6, 1, 5, 86400, 5, 10, 1000000, 1, 500, 5000, now() + interval '10 days', 'open')`, [a.id, a.wallet]),
  };

  const seen = {};
  for (const [table, open] of Object.entries(budgets)) {
    const a = await mk();
    await open(a);
    await db.query(`INSERT INTO alert_channels (account_id, kind, target, verified_at) VALUES ($1, 'telegram', $2, now())`, [a.id, String(5000 + Number(a.id))]);
    const out = await myData.deleteMine({ id: a.id }, { confirm: 'DELETE' }).then(r => `deleted (${r.removed.alert_channels} alert channel removed)`, e => `refused (${e.status})`);
    const { rows: [b] } = await db.query(`SELECT state FROM ${table} WHERE account_id = $1`, [a.id]);
    seen[table] = `${out}; budget still ${b.state}`;
  }
  t.diagnostic(JSON.stringify(seen));
  assert.deepStrictEqual(seen, {
    sol_budgets: 'refused (409); budget still open',
    meme_budgets: 'refused (409); budget still open',
    dex_budgets: 'refused (409); budget still open',
  }, 'SAFE: deleting data is refused while a budget RektBull trades automatically is open, as for every other permission');
});
