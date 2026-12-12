/**
 * KMS integrity checks (CRC32C), on every RektBull key: the EVM keys (KmsSigner: payouts, executors, the checks key,
 * the Hyperliquid and Aster agent keys) and the Solana keys (solanaExecutor.fromKms: executor, checks key, payouts).
 * The fake KMS here answers through KMS's real wire format (helpers/kmsWire.js), so an unset field reads exactly as it
 * does in production: a signer that sends no checksum gets `verified…Crc32c: false` back, as from the real service.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { ethers } = require('ethers');
const { crc32c, matches } = require('../src/lib/crc32c');
const { KmsSigner } = require('../src/trade/kmsSigner');
const ex = require('../src/trade/solanaExecutor');
const { wire } = require('./helpers/kmsWire');

const VERSION = 'projects/p/locations/l/keyRings/r/cryptoKeys/k/cryptoKeyVersions/1';
const SPKI = Buffer.from('3056301006072a8648ce3d020106052b8104000a034200', 'hex');
const der = (r, s) => {
  const int = v => { let b = Buffer.from(ethers.toBeHex(v).slice(2), 'hex'); if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]); return Buffer.concat([Buffer.from([2, b.length]), b]); };
  const body = Buffer.concat([int(r), int(s)]);
  return Buffer.concat([Buffer.from([0x30, body.length]), body]);
};

test('CRC32C: the Castagnoli check values', () => {
  assert.equal(crc32c(Buffer.from('123456789')), 0xe3069283);
  assert.equal(crc32c(Buffer.alloc(32)), 0x8a9136aa);
  assert.equal(crc32c(Buffer.alloc(0)), 0);
  assert.ok(matches({ value: '3808858755' }, Buffer.from('123456789')), 'KMS sends 64-bit numbers as strings');
  assert.ok(matches({ value: 3808858755 }, Buffer.from('123456789')));
  assert.ok(!matches(null, Buffer.from('123456789')), 'no checksum is no match');
  assert.ok(!matches({ value: '1' }, Buffer.from('123456789')));
});

function evmKms(tamper) {
  const key = new ethers.SigningKey(ethers.hexlify(crypto.randomBytes(32)));
  const seen = [];
  const pem = '-----BEGIN PUBLIC KEY-----\n' + Buffer.concat([SPKI, Buffer.from(key.publicKey.slice(2), 'hex')]).toString('base64') + '\n-----END PUBLIC KEY-----\n';
  const client = wire({
    getPublicKey: async () => [{ pem, algorithm: 'EC_SIGN_SECP256K1_SHA256' }],
    asymmetricSign: async req => { seen.push(req); const s = key.sign(req.digest.sha256); return [{ signature: der(BigInt(s.r), BigInt(s.s)) }]; },
  }, { tamper });
  return { client, seen, address: ethers.computeAddress(key.publicKey) };
}

test('EVM KMS keys: send the digest\'s checksum, and sign only when KMS confirms it and the answer checks out', async () => {
  const { client, seen, address } = evmKms();
  const signer = new KmsSigner({ keyVersion: VERSION, client });
  assert.equal(ethers.verifyMessage('hi', await signer.signMessage('hi')), address, 'signs as the real service answers');
  const digest = ethers.getBytes(ethers.hashMessage('hi'));
  assert.equal(String(seen[0].digestCrc32c?.value), String(crc32c(digest)), 'the request carries the digest\'s CRC32C');

  // What the real client hands back when no checksum was sent: verifiedDigestCrc32c is false, not undefined.
  const bare = evmKms();
  const [res] = await bare.client.asymmetricSign({ name: VERSION, digest: { sha256: Buffer.from(digest) } });
  assert.equal(res.verifiedDigestCrc32c, false);

  const refused = async (tamper, re, what) => {
    const t = evmKms(tamper);
    await assert.rejects(new KmsSigner({ keyVersion: VERSION, client: t.client }).signMessage('hi'), re, what);
  };
  await refused({ asymmetricSign: r => ({ ...r, verifiedDigestCrc32c: false }) }, /did not confirm/, 'KMS didn\'t check the digest');
  await refused({ asymmetricSign: r => ({ ...r, signature: Buffer.concat([r.signature.subarray(0, -1), Buffer.from([r.signature.at(-1) ^ 1])]) }) }, /signatureCrc32c/, 'signature changed on the way');
  await refused({ asymmetricSign: r => ({ ...r, signatureCrc32c: { value: 1 } }) }, /signatureCrc32c/, 'wrong signature checksum');
  await refused({ asymmetricSign: r => ({ ...r, signatureCrc32c: null }) }, /signatureCrc32c/, 'no signature checksum');
  await refused({ asymmetricSign: r => ({ ...r, name: VERSION.replace(/1$/, '2') }) }, /different key version/, 'another key version');
  await refused({ asymmetricSign: r => ({ ...r, name: '' }) }, /different key version/, 'no key version named');
  await refused({ getPublicKey: r => ({ ...r, pem: r.pem.replace('A', 'B') }) }, /pemCrc32c/, 'public key changed on the way');
  await refused({ getPublicKey: r => ({ ...r, pemCrc32c: null }) }, /pemCrc32c/, 'no public key checksum');
});

function solKms(tamper) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const seen = [];
  const client = wire({
    getPublicKey: async () => [{ pem: publicKey.export({ format: 'pem', type: 'spki' }), algorithm: 'EC_SIGN_ED25519' }],
    asymmetricSign: async req => { seen.push(req); return [{ signature: crypto.sign(null, req.data, privateKey) }]; },
  }, { tamper });
  return { client, seen, publicKey };
}

test('Solana KMS keys: send the message\'s checksum, and sign only when KMS confirms it and the answer checks out', async () => {
  const { client, seen, publicKey } = solKms();
  const msg = Buffer.from('a fill');
  const kms = await ex.fromKms(VERSION, client);
  assert.ok(crypto.verify(null, msg, publicKey, await kms.sign(msg)), 'signs as the real service answers');
  assert.equal(String(seen[0].dataCrc32c?.value), String(crc32c(msg)), 'the request carries the message\'s CRC32C');

  const refused = async (tamper, re, what) => {
    const t = solKms(tamper);
    await assert.rejects((async () => (await ex.fromKms(VERSION, t.client)).sign(msg))(), re, what);
  };
  await refused({ asymmetricSign: r => ({ ...r, verifiedDataCrc32c: false }) }, /did not confirm/, 'KMS didn\'t check the message');
  await refused({ asymmetricSign: r => ({ ...r, signatureCrc32c: { value: 1 } }) }, /signatureCrc32c/, 'wrong signature checksum');
  await refused({ asymmetricSign: r => ({ ...r, name: VERSION.replace(/1$/, '2') }) }, /different key version/, 'another key version');
  await refused({ getPublicKey: r => ({ ...r, pemCrc32c: { value: 1 } }) }, /pemCrc32c/, 'public key checksum wrong');
});
