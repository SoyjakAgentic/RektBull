/**
 * Sign-in audit SI-2: blocking a wallet in the admin panel doesn't stop a session whose token was issued before that
 * wallet was linked. optionalAuth (middleware/auth.js) checks the block only against the wallets named in the token
 * (`wallet`, `sol`), not the account's wallets as they are now, while sign-in (siwe.verifyChallenge) and payouts
 * (rewards/payouts.js) treat a block on either of an account's wallets as blocking the account. admin/accounts.js says
 * "A blocked wallet can't sign in, and its existing sessions stop working within a minute."
 *
 * Scenario: an account signs in with its Solana wallet S (token T1: `sol` only), then links EVM wallet E. The owner
 * blocks E. A new sign-in with S is refused, and a token naming E is refused, but T1 keeps working for up to 7 days,
 * including the EVM routes, which read E from the database (requireEvmWallet) and act on the blocked wallet
 * (here GET /v1/hyperliquid/telegram, a database-only route behind requireEvmWallet).
 *
 * Each assertion states the SAFE expectation, so this test failed before the fix (it was the audit's proof) and passes with it.
 *
 *   TEST_DATABASE_URL=postgres://rb:rb@localhost:5432/rektbull_signaudit node --test --test-concurrency=1 test/signInAudit2.test.js
 */
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const http = require('http');
const { ethers } = require('ethers');

const DB = process.env.TEST_DATABASE_URL;
const ADMIN = ethers.Wallet.createRandom();
Object.assign(process.env, { JWT_SECRET: 'test-secret', DATABASE_URL: DB || '', ADMIN_WALLETS: ADMIN.address.toLowerCase() });

test('SI-2: a block signs out every session of the account, even one issued before the blocked wallet was linked', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  const { encode: b58encode } = require('../src/lib/base58');
  const { fromSeed } = require('../src/trade/solanaExecutor');
  // No network: any RPC call fails.
  const rpc = require('../src/providers/rpc');
  rpc.evmRpc = async () => { throw new Error('no RPC in this test'); };
  rpc.solanaRpc = async () => { throw new Error('no RPC in this test'); };

  const server = http.createServer(require('../src/app').createApp());
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { server.close(); await db.getPool().end(); });
  const call = async (method, path, token, body) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const solKey = () => {
    const seed = crypto.randomBytes(32);
    const priv = crypto.createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8' });
    return { kind: 'solana', address: fromSeed(seed).address, sign: async m => b58encode(crypto.sign(null, Buffer.from(m, 'utf8'), priv)) };
  };
  const evmKey = (w = ethers.Wallet.createRandom()) => ({ kind: 'evm', address: w.address, sign: m => w.signMessage(m) });
  const signIn = async k => {
    const n = await call('POST', '/v1/auth/nonce', null, { address: k.address, kind: k.kind, chain_id: 1 });
    return call('POST', '/v1/auth/verify', null, { challenge_id: n.body.challenge_id, signature: await k.sign(n.body.message) });
  };
  const link = async (token, k) => {
    const n = await call('POST', '/v1/auth/link/nonce', token, { address: k.address, kind: k.kind, chain_id: 1 });
    return call('POST', '/v1/auth/link/verify', token, { challenge_id: n.body.challenge_id, signature: await k.sign(n.body.message) });
  };

  const S = solKey(); const E = evmKey();
  const t1 = (await signIn(S)).body.token; // names only S
  const linked = await link(t1, E);
  assert.strictEqual(linked.status, 200);
  const t2 = linked.body.token; // names E and S

  // The owner blocks E (a fresh admin sign-in, as the panel needs).
  const admin = (await signIn(evmKey(ADMIN))).body.token;
  const blocked = await call('PUT', `/v1/admin/accounts/${E.address.toLowerCase()}/blocked`, admin, { blocked: true, reason: 'abuse' });
  assert.strictEqual(blocked.status, 200, JSON.stringify(blocked.body));

  // What the code already does: a token naming E is signed out, and the account can't sign in with S.
  assert.strictEqual((await call('GET', '/v1/me', t2)).status, 401, 'a token naming E is signed out');
  assert.strictEqual((await signIn(S)).status, 403, 'S can\'t sign in: a block on either wallet blocks the account');

  // The gap: T1, issued before E was linked, still works, on EVM routes too (they act on E, read from the database).
  const me = await call('GET', '/v1/me', t1);
  const evmRoute = await call('GET', '/v1/hyperliquid/telegram', t1);
  t.diagnostic(JSON.stringify({ me: me.status, me_wallet: me.body?.account?.wallet, evm_route: evmRoute.status }));
  assert.deepStrictEqual({ me: me.status, evm_route: evmRoute.status }, { me: 401, evm_route: 401 },
    `SAFE: every session on an account with a blocked wallet stops (T1 reached the account as wallet ${me.body?.account?.wallet})`);
});
