/**
 * Sign-in audit SI-4: the wallet-link alert (referral audit F5, re-review RR-B1: "the owner gets an alert on every channel
 * when a wallet is linked") can be switched off first by the same session that links. Removing an alert channel
 * (DELETE /v1/alerts/channels/:id) or marking alerts read needs only a session, with no fresh signature and no notice to
 * the channel removed, so a stolen fresh session (or SI-1's session from an unlinked wallet) removes the owner's
 * Telegram and email channels, links its own wallet, and marks the in-app alert read. Nothing reaches the owner, and the
 * 48-hour wait before that wallet can receive referral withdrawals passes unnoticed.
 *
 * Nothing goes to Telegram or email here: the transports are stubbed, and the dispatcher isn't run.
 *
 * Each assertion states the SAFE expectation, so this test failed before the fix (it was the audit's proof) and passes with it.
 *
 *   TEST_DATABASE_URL=postgres://rb:rb@localhost:5432/rektbull_signaudit node --test --test-concurrency=1 test/signInAudit4.test.js
 */
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const http = require('http');
const { ethers } = require('ethers');

const DB = process.env.TEST_DATABASE_URL;
Object.assign(process.env, { JWT_SECRET: 'test-secret', DATABASE_URL: DB || '' });

test("SI-4: removing an alert channel tells that channel, so a session can't silence the wallet-link alert unseen", { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  const rpc = require('../src/providers/rpc');
  rpc.evmRpc = async () => { throw new Error('no RPC in this test'); };
  rpc.solanaRpc = async () => { throw new Error('no RPC in this test'); };
  const { encode: b58encode } = require('../src/lib/base58');
  const { fromSeed } = require('../src/trade/solanaExecutor');

  const server = http.createServer(require('../src/app').createApp());
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { server.close(); await db.getPool().end(); });
  const call = async (method, path, token, body) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json().catch(() => null) };
  };

  // What the removed channels are sent, straight from the removal (no delivery row: the channel is gone).
  const told = [];
  const transports = require('../src/alerts/transports');
  transports.telegram.send = async to => { told.push(`telegram:${to}`); return {}; };
  transports.email.send = async ({ to }) => { told.push(`email:${to}`); return {}; };

  // The owner signs in with their EVM wallet and has Telegram and email alerts set up.
  const owner = ethers.Wallet.createRandom();
  const n = await call('POST', '/v1/auth/nonce', null, { address: owner.address, chain_id: 1 });
  const v = await call('POST', '/v1/auth/verify', null, { challenge_id: n.body.challenge_id, signature: await owner.signMessage(n.body.message) });
  const token = v.body.token; // the attacker gets a copy of it within its first 15 minutes
  const accountId = v.body.account.id;
  await db.query(`INSERT INTO alert_channels (account_id, kind, target, label, verified_at) VALUES ($1, 'telegram', '1001', '@owner', now()), ($1, 'email', 'owner@example.test', 'owner@example.test', now())`, [accountId]);

  // The attacker removes both channels first...
  const { body: { channels } } = await call('GET', '/v1/alerts/channels', token);
  const removed = [];
  for (const c of channels) removed.push((await call('DELETE', `/v1/alerts/channels/${c.id}`, token)).status);
  // ...then links its own Solana wallet, and marks the in-app alert read.
  const seed = crypto.randomBytes(32);
  const priv = crypto.createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8' });
  const mine = fromSeed(seed).address;
  const ln = await call('POST', '/v1/auth/link/nonce', token, { address: mine, kind: 'solana' });
  const lv = await call('POST', '/v1/auth/link/verify', token, { challenge_id: ln.body.challenge_id, signature: b58encode(crypto.sign(null, Buffer.from(ln.body.message, 'utf8'), priv)) });
  assert.strictEqual(lv.status, 200, 'linked');
  const { rows: [alert] } = await db.query(`SELECT id FROM monitor_alerts WHERE account_id = $1 AND kind = 'wallet_linked'`, [accountId]);
  await call('POST', '/v1/alerts/read', token, { ids: [Number(alert.id)] });
  const { rows: [d] } = await db.query('SELECT count(*)::int AS n FROM alert_deliveries WHERE alert_id = $1', [alert.id]);
  const { rows: [inbox] } = await db.query('SELECT read_at IS NOT NULL AS read FROM monitor_alerts WHERE id = $1', [alert.id]);

  const { rows: [linkAlert] } = await db.query('SELECT severity FROM monitor_alerts WHERE id = $1', [alert.id]);

  const seen = { channels_removed_by_the_session: removed, link_alert_deliveries_queued: d.n, in_app_alert_already_read: inbox.read, removed_channels_told: told.sort() };
  t.diagnostic(JSON.stringify(seen));
  // Each removed channel is told it was removed, as it goes, so the owner sees the session at work before the link.
  assert.deepStrictEqual(seen.removed_channels_told, ['email:owner@example.test', 'telegram:1001'], `SAFE: a channel removed is told: ${JSON.stringify(seen)}`);
  // And the link alert is critical: no channel's minimum severity holds it back.
  assert.strictEqual(linkAlert.severity, 'critical');
});
