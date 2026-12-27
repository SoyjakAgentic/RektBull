/**
 * A paused Trade desk ("trade": stops Buys) refuses approving a buy proposed before the pause, as it refuses proposing
 * one: approving re-runs prepare() (a fresh quote, fresh wallet calls), so it must not build a buy from a provider the
 * pause shuts out (audit TD-4). Approving a sale stays open: exits are never blocked. Needs TEST_DATABASE_URL.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB = process.env.TEST_DATABASE_URL;
Object.assign(process.env, { JWT_SECRET: 'test-secret', TRADING_ENABLED: 'true', ...(DB ? { DATABASE_URL: DB } : {}) });

const WALLET = '0x' + '11'.repeat(20);
const TOKEN = '0x' + '7a'.repeat(20);

test('TD-4: a paused Trade desk refuses approving a buy, as it refuses proposing one', { skip: !DB && 'set TEST_DATABASE_URL' }, async t => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  t.after(() => db.getPool().end());
  const proposals = require('../src/trade/proposals');
  const reached = [];
  const realApprove = proposals.approve;
  proposals.approve = async (account, id) => { reached.push(id); return { id, status: 'approved', calls: { calls: [{ step: 'swap' }] } }; };
  t.after(() => { proposals.approve = realApprove; });

  const server = require('../src/app').createApp().listen(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const { rows: [acct] } = await db.query('INSERT INTO accounts (wallet) VALUES ($1) RETURNING id, wallet', [WALLET]);
  const auth = { 'content-type': 'application/json', authorization: `Bearer ${require('../src/auth/siwe').issueToken(acct)}` };
  const post = (p, body = {}) => fetch(base + p, { method: 'POST', headers: auth, body: JSON.stringify(body) });

  // A buy proposed a minute before the pause (as proposals.propose stores it).
  const id = crypto.randomUUID();
  await db.query(`INSERT INTO trade_proposals (id, account_id, wallet, chain, side, token, base, amount_usd, plan, created_at)
    VALUES ($1, $2, $3, 'base', 'buy', $4, 'USDC', 100, '{}', now() - interval '1 minute')`, [id, acct.id, WALLET, TOKEN]);

  await require('../src/admin/services').set('trade', 'paused', { wallet: '0xtest', reason: 'a provider is compromised' });

  // Control: proposing a buy is refused by the pause.
  const proposed = await post('/v1/trading/proposals', { chain: 'base', side: 'buy', token: TOKEN, amount_usd: 100 });
  assert.equal(proposed.status, 503, 'control: proposing a buy while paused');

  const approved = await post(`/v1/trading/proposals/${id}/approve`);
  assert.equal(approved.status, 503, `approving a buy while the Trade desk is paused answered ${approved.status}${reached.length ? ' and reached proposals.approve (fresh quote and wallet calls)' : ''}`);
  assert.equal(reached.length, 0);

  // A sale proposed before the pause is still approved: pausing never blocks exits.
  const sale = crypto.randomUUID();
  await db.query(`INSERT INTO trade_proposals (id, account_id, wallet, chain, side, token, base, sell_fraction, plan, created_at)
    VALUES ($1, $2, $3, 'base', 'sell', $4, 'USDC', 1, '{}', now() - interval '1 minute')`, [sale, acct.id, WALLET, TOKEN]);
  assert.equal((await post(`/v1/trading/proposals/${sale}/approve`)).status, 200, 'a sale\'s approval stays open');
  assert.deepEqual(reached, [sale]);

  // And proposals.approve refuses a buy itself, for any caller but the route.
  proposals.approve = realApprove;
  await assert.rejects(realApprove(acct, id), err => err.status === 503 || /paused/.test(err.message));
});
