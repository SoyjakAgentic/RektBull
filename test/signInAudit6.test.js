/**
 * Sign-in audit SI-6 (Info): Solana sign-in accepts a "signature" for small-order Ed25519 public keys that no wallet holds
 * a key for. siws.signedBy verifies with Node's crypto (OpenSSL), which doesn't refuse a public key of small order, so
 * for the identity point (address 4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM) and the all-zero key (address
 * 11111111111111111111111111111111, the System Program; order 4), the fixed signature R = identity, S = 0 verifies for ANY
 * message under the identity key, and for about one message in four under the all-zero key (ask for a new challenge).
 * Anyone can sign in as those addresses, or sign a withdrawal or a link for them. Nobody holds them, so no real user is
 * impersonated: an account with one of them is shared by whoever knows this, and a SOL payout to one is lost.
 *
 * The assertion states the SAFE expectation, so this test failed before the fix (it was the audit's proof) and passes with it.
 *
 *   TEST_DATABASE_URL=postgres://rb:rb@localhost:5432/rektbull_signaudit node --test --test-concurrency=1 test/signInAudit6.test.js
 */
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');

const DB = process.env.TEST_DATABASE_URL;
Object.assign(process.env, { JWT_SECRET: 'test-secret', DATABASE_URL: DB || '' });

test("SI-6: a small-order Solana public key can't sign in, whatever the signature", { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  const b58 = require('../src/lib/base58');
  const server = http.createServer(require('../src/app').createApp());
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { server.close(); await db.getPool().end(); });
  const call = async (method, path, body) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json().catch(() => null) };
  };

  const identity = Buffer.concat([Buffer.from([1]), Buffer.alloc(31)]); // the identity point's encoding (y = 1)
  const anyMessage = b58.encode(Buffer.concat([identity, Buffer.alloc(32)])); // R = identity, S = 0
  const seen = {};
  // Through sign-in: a few challenges each (before the fix, the identity key signed in at the first, the all-zero key
  // within about four).
  for (const address of [b58.encode(identity), '11111111111111111111111111111111']) {
    let v; let tries = 0;
    do {
      const n = await call('POST', '/v1/auth/nonce', { address, kind: 'solana' });
      v = await call('POST', '/v1/auth/verify', { challenge_id: n.body.challenge_id, signature: anyMessage });
      tries++;
    } while (v.status !== 200 && tries < 6);
    seen[address] = v.status === 200 ? `signed in (account ${v.body.account.id}, challenge ${tries})` : `refused (${v.status})`;
  }
  t.diagnostic(JSON.stringify(seen));
  assert.deepStrictEqual(Object.values(seen), ['refused (401)', 'refused (401)'], 'SAFE: a signature that verifies for any message proves nothing');

  // Every small-order point (y = 0, 1, p - 1 and the two of order 8), either sign of x, and an encoding of y at or
  // above p: never a signer, for many messages.
  const siws = require('../src/auth/siws');
  const p = 2n ** 255n - 19n;
  const y8 = 2707385501144840649318225287225658788936804267575313519463743609750303402022n;
  const enc = (y, sign) => { const b = Buffer.from(y.toString(16).padStart(64, '0'), 'hex').reverse(); if (sign) b[31] |= 0x80; return b; };
  const keys = [0n, 1n, p - 1n, y8, p - y8, p, p + 1n].flatMap(y => [enc(y, false), enc(y, true)]);
  for (const key of keys) {
    assert.ok(siws.unownable(key), `${key.toString('hex')} is refused`);
    for (let i = 0; i < 16; i++) assert.strictEqual(siws.signedBy(`message ${i}`, anyMessage, b58.encode(key)), false);
  }
  // A real wallet still signs in.
  const crypto = require('crypto');
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const address = b58.encode(publicKey.export({ format: 'der', type: 'spki' }).subarray(-32));
  const n = await call('POST', '/v1/auth/nonce', { address, kind: 'solana' });
  const v = await call('POST', '/v1/auth/verify', { challenge_id: n.body.challenge_id, signature: b58.encode(crypto.sign(null, Buffer.from(n.body.message, 'utf8'), privateKey)) });
  assert.strictEqual(v.status, 200, JSON.stringify(v.body));
});
