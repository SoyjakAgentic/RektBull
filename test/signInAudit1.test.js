/**
 * Sign-in audit SI-1: a session signed in by a wallet keeps working after that wallet is unlinked from the account, and
 * still counts as "a signature from one of the account's wallets in the last 15 minutes" for linking (middleware/auth.js
 * requireFreshSignIn checks only `sat`, never that `sw` is still one of the account's wallets).
 *
 * Scenario: the owner's EVM wallet E is compromised. The attacker signs in with E (a fresh token). The owner signs in
 * with their Solana wallet S and unlinks E, the documented remedy. The attacker's E token still works, and is still
 * "fresh": it links the attacker's own EVM wallet Y into the now-empty slot, then Y signs in and unlinks S. The account
 * (its referral cash, its settings) is now the attacker's alone; the owner's S sign-in makes a new, empty account.
 *
 * Each assertion states the SAFE expectation, so this test failed before the fix (it was the audit's proof) and passes with it.
 *
 *   TEST_DATABASE_URL=postgres://rb:rb@localhost:5432/rektbull_signaudit node --test --test-concurrency=1 test/signInAudit1.test.js
 */
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const http = require('http');

const DB = process.env.TEST_DATABASE_URL;
Object.assign(process.env, { JWT_SECRET: 'test-secret', DATABASE_URL: DB || '' });

const { ethers } = require('ethers');
const jwt = require('jsonwebtoken');

test("SI-1: a session from a wallet since unlinked is refused, so it can't link a wallet or keep the account", { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  const { encode: b58encode } = require('../src/lib/base58');
  const { fromSeed } = require('../src/trade/solanaExecutor');
  // No network: any RPC call fails (plain-key signatures need none).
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
  const evmKey = () => { const w = ethers.Wallet.createRandom(); return { kind: 'evm', address: w.address, sign: m => w.signMessage(m) }; };
  const signIn = async k => {
    const n = await call('POST', '/v1/auth/nonce', null, { address: k.address, kind: k.kind, chain_id: 1 });
    const v = await call('POST', '/v1/auth/verify', null, { challenge_id: n.body.challenge_id, signature: await k.sign(n.body.message) });
    assert.strictEqual(v.status, 200, JSON.stringify(v.body));
    return v.body;
  };
  const link = async (token, k) => {
    const n = await call('POST', '/v1/auth/link/nonce', token, { address: k.address, kind: k.kind, chain_id: 1 });
    if (n.status !== 200) return n;
    return call('POST', '/v1/auth/link/verify', token, { challenge_id: n.body.challenge_id, signature: await k.sign(n.body.message) });
  };

  // The owner: EVM wallet E (signs in first, making the account), Solana wallet S linked to it.
  const E = evmKey(); const S = solKey();
  const first = await signIn(E);
  const accountId = first.account.id;
  assert.strictEqual((await link(first.token, S)).status, 200);

  // E's key leaks. The attacker signs in with E: a fresh session on the owner's account.
  const attackerE = (await signIn(E)).token;
  assert.strictEqual(jwt.decode(attackerE).sw, E.address.toLowerCase());

  // The owner signs in with S and unlinks E (no automatic trading is on, so nothing to confirm).
  const ownerS = (await signIn(S)).token;
  const unlinked = await call('POST', '/v1/auth/unlink', ownerS, { kind: 'evm' });
  assert.strictEqual(unlinked.status, 200, JSON.stringify(unlinked.body));
  assert.strictEqual(unlinked.body.account.wallet, null, 'E is no longer the account\'s');
  // E's own sign-in now lands in a new account, as designed...
  assert.notStrictEqual((await signIn(E)).account.id, accountId);

  // ...but the session E signed before the unlink is still a session on the owner's account.
  const me = await call('GET', '/v1/me', attackerE);
  // And it still counts as "a signature from one of the account's wallets in the last 15 minutes": it links the
  // attacker's own EVM wallet Y.
  const Y = evmKey();
  const linkedY = await link(attackerE, Y);
  // Y signs in (fresh whenever the attacker likes) and unlinks the owner's S: the account is the attacker's alone.
  const attackerY = await signIn(Y);
  const dropS = await call('POST', '/v1/auth/unlink', attackerY.token, { kind: 'solana' });
  const { rows: [acct] } = await db.query('SELECT wallet, solana_wallet FROM accounts WHERE id = $1', [accountId]);
  const ownerAgain = await signIn(S);
  const seen = {
    old_session_after_unlink: me.status === 200 ? `works (account ${me.body.account.id})` : `refused (${me.status})`,
    old_session_links_new_wallet: linkedY.status === 200 ? 'linked' : `refused (${linkedY.status})`,
    attacker_wallet_signs_in_to: attackerY.account.id === accountId ? 'the owner\'s account' : 'its own account',
    owner_solana_unlinked_by_attacker: dropS.status === 200 && acct.solana_wallet !== S.address,
    account_wallets_now: { wallet: acct.wallet, solana_wallet: acct.solana_wallet === S.address ? 'S (owner)' : acct.solana_wallet },
    owner_S_signs_in_to: ownerAgain.account.id === accountId ? 'the owner\'s account' : 'a new, empty account',
  };
  t.diagnostic(JSON.stringify(seen));
  assert.deepStrictEqual(seen, {
    old_session_after_unlink: 'refused (401)',
    old_session_links_new_wallet: 'refused (401)',
    attacker_wallet_signs_in_to: 'its own account',
    owner_solana_unlinked_by_attacker: false,
    account_wallets_now: { wallet: null, solana_wallet: 'S (owner)' },
    owner_S_signs_in_to: 'the owner\'s account',
  }, 'SAFE: a session signed by a wallet since unlinked is refused, so it can\'t link a wallet and take the account');
});
