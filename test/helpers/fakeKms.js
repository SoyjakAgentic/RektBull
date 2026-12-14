/**
 * A stand-in for Google Cloud KMS's KeyManagementServiceClient, for the Hyperliquid agent keys (agentKeys.js): keys made
 * on request, each a real secp256k1 key held here, signing with DER signatures as KMS does, so KmsSigner's own parsing
 * runs; and the signing service's wrap key (signer/keystore.js), sealing with AES-GCM bound to the data it's given. It records every call and every signature, and can be told to make a key that looks imported or still pending.
 * Its public keys and signatures go through KMS's real wire format and integrity fields (kmsWire.js).
 */
const crypto = require('crypto');
const { ethers } = require('ethers');
const { wire } = require('./kmsWire');

const RING = 'projects/rektbull-test/locations/us-central1/keyRings/hl-agents';
// The signing service's wrap key (signer/keystore.js), on a ring of its own.
const WRAP_KEY = 'projects/rektbull-test/locations/us-central1/keyRings/signer/cryptoKeys/agent-wrap';
const SPKI = Buffer.from('3056301006072a8648ce3d020106052b8104000a034200', 'hex'); // SubjectPublicKeyInfo, secp256k1

const derInt = n => {
  let b = Buffer.from(ethers.toBeHex(n).slice(2), 'hex');
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
  return Buffer.concat([Buffer.from([0x02, b.length]), b]);
};
const der = (r, s) => { const body = Buffer.concat([derInt(r), derInt(s)]); return Buffer.concat([Buffer.from([0x30, body.length]), body]); };

function fakeKms({ pendingReads = 0, imported = false, protectionLevel = 'HSM', wrapProtection = 'HSM', tamper } = {}) {
  const keys = new Map(); // version name → { wallet, state, pending, importJob, protectionLevel, labels }
  const secret = crypto.randomBytes(32); // the wrap key's own key, never outside this stand-in
  const k = {
    calls: [], signs: new Map(), keys,
    // The wrap key: its state (ENABLED, or DISABLED to stop every sealed key), whether the caller may use it, and each
    // Encrypt and Decrypt it answered (successful ones only, as counted by the audit's log filter).
    wrap: { state: 'ENABLED', denied: false, encrypts: 0, decrypts: 0 },
    async encrypt({ name, plaintext, additionalAuthenticatedData }) {
      if (name !== WRAP_KEY) throw Object.assign(new Error('not found'), { code: 5 });
      if (k.wrap.denied) throw Object.assign(new Error('permission denied'), { code: 7 });
      if (k.wrap.state !== 'ENABLED') throw Object.assign(new Error(`the primary version is ${k.wrap.state}`), { code: 9 });
      const iv = crypto.randomBytes(12);
      const c = crypto.createCipheriv('aes-256-gcm', secret, iv);
      c.setAAD(Buffer.from(additionalAuthenticatedData || []));
      const body = Buffer.concat([c.update(Buffer.from(plaintext)), c.final()]);
      k.wrap.encrypts++;
      return [{ name: `${WRAP_KEY}/cryptoKeyVersions/1`, ciphertext: Buffer.concat([iv, c.getAuthTag(), body]), protectionLevel: wrapProtection }];
    },
    async decrypt({ name, ciphertext, additionalAuthenticatedData }) {
      if (name !== WRAP_KEY) throw Object.assign(new Error('not found'), { code: 5 });
      if (k.wrap.denied) throw Object.assign(new Error('permission denied'), { code: 7 });
      if (k.wrap.state !== 'ENABLED') throw Object.assign(new Error(`the key version is ${k.wrap.state}`), { code: 9 });
      const b = Buffer.from(ciphertext);
      try {
        const d = crypto.createDecipheriv('aes-256-gcm', secret, b.subarray(0, 12));
        d.setAuthTag(b.subarray(12, 28));
        d.setAAD(Buffer.from(additionalAuthenticatedData || []));
        const plaintext = Buffer.concat([d.update(b.subarray(28)), d.final()]);
        k.wrap.decrypts++;
        return [{ plaintext, usedPrimary: true, protectionLevel: wrapProtection }];
      } catch {
        throw Object.assign(new Error('Decryption failed: the ciphertext is invalid.'), { code: 3 });
      }
    },
    async createCryptoKey({ parent, cryptoKeyId, cryptoKey }) {
      k.calls.push(['createCryptoKey', cryptoKeyId]);
      const version = `${parent}/cryptoKeys/${cryptoKeyId}/cryptoKeyVersions/1`;
      if (keys.has(version)) throw Object.assign(new Error('already exists'), { code: 6 });
      keys.set(version, {
        wallet: ethers.Wallet.createRandom(), state: 'PENDING_GENERATION', pending: pendingReads,
        importJob: imported ? `${parent}/importJobs/j1` : '', protectionLevel, labels: cryptoKey.labels,
        algorithm: cryptoKey.versionTemplate.algorithm, destroyAfter: cryptoKey.destroyScheduledDuration?.seconds,
      });
      return [{ name: `${parent}/cryptoKeys/${cryptoKeyId}` }];
    },
    async getCryptoKeyVersion({ name }) {
      const v = keys.get(name);
      if (!v) throw Object.assign(new Error('not found'), { code: 5 });
      if (v.state === 'PENDING_GENERATION') { if (v.pending > 0) v.pending--; else v.state = 'ENABLED'; }
      return [{ name, state: v.state, protectionLevel: v.protectionLevel, algorithm: v.algorithm, importJob: v.importJob }];
    },
    async getPublicKey({ name }) {
      const v = keys.get(name);
      const point = Buffer.from(v.wallet.signingKey.publicKey.slice(2), 'hex');
      const b64 = Buffer.concat([SPKI, point]).toString('base64');
      return [{ algorithm: v.algorithm, pem: `-----BEGIN PUBLIC KEY-----\n${b64}\n-----END PUBLIC KEY-----\n` }];
    },
    async asymmetricSign({ name, digest }) {
      const v = keys.get(name);
      if (!v) throw Object.assign(new Error('not found'), { code: 5 });
      if (v.state !== 'ENABLED') throw Object.assign(new Error(`key version is ${v.state}`), { code: 9 });
      k.signs.set(name, (k.signs.get(name) || 0) + 1);
      const sig = v.wallet.signingKey.sign(digest.sha256);
      return [{ name, signature: der(BigInt(sig.r), BigInt(sig.s)) }];
    },
    async updateCryptoKeyVersion({ cryptoKeyVersion }) {
      k.calls.push(['updateCryptoKeyVersion', cryptoKeyVersion.name, cryptoKeyVersion.state]);
      const v = keys.get(cryptoKeyVersion.name);
      if (!v) throw Object.assign(new Error('not found'), { code: 5 });
      v.state = cryptoKeyVersion.state;
      return [{ name: cryptoKeyVersion.name, state: v.state }];
    },
    /**
     * Whether the key with this address can sign nothing again: its HSM version disabled in KMS, or its sealed copy
     * shredded by the signing service (signer/keystore.js).
     */
    async ended(address) {
      const st = k.stateOf(address);
      if (st) return st === 'DISABLED';
      const { rows: [r] } = await require('../../src/signer/ledger').query('SELECT shredded_at, sealed FROM signer.agent_keys WHERE address = $1', [String(address).toLowerCase()]);
      if (!r) throw new Error(`no agent key ${address}`);
      return Boolean(r.shredded_at) && r.sealed === null;
    },
    /** The state of the key with this address. */
    stateOf(address) {
      for (const v of keys.values()) if (v.wallet.address.toLowerCase() === String(address).toLowerCase()) return v.state;
      return null;
    },
  };
  return wire(k, { tamper });
}

/**
 * Makes this account's agent key (the API's request, then the trade service's pass) and returns its address, as the
 * page does before the user approves it.
 */
async function agentKeyFor(account, { fundsUsd = 1000 } = {}) {
  const agentKeys = require('../../src/hyperliquid/agentKeys');
  await agentKeys.prepare(account, { fundsUsd });
  for (let i = 0; i < 5; i++) {
    await agentKeys.provision();
    const k = await agentKeys.current(account);
    if (k?.status === 'ready') return k.agent_address;
  }
  throw new Error('the agent key wasn\'t made');
}

module.exports = { fakeKms, agentKeyFor, RING, WRAP_KEY };

/**
 * An active grant for this account, written as the grant route writes it, on the account's own new key. With `user`
 * (the account's ethers wallet), it has terms that wallet signed, already with the signing service, as the grant route
 * leaves them; without, it has none, and the signing service signs no opens for it.
 */
async function grantRow(db, account, { wallet = account.wallet, maxTradeUsd = 200, maxDayUsd = 500, maxLeverage = 5, country = null, days = 20, user = null, optIns = {} } = {}) {
  const agentKeys = require('../../src/hyperliquid/agentKeys');
  const address = await agentKeyFor(account);
  const id = require('crypto').randomUUID();
  await db.query(
    `INSERT INTO hl_auto_grants (id, account_id, wallet, agent_address, valid_until, max_trade_usd, max_day_usd, max_leverage, markets, country)
     VALUES ($1, $2, $3, $4, now() + make_interval(days => $5), $6, $7, $8, NULL, $9)`,
    [id, account.id, wallet, address, days, maxTradeUsd, maxDayUsd, maxLeverage, country]);
  const k = await agentKeys.claim(db, account, address, id);
  await db.query('UPDATE hl_auto_grants SET agent_key_id = $2 WHERE id = $1', [id, k.id]);
  if (user) {
    const hlSigner = require('./hlSigner');
    const ledger = require('../../src/signer/ledger');
    const limits = { max_trade_usd: maxTradeUsd, max_day_usd: maxDayUsd, max_leverage: maxLeverage, markets: null };
    const { rows: [g] } = await db.query('SELECT valid_until FROM hl_auto_grants WHERE id = $1', [id]);
    const b = await hlSigner.signedTerms(user, { agent: address, validUntil: g.valid_until.getTime(), limits, optIns });
    await db.query(
      `UPDATE hl_auto_grants SET terms = $2, terms_chain_id = $3, terms_signature = $4, opt_ins = $5, terms_delivered_at = now() WHERE id = $1`,
      [id, JSON.stringify(b.terms), b.chain_id, b.signature, JSON.stringify({ thin: !!optIns.thin, exchange_priced: !!optIns.exchange_priced, off_hours: !!optIns.off_hours })]);
    await ledger.migrate();
    await ledger.storeTerms({ agent: address.toLowerCase(), account: wallet.toLowerCase(), terms: b.terms, chainId: b.chain_id, signature: b.signature });
  }
  return { id, address };
}

module.exports.grantRow = grantRow;
