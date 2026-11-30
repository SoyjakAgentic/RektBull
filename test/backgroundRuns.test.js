/**
 * Paid runs that take minutes, on the worker (payments/backgroundRuns.js), against a real Postgres: an x402 payment
 * is verified when queued and settled only after the run succeeds (never when it fails, or when settling fails); a
 * free run's daily count is given back when it fails; a run a restart left half-done is failed and given back; and a
 * run paid without an account is read back by whoever holds its id. Runs only when TEST_DATABASE_URL is set.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');

const DB = process.env.TEST_DATABASE_URL;

test('background runs: settled only after success, given back on failure', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  Object.assign(process.env, {
    DATABASE_URL: DB, JWT_SECRET: 'test-secret', PUBLIC_URL: 'https://rektbull.test', NEW_WALLET_CHECK_CHAINS: '',
    X402_PAY_TO: '0x' + '99'.repeat(20), CDP_API_KEY_ID: 'id', CDP_API_KEY_SECRET: 'secret',
  });
  for (const k of Object.keys(require.cache)) if (k.includes('/src/')) delete require.cache[k];
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  t.after(() => db.getPool().end());

  // x402 through stand-ins: what was verified, and what was settled.
  const x402 = require('../src/payments/x402');
  const settled = [];
  let settleFails = false;
  x402.accept = async (header, reqs) => ({ payer: '0x' + 'aa'.repeat(20), settle: () => x402.settle(header, reqs) });
  x402.settle = async (header, reqs) => {
    if (settleFails) throw new Error('authorization expired');
    settled.push({ header, timeout: reqs.maxTimeoutSeconds, resource: reqs.resource });
    return { txHash: '0x' + 'f'.repeat(64), header: 'ok' };
  };
  // The audit's runner as a stand-in: it succeeds, or fails with a message of its own.
  const bg = require('../src/payments/backgroundRuns');
  let outcome = 'ok';
  bg.RUNNERS.contract_audit = async input => {
    if (outcome === 'fail') throw Object.assign(new Error('The contract wasn\'t found on this chain.'), { status: 404 });
    if (outcome === 'crash') throw new Error('TypeError: x is undefined');
    return { reviewed: input.address };
  };

  const server = http.createServer(require('../src/app').createApp()).listen(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const ADDR = '0x' + '6'.repeat(40);
  const post = headers => fetch(base + '/v1/contracts/audit', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ chain: 'base', address: ADDR }) });
  const read = async id => (await fetch(`${base}/v1/runs/${id}`)).json();

  /* ── x402, no account: verified and queued; settled after the run succeeds; read back by its id ── */
  let r = await post({ 'x-payment': 'signed-authorization' });
  assert.equal(r.status, 202);
  const a = await r.json();
  assert.equal(a.run.paid_with, 'x402');
  assert.match(a.message, /settled only if it succeeds/);
  assert.equal(settled.length, 0, 'nothing settled before the run');
  const { rows: [kept] } = await db.query('SELECT x402_payment, undo FROM runs WHERE id = $1', [a.run.id]);
  assert.equal(kept.x402_payment, 'signed-authorization');
  assert.equal(kept.undo.requirements.maxTimeoutSeconds, 900, 'a window long enough to settle after a run of minutes');
  assert.equal(kept.undo.requirements.resource, 'https://rektbull.test/v1/contracts/audit', 'under PUBLIC_URL, not the request\'s own host');
  await bg.tick();
  const done = await read(a.run.id);
  assert.deepEqual([done.status, done.reviewed, done.run.paid_with], ['succeeded', ADDR, 'x402']);
  assert.equal(settled.length, 1);
  const { rows: [after] } = await db.query('SELECT status, x402_tx, x402_payment FROM runs WHERE id = $1', [a.run.id]);
  assert.deepEqual([after.status, after.x402_tx, after.x402_payment], ['succeeded', '0x' + 'f'.repeat(64), null], 'the authorization isn\'t kept after it\'s used');

  /* ── x402, the run fails: never settled; its own words, not an internal error ── */
  outcome = 'fail';
  const b = await (await post({ 'x-payment': 'auth-2' })).json();
  await bg.tick();
  const failed = await read(b.run.id);
  assert.deepEqual([failed.status, failed.error.status, failed.error.message], ['failed', 404, 'The contract wasn\'t found on this chain.']);
  assert.equal(settled.length, 1, 'not settled');
  outcome = 'crash';
  const c = await (await post({ 'x-payment': 'auth-3' })).json();
  await bg.tick();
  assert.equal((await read(c.run.id)).error.message, 'Something went wrong on our side.', 'an internal error isn\'t shown');

  /* ── x402, settling fails (the authorization expired): failed, result withheld ── */
  outcome = 'ok'; settleFails = true;
  const d = await (await post({ 'x-payment': 'auth-4' })).json();
  await bg.tick();
  const unsettled = await read(d.run.id);
  assert.equal(unsettled.status, 'failed');
  assert.match(unsettled.error.message, /could not be settled: authorization expired\. Nothing was charged/);
  assert.equal(unsettled.reviewed, undefined, 'no result without payment');
  settleFails = false;

  /* ── free (an admin set the price to $0): a failed run gives the day's count back ── */
  await require('../src/admin/settings').set('price:contract_audit', { price_cents: 0 }, { wallet: '0xadmin', action: 'price', reason: 'launch week' });
  await require('../src/admin/settings').reload();
  const { rows: [acct] } = await db.query('INSERT INTO accounts (wallet) VALUES ($1) RETURNING id, wallet', ['0x' + 'ab'.repeat(20)]);
  const token = require('../src/auth/siwe').issueToken(acct);
  const count = async () => (await db.query(`SELECT COALESCE(sum(count), 0)::int AS n FROM free_usage WHERE product = 'contract_audit:free'`)).rows[0].n;
  outcome = 'fail';
  const e = await (await post({ authorization: `Bearer ${token}` })).json();
  assert.equal(e.run.paid_with, 'free');
  assert.equal(await count(), 2, 'the account\'s and the address\'s day');
  await bg.tick();
  assert.equal(await count(), 0, 'both given back');
  assert.equal((await fetch(`${base}/v1/runs/${e.run.id}`)).status, 404, 'an account\'s run isn\'t read without it');

  /* ── a run a restart left half-done: failed and given back after STALE_MINUTES ── */
  outcome = 'ok';
  const f = await (await post({ authorization: `Bearer ${token}` })).json();
  await db.query(`UPDATE runs SET status = 'running', started_at = now() - interval '1 hour' WHERE id = $1`, [f.run.id]);
  await bg.tick();
  const stale = await (await fetch(`${base}/v1/runs/${f.run.id}`, { headers: { authorization: `Bearer ${token}` } })).json();
  assert.equal(stale.status, 'failed');
  assert.match(stale.error.message, /stopped part-way/);
  assert.equal(await count(), 0, 'given back');

  /* ── unknown and malformed ids ── */
  assert.equal((await fetch(`${base}/v1/runs/00000000-0000-4000-8000-000000000000`)).status, 404);
  assert.equal((await fetch(`${base}/v1/runs/nope`)).status, 404);
});
