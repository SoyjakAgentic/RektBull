/**
 * Agent keys the signing service makes and keeps itself, sealed by Cloud KMS (docs/HYPERLIQUID.md, "The agent keys":
 * envelope storage, HL_AGENT_KEY_STORAGE=envelope).
 *
 * Each key is generated here, in the signing service's memory, and sealed at once with KMS Encrypt under the wrap key
 * (KMS_AGENT_WRAP_KEY, an HSM symmetric key only the signing service's account may use). Only the sealed copy is kept,
 * in the signing service's own schema (migrations-signer/002_agent_keys.sql), which only its database role reaches. Its
 * additional authenticated data names the venue, the key's id and its address, so a sealed key copied onto another row
 * doesn't open. The trade service asks for a key to be made (it learns only the address) and shredded; it never sees a
 * key or a sealed copy, and has no role on the wrap key.
 *
 * To sign, the key is opened (KMS Decrypt, one call per signature, never cached), checked against its address, used
 * once and dropped. Each Decrypt is in KMS's audit log, which the daily check matches against the signatures RektBull
 * logged (hyperliquid/agentKeyAudit.js): a key opened more often than RektBull signed is an alarm.
 *
 * Stopping: removing the signing service's role on the wrap key (or disabling the wrap key's versions) stops every
 * key at once; shredding one key (here, or the owner's scripts/hl-agent-keys.js shred) stops that account's.
 */
const crypto = require('crypto');
const { ethers } = require('ethers');
const env = require('../config/env');
const logger = require('../config/logger');
const ledger = require('./ledger');
const { kmsClient, wrapping, N } = require('../trade/kmsSigner'); // KMS is reached only through kmsSigner.js

const VENUES = { hyperliquid: /^hl-agent-[0-9a-f]{32}$/, gmx: /^gmx-sub-[0-9a-f]{32}$/, aster: /^aster-agent-[0-9a-f]{32}$/ };
const WRAP_KEY = /^projects\/[a-z][a-z0-9-]{4,28}[a-z0-9]\/locations\/[a-z0-9-]+\/keyRings\/[A-Za-z0-9_-]{1,63}\/cryptoKeys\/[A-Za-z0-9_-]{1,63}$/;
const ACCOUNT = /^[0-9]{1,18}$/;
const ADDR = /^0x[0-9a-f]{40}$/;

class KeystoreRefused extends Error {
  constructor(message, status = 422, code = 'agent_key_refused') { super(message); this.status = status; this.code = code; }
}
const no = (m, status, code) => { throw new KeystoreRefused(m, status, code); };

let clientOverride = null;
/** Tests: a stand-in KMS client (test/helpers/fakeKms.js). */
const setClientForTests = c => { clientOverride = c; };
const kms = () => clientOverride || kmsClient();

/** The wrap key's name, or null when it isn't set (or isn't a key's name). */
const wrapKey = () => (WRAP_KEY.test(env.kmsAgentWrapKey || '') ? env.kmsAgentWrapKey : null);

/** What the sealed key is bound to: it opens only with exactly this. */
const aad = (venue, keyId, address) => Buffer.from(`rektbull:agent-key:v1:${venue}:${keyId}:${address}`, 'utf8');

function checkRequest({ venue, key_id: keyId, account_id: accountId }) {
  if (!VENUES[venue]) no('No such venue for an agent key.', 400, 'bad_request');
  if (!VENUES[venue].test(String(keyId || ''))) no('That isn\'t an agent key id RektBull makes.', 400, 'bad_request');
  if (!ACCOUNT.test(String(accountId ?? ''))) no('The key names no account.', 400, 'bad_request');
  return { venue, keyId: String(keyId), accountId: String(accountId) };
}

/** A new secp256k1 private key: 32 random bytes in [1, n). */
function newKey() {
  for (;;) {
    const k = crypto.randomBytes(32);
    const v = BigInt(`0x${k.toString('hex')}`);
    if (v > 0n && v < N) return k;
  }
}

const MAKE_LOCK_ID = 727062; // pg_advisory_xact_lock: one make at a time (make())
const addressOf = key => ethers.computeAddress(new ethers.SigningKey(`0x${key.toString('hex')}`)).toLowerCase();

/** Seals a key under the wrap key (checked end to end, trade/kmsSigner.js): { sealed, version }. Refused unless HSM. */
async function seal(key, bound) {
  const { sealed, version, protectionLevel } = await wrapping.seal(kms(), wrapKey(), key, bound);
  if (protectionLevel !== 'HSM') throw new Error(`the wrap key is ${protectionLevel || 'of no known protection level'}, not HSM: nothing was kept`);
  return { sealed, version };
}

/** A key's row as the trade service may see it: never the sealed key. */
/** Refuses once HL_AGENT_KEYS_MAX rows were written in 24 hours (made keys and empty ones). Under MAKE_LOCK_ID. */
async function dayRoom(c) {
  const { rows: [made] } = await c.query(`SELECT count(*)::int AS n FROM signer.agent_keys WHERE created_at > now() - interval '24 hours'`);
  if (made.n >= env.hlAgentKeysMax) {
    logger.error('signer: agent keys refused, the most a day made', { made: made.n, max: env.hlAgentKeysMax });
    no('The signing service made its most agent keys for a day.', 429, 'keys_full');
  }
}

const present = r => ({ key_id: r.key_id, venue: r.venue, address: r.address, shredded: !!r.shredded_at });

/**
 * Makes an agent key for this account (the trade service's request), or gives the address of the one already made
 * under this id for it (a request whose answer was lost). Refused for a shredded id, another account's id, and past
 * HL_AGENT_KEYS_MAX rows written in 24 hours (a trade service asking for keys without end): a key made counts even once
 * shredded, and so does an id shredded before it was made (an empty row, which also takes room), and the empty rows the
 * owner's `reshred` leaves after a restore (so a restore doesn't hand the day's allowance back).
 */
async function make(req) {
  const { venue, keyId, accountId } = checkRequest(req);
  if (!wrapKey()) no('The signing service has no wrap key (KMS_AGENT_WRAP_KEY), so it makes no agent keys.', 503, 'no_agent_key');
  const existing = async () => {
    const { rows: [r] } = await ledger.query('SELECT * FROM signer.agent_keys WHERE key_id = $1', [keyId]);
    if (!r) return null;
    if (r.account_id !== accountId || r.venue !== venue) no('That key id belongs to another account.', 409, 'wrong_agent');
    if (r.shredded_at) no('That agent key was shredded: it is never made again.', 409, 'agent_key_disabled');
    return present(r);
  };
  const had = await existing();
  if (had) return had;
  // One make at a time, from the count to the insert, so two can't both pass the day's limit.
  const r = await ledger.tx(async c => {
    await c.query('SELECT pg_advisory_xact_lock($1)', [MAKE_LOCK_ID]);
    await dayRoom(c);
    const key = newKey();
    try {
      const address = addressOf(key);
      const { sealed, version } = await seal(key, aad(venue, keyId, address));
      const { rows: [row] } = await c.query(
        `INSERT INTO signer.agent_keys (key_id, venue, account_id, address, wrap_key_version, sealed) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (key_id) DO NOTHING RETURNING *`, [keyId, venue, accountId, address, version, sealed]);
      return row;
    } finally {
      key.fill(0);
    }
  });
  if (r) {
    logger.info('signer: agent key made', { key: keyId, venue, account: accountId, address: r.address });
    return present(r);
  }
  return (await existing()) || no('That agent key couldn\'t be made.', 503, 'agent_key_unavailable'); // made at the same moment
}

/** The live key with this id and address on this venue, without opening it: refused once shredded (the grant then ends). */
async function live(keyId, agent, venue = 'hyperliquid') {
  if (!VENUES[venue] || !VENUES[venue].test(String(keyId || ''))) no('That isn\'t an agent key RektBull made.', 503, 'agent_key_mismatch');
  const { rows: [r] } = await ledger.query('SELECT * FROM signer.agent_keys WHERE key_id = $1', [keyId]);
  if (!r) no('The signing service holds no agent key by that id.', 503, 'agent_key_mismatch');
  if (r.venue !== venue) no('That key is for another venue.', 503, 'agent_key_mismatch');
  if (r.shredded_at) no('This grant\'s agent key was shredded.', 409, 'agent_key_disabled');
  if (!ADDR.test(String(agent || '')) || r.address !== String(agent).toLowerCase()) no(`The signing service's key is ${r.address}, but the grant approved ${agent}.`, 503, 'agent_key_mismatch');
  return r;
}

/**
 * Opens a live key for one signature: KMS Decrypt (with its bound data, checked end to end), checked against the row's
 * address. Returns a signer for this one signature, kept by no one after it; the key's bytes are wiped here (the
 * signer's own copy can't be, and goes with it). One Decrypt per call, never cached.
 *
 * `c` is a transaction the caller signs in before committing: the sealed key is read again here, holding its row (FOR
 * SHARE) until then, so a shred (here or the owner's script) waits for that signature, and one that came first leaves
 * nothing to open. A shred, once it returns, has no signature still to come.
 */
async function open(row, c) {
  const name = wrapKey() || no('The signing service has no wrap key (KMS_AGENT_WRAP_KEY).', 503, 'agent_key_unavailable');
  const { rows: [held] } = await c.query('SELECT * FROM signer.agent_keys WHERE key_id = $1 FOR SHARE', [row.key_id]);
  if (!held || held.shredded_at) no('This grant\'s agent key was shredded.', 409, 'agent_key_disabled');
  if (held.address !== row.address) no('The key KMS would open isn\'t this grant\'s agent.', 503, 'agent_key_mismatch');
  const bound = aad(held.venue, held.key_id, held.address);
  let key;
  try {
    key = await wrapping.open(kms(), name, Buffer.from(held.sealed), bound);
  } catch (err) {
    no(err.integrity ? `${err.message}: nothing was signed.` : `KMS didn't open this grant's agent key (${err.message}), so nothing was signed.`, 503, 'agent_key_unavailable');
  }
  try {
    if (key.length !== 32 || addressOf(key) !== held.address) no('The key KMS opened isn\'t this grant\'s agent.', 503, 'agent_key_mismatch');
    return new ethers.Wallet(`0x${key.toString('hex')}`);
  } finally {
    key.fill(0);
  }
}

/**
 * Shreds a key: its sealed copy is removed for good, and its id can't be made again (a request still on its way finds
 * it shredded). Only for the account it was made for. Shredding twice is fine.
 */
async function shred(req) {
  const { venue, keyId, accountId } = checkRequest(req);
  const reason = String(req.reason || 'ended').slice(0, 200);
  const update = c => c.query(
    `UPDATE signer.agent_keys SET sealed = NULL, shredded_at = COALESCE(shredded_at, now()), shred_reason = COALESCE(shred_reason, $4)
     WHERE key_id = $1 AND venue = $2 AND account_id = $3 RETURNING *`, [keyId, venue, accountId, reason]);
  const owned = async c => {
    const { rows: [r] } = await update(c);
    if (r) return r;
    const { rows: [other] } = await c.query('SELECT account_id, venue FROM signer.agent_keys WHERE key_id = $1', [keyId]);
    if (!other) return null;
    // This account's own key, made between the update and this read (a make on its way): shredded now.
    if (other.account_id === accountId && other.venue === venue) return (await update(c)).rows[0];
    no('That key id belongs to another account.', 409, 'wrong_agent');
  };
  // A key made: shredded at once. An id not made yet: an empty row, so a make still on its way finds it shredded; it
  // takes room, so it counts against the day's limit like a make (under the same lock), which bounds what any caller
  // can write for ids it never had made.
  const r = await owned(ledger) || await ledger.tx(async c => {
    await c.query('SELECT pg_advisory_xact_lock($1)', [MAKE_LOCK_ID]);
    const made = await owned(c); // made while this waited for the lock
    if (made) return made;
    await dayRoom(c);
    const { rows: [row] } = await c.query(
      `INSERT INTO signer.agent_keys (key_id, venue, account_id, shredded_at, shred_reason) VALUES ($1, $2, $3, now(), $4) RETURNING *`,
      [keyId, venue, accountId, reason]);
    return row;
  });
  logger.info('signer: agent key shredded', { key: keyId, venue, account: accountId, reason });
  return present(r);
}

module.exports = { make, live, open, shred, wrapKey, aad, setClientForTests, KeystoreRefused };
