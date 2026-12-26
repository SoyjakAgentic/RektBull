/**
 * One Hyperliquid agent key per automatic-trading grant (docs/HYPERLIQUID.md, "The agent keys").
 *
 * An agent order names no account: Hyperliquid trades it on the one account that approved the agent. So each grant has
 * its own agent address, a key made for it alone. Where it is kept is fixed when it's asked for (HL_AGENT_KEY_STORAGE,
 * the row's `storage`):
 *   - envelope (the default): the signing service makes it and keeps it sealed under its KMS wrap key
 *     (signer/keystore.js). The trade service asks for it to be made and shredded and learns only its address.
 *   - hsm (idle until the owner moves Hyperliquid onto it): the trade service makes it inside Google Cloud KMS (HSM,
 *     EC_SIGN_SECP256K1_SHA256) on the key ring KMS_HL_AGENT_KEY_RING, where the private key never leaves.
 * Either way only the signing service signs with it.
 *
 * Who does what:
 *   - The page asks for a key (prepare, the API): only a signed-in account with money on Hyperliquid, one key reused for
 *     24 hours until it's approved, at most HL_AGENT_KEYS_PER_ACCOUNT_DAY a day per account, and at most
 *     HL_AGENT_KEYS_MAX open across RektBull. The API has no KMS role and never reaches the signing service's keys: it
 *     only writes the request.
 *   - The trade service has the key made (provision): by the signing service, or in KMS, where it checks the key was
 *     generated in an HSM (not imported). It is the only service with any role on the ring.
 *   - The user's wallet approves that address (approveAgent); the grant claims the key (claim). A key belongs to one
 *     account for good and to one grant: never handed to another account, never approved twice.
 *   - Once the grant ends, or after 24 hours unapproved, the trade service has the key shredded by the signing service,
 *     or disables its KMS version (retire): it signs nothing again. Destroying an HSM key is the owner's, never the
 *     trade service's (scripts/hl-agent-keys.js).
 */
const crypto = require('crypto');
const db = require('../config/db');
// Keys made (with an address) first, and one refused last time after those not tried yet (retire, below).
const RETIRE_ORDER = 'ORDER BY address IS NULL, retire_tried_at NULLS FIRST, ended_at';
const env = require('../config/env');
const logger = require('../config/logger');
const { KmsSigner, kmsClient, keyRing } = require('../trade/kmsSigner');
const signerClient = require('../signer/client');

const ALGORITHM = 'EC_SIGN_SECP256K1_SHA256';
const UNAPPROVED_MS = 24 * 60 * 60 * 1000; // an unapproved key is offered again for this long, then disabled
const DESTROY_WAIT_SECONDS = 30 * 86400; // KMS waits this long before a scheduled destruction (set at creation, fixed)
const MAX_TRIES = 5;
const MIN_FUNDS_USD = 10; // Hyperliquid's smallest order: an account with less can't trade, so it gets no key
const ACCOUNT_KEYS_LOCK_ID = 727048; // with the account's id: one request at a time per account (test/advisoryLocks.test.js)
const KEYS_CAP_LOCK_ID = 727049; // one request at a time across accounts while the most open keys is checked
// Shared by every approval (restoreGate()), taken alone by the owner's `reshred` (scripts/hl-agent-keys.js, the same
// number) while it reads the keys a restore lost and ends them: approvals are refused meanwhile, none claims a lost key.
const RESTORE_LOCK_ID = 727063;
const KEY_ID = /^hl-agent-[0-9a-f]{32}$/;
const RING = /^projects\/[a-z][a-z0-9-]{4,28}[a-z0-9]\/locations\/[a-z0-9-]+\/keyRings\/[A-Za-z0-9_-]{1,63}$/;

class KeyRefused extends Error {
  constructor(message, status = 422, code = 'agent_key_refused') { super(message); this.status = status; this.code = code; }
}
const no = (m, status, code) => { throw new KeyRefused(m, status, code); };

let clientOverride = null;
/** Tests: a stand-in KMS client (test/helpers/fakeKms.js), for this and for the signing service's keystore. */
const setClientForTests = c => { clientOverride = c; require('../signer/keystore').setClientForTests(c); };
const kms = () => clientOverride || kmsClient(); // KMS is reached only through trade/kmsSigner.js

/** The key ring, or why there is none. */
function ring() {
  return RING.test(env.kmsHlAgentKeyRing || '') ? env.kmsHlAgentKeyRing : null;
}
const keyName = row => `${ring()}/cryptoKeys/${row.key_id}`;

/** Where new keys are kept (HL_AGENT_KEY_STORAGE), or null when that isn't a storage RektBull has. */
const storage = () => env.hlAgentKeyStorage;
/** Why no new agent key can be made, or null. */
function whyNoKeys() {
  const s = storage();
  if (!s) return 'HL_AGENT_KEY_STORAGE isn\'t envelope or hsm, so RektBull makes no agent keys.';
  if (s === 'envelope' && !require('../signer/keystore').wrapKey()) return 'RektBull\'s agent key wrap key isn\'t set (KMS_AGENT_WRAP_KEY).';
  if (s === 'hsm' && !ring()) return 'RektBull\'s agent key ring isn\'t set (KMS_HL_AGENT_KEY_RING).';
  return null;
}

const present = r => r && ({
  id: r.id, status: r.status, agent_address: r.status === 'ready' ? r.address : null,
  offered_until: new Date(new Date(r.created_at).getTime() + UNAPPROVED_MS).toISOString(),
  ...(r.status === 'requested' ? { note: r.storage === 'hsm' ? 'RektBull is making your agent key in Google Cloud KMS. This takes a few seconds.' : 'RektBull\'s signing service is making your agent key. This takes a few seconds.' } : {}),
  ...(r.status === 'failed' ? { error: r.error } : {}),
});

/* ── the API: asking for a key ── */

/**
 * The key this account's next grant will approve: the open one from the last 24 hours, or a new request. `funds` is
 * the account's value on Hyperliquid (markets.account), read by the caller.
 */
async function prepare(account, { fundsUsd }) {
  const why = whyNoKeys();
  if (why) no(why, 503, 'no_agent_key');
  if (!(Number(fundsUsd) >= MIN_FUNDS_USD)) no(`Your Hyperliquid account needs at least $${MIN_FUNDS_USD} before RektBull makes an agent key for it.`, 422, 'no_funds');
  return db.tx(async c => {
    await c.query('SELECT pg_advisory_xact_lock($1, $2)', [ACCOUNT_KEYS_LOCK_ID, Number(account.id)]);
    const { rows: [open] } = await c.query(
      `SELECT * FROM hl_agent_keys WHERE account_id = $1 AND status IN ('requested', 'ready') AND created_at > now() - make_interval(secs => $2)
       ORDER BY created_at DESC LIMIT 1`, [account.id, UNAPPROVED_MS / 1000]);
    if (open) return present(open);
    const { rows: [mine] } = await c.query(`SELECT count(*)::int AS n FROM hl_agent_keys WHERE account_id = $1 AND created_at > now() - interval '24 hours'`, [account.id]);
    if (mine.n >= env.hlAgentKeysPerAccountDay) no(`RektBull made ${mine.n} agent keys for this account in the last 24 hours, its most a day. Try again tomorrow.`, 429, 'too_many_keys');
    // Held to the end of this transaction (after the account's own lock, always in that order): two accounts can't both
    // take the last place under the most open keys.
    await c.query('SELECT pg_advisory_xact_lock($1)', [KEYS_CAP_LOCK_ID]);
    // Hyperliquid's and Aster's open keys together, as Aster's requests count them (aster/agentKeys.js): one cap for both.
    const { rows: [all] } = await c.query(
      `SELECT (SELECT count(*) FROM hl_agent_keys WHERE status IN ('requested', 'ready', 'granted'))
            + (SELECT count(*) FROM aster_agent_keys WHERE status IN ('requested', 'ready', 'granted'))::int AS n`);
    all.n = Number(all.n);
    if (all.n >= env.hlAgentKeysMax) {
      logger.error('hyperliquid agent keys: the most open keys reached; no new ones until some end', { open: all.n, max: env.hlAgentKeysMax });
      no('RektBull isn\'t taking new automatic-trading accounts right now. Try again later.', 503, 'keys_full');
    }
    const id = crypto.randomUUID();
    const { rows: [row] } = await c.query(
      `INSERT INTO hl_agent_keys (id, account_id, key_id, storage) VALUES ($1, $2, $3, $4) RETURNING *`,
      [id, account.id, `hl-agent-${id.replace(/-/g, '')}`, storage()]);
    return present(row);
  });
}

/** The account's newest key, for the page to wait on. */
async function current(account) {
  const { rows: [r] } = await db.query(`SELECT * FROM hl_agent_keys WHERE account_id = $1 ORDER BY created_at DESC LIMIT 1`, [account.id]);
  return present(r) || null;
}

/** Is this address one of RektBull's agent keys (any account's, any state)? */
async function isOurs(address) {
  const { rows } = await db.query('SELECT 1 FROM hl_agent_keys WHERE address = $1', [String(address || '').toLowerCase()]);
  return rows.length > 0;
}

/**
 * This account's open key with this address, with at least `marginMs` of its 24 hours left: checked before the user's
 * approval goes to Hyperliquid, so an approval never names a key that can no longer be claimed.
 */
async function claimable(account, address, { marginMs = 60000 } = {}) {
  const { rows: [k] } = await db.query(
    `SELECT id FROM hl_agent_keys WHERE account_id = $1 AND address = $2 AND status = 'ready' AND created_at > now() - make_interval(secs => $3)`,
    [account.id, String(address || '').toLowerCase(), (UNAPPROVED_MS - marginMs) / 1000]);
  return Boolean(k);
}

/**
 * The grant's key: this account's ready key with this address, marked as the grant's (inside the grant's transaction).
 * Refused for any other: another account's, one already approved, one past its 24 hours.
 */
/**
 * Refuses while the owner's `reshred` runs, never waits on it: in the grant's transaction (`c`), held to its end, taken
 * first, before the grant touches any row `reshred` may update; with the pool (`db`), a check before the approval goes
 * to Hyperliquid, released at once. Not waiting keeps an approval from holding a pool connection, and its transaction's
 * time and fee hold, for as long as a restore takes.
 */
async function restoreGate(c) {
  const { rows: [r] } = await c.query('SELECT pg_try_advisory_xact_lock_shared($1) AS ok', [RESTORE_LOCK_ID]);
  if (!r.ok) no('RektBull is restoring its signing service. Nothing was approved; try again in a few minutes.', 503, 'restoring');
}

async function claim(c, account, address, grantId) {
  await restoreGate(c); // held already when the grant took it first; a key `reshred` ended is refused below
  const { rows: [k] } = await c.query(
    `UPDATE hl_agent_keys SET status = 'granted', grant_id = $3, granted_at = now()
     WHERE account_id = $1 AND address = $2 AND status = 'ready' AND created_at > now() - make_interval(secs => $4) RETURNING *`,
    [account.id, String(address || '').toLowerCase(), grantId, UNAPPROVED_MS / 1000]);
  if (!k) no('This approval names an agent key that isn\'t this account\'s open RektBull key. Reload the page for a fresh one.', 422, 'wrong_agent');
  return k;
}

/* ── the trade service: making, using and disabling keys ── */

const grpcCode = err => err?.code;
const ALREADY_EXISTS = 6;
const NOT_FOUND = 5;

/** Makes the key in KMS (an HSM key, generated there) and reads its first version. */
async function create(row, version) {
  try {
    await keyRing.create(kms(), { parent: ring(), id: row.key_id, labels: { purpose: 'hl-agent', account: String(row.account_id) }, destroyAfterSeconds: DESTROY_WAIT_SECONDS });
  } catch (err) {
    if (grpcCode(err) !== ALREADY_EXISTS) throw err; // made between the read and now
  }
  return keyRing.version(kms(), version);
}

/**
 * Has the requested keys made, each where its row says (the signing service, or KMS), and reads their addresses. A key
 * KMS hasn't finished generating is read next time.
 */
async function provision({ limit = 5 } = {}) {
  const { rows } = await db.query(
    `SELECT * FROM hl_agent_keys WHERE status = 'requested' AND created_at > now() - make_interval(secs => $1)
       AND (storage = 'envelope' OR $3::boolean) ORDER BY created_at LIMIT $2`,
    [UNAPPROVED_MS / 1000, limit, Boolean(ring())]);
  for (const row of rows) {
    if (!KEY_ID.test(row.key_id)) { await failKey(row, 'a key id RektBull didn\'t make'); continue; }
    if (row.storage === 'envelope') { await provisionSealed(row); continue; }
    try {
      const name = keyName(row);
      const version = `${name}/cryptoKeyVersions/1`;
      // Made on an earlier pass (still generating then)? Read it; otherwise make it.
      const v = await keyRing.version(kms(), version).catch(err => { if (grpcCode(err) === NOT_FOUND) return null; throw err; })
        || await create(row, version);
      if (v.state === 'PENDING_GENERATION') continue;
      // Generated inside an HSM in KMS, by this request: never an imported key, whose private part someone else has had.
      if (v.importJob || v.state !== 'ENABLED' || v.protectionLevel !== 'HSM' || v.algorithm !== ALGORITHM) {
        await failKey(row, `KMS shows the key ${v.importJob ? 'was imported' : `as ${v.state}, ${v.protectionLevel}, ${v.algorithm}`}: refused.`);
        await disable(version).catch(() => {});
        continue;
      }
      const address = (await keyRing.address(kms(), version)).toLowerCase();
      await db.query(`UPDATE hl_agent_keys SET status = 'ready', key_version = $2, address = $3, ready_at = now(), error = NULL WHERE id = $1 AND status = 'requested'`, [row.id, version, address]);
      logger.info('hyperliquid agent key ready', { key: row.id, account: row.account_id, address });
    } catch (err) {
      const tries = row.tries + 1;
      await db.query(`UPDATE hl_agent_keys SET tries = $2, error = $3 WHERE id = $1`, [row.id, tries, err.message]);
      if (tries >= MAX_TRIES) await failKey(row, `KMS couldn't make it: ${err.message}`);
      logger.warn('hyperliquid agent key not made yet', { key: row.id, error: err.message, tries });
    }
  }
}

/** Has the signing service make the key and keep it sealed (signer/keystore.js): this service learns only the address. */
async function provisionSealed(row) {
  try {
    const k = await signerClient.makeKey({ key_id: row.key_id, account_id: String(row.account_id) });
    const address = String(k?.address || '').toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(address) || k.key_id !== row.key_id) throw new Error('the signing service gave no address for this key');
    await db.query(`UPDATE hl_agent_keys SET status = 'ready', address = $2, ready_at = now(), error = NULL WHERE id = $1 AND status = 'requested'`, [row.id, address]);
    logger.info('hyperliquid agent key ready (sealed by the signing service)', { key: row.id, account: row.account_id, address });
  } catch (err) {
    // Refused for good (an id shredded or another account's): not asked again. Anything else is tried again.
    if (err instanceof signerClient.SignerRefused && err.status === 409) return failKey(row, `The signing service refused it: ${err.message}`);
    const tries = row.tries + 1;
    await db.query(`UPDATE hl_agent_keys SET tries = $2, error = $3 WHERE id = $1`, [row.id, tries, err.message]);
    if (tries >= MAX_TRIES) await failKey(row, `The signing service couldn't make it: ${err.message}`);
    logger.warn('hyperliquid agent key not made yet', { key: row.id, error: err.message, tries });
  }
}

async function failKey(row, why) {
  await db.query(`UPDATE hl_agent_keys SET status = 'failed', error = $2, ended_at = now() WHERE id = $1 AND status = 'requested'`, [row.id, why]);
  logger.error('hyperliquid agent key refused', { key: row.id, why });
}

const disable = version => keyRing.disable(kms(), version);

/**
 * Ends what's no longer used: a grant's key once the grant has ended, and a key left unapproved for 24 hours. Each one
 * is shredded by the signing service, or its KMS version disabled, so it can sign nothing again; one that fails is tried
 * again on the next pass.
 */
async function retire() {
  await db.query(
    `UPDATE hl_agent_keys k SET status = 'ended', ended_at = now() FROM hl_auto_grants g
     WHERE k.status = 'granted' AND g.id = k.grant_id AND (g.status <> 'active' OR g.valid_until <= now())`);
  await db.query(`UPDATE hl_agent_keys SET status = 'unused', ended_at = now() WHERE status IN ('requested', 'ready') AND created_at <= now() - make_interval(secs => $1)`, [UNAPPROVED_MS / 1000]);
  // Each storage in its own batch: one whose service is down never holds up the other's. Keys made (with an address)
  // first, and one refused last time after those not tried yet: an id never made, refused while the signing service's
  // day is full, never holds up the shredding of a key that was made.
  const { rows } = await db.query(
    `(SELECT * FROM hl_agent_keys WHERE disabled_at IS NULL AND status IN ('ended', 'unused', 'failed') AND storage = 'envelope' ${RETIRE_ORDER} LIMIT 20)
     UNION ALL
     (SELECT * FROM hl_agent_keys WHERE disabled_at IS NULL AND status IN ('ended', 'unused', 'failed') AND storage = 'hsm' AND $1::boolean ${RETIRE_ORDER} LIMIT 20)`,
    [Boolean(ring())]);
  const tried = row => db.query('UPDATE hl_agent_keys SET retire_tried_at = now() WHERE id = $1', [row.id]).catch(() => {});
  for (const row of rows) {
    if (row.storage === 'envelope') {
      try {
        // A request the signing service never made is shredded too: a make still on its way then finds it shredded.
        await signerClient.shredKey({ key_id: row.key_id, account_id: String(row.account_id), reason: row.status });
        await db.query('UPDATE hl_agent_keys SET disabled_at = now() WHERE id = $1', [row.id]);
        logger.info('hyperliquid agent key shredded', { key: row.id, status: row.status });
      } catch (err) {
        logger.error('hyperliquid agent key not shredded yet: it will be tried again', { key: row.id, error: err.message });
        await tried(row);
      }
      continue;
    }
    try {
      // A request KMS never made has nothing to disable; one KMS made after this row's last read is found by its name.
      const version = row.key_version || `${keyName(row)}/cryptoKeyVersions/1`;
      // Both, each whatever the other does: the signing service records the end, for good, so a version enabled again in
      // KMS later never signs (SG2-7); KMS disables it, so it signs nothing now even while the signing service can't be
      // reached (#255 review). The key counts as disabled only once both are done; the next pass retries either.
      const ended = await signerClient.endHsmKey({ key_version: version, why: `its grant ended (${row.status})` }).then(() => null, err => err);
      try {
        await disable(version);
      } catch (err) {
        if (grpcCode(err) !== NOT_FOUND || row.key_version) throw err; // a key that was never made
      }
      if (ended) throw ended;
      await db.query('UPDATE hl_agent_keys SET disabled_at = now() WHERE id = $1', [row.id]);
      logger.info('hyperliquid agent key disabled', { key: row.id, status: row.status });
    } catch (err) {
      logger.error('hyperliquid agent key not disabled yet: it will be tried again', { key: row.id, error: err.message });
      await tried(row);
    }
  }
}

/**
 * The grant's key, for the signing service to sign with: { key_id } (sealed there) or { key_version } (in KMS), only
 * while the grant and the key are this account's and live; for an HSM key, only while KMS shows it enabled and its
 * address is the one the user approved (a sealed key is checked by the signing service, which ends the grant the same
 * way once it's shredded).
 */
async function signerFor(grant) {
  if (!grant.agent_key_id) no('This grant has no agent key of its own. Approve automatic trading again on the Perps page.', 409, 'no_agent_key');
  const { rows: [k] } = await db.query('SELECT * FROM hl_agent_keys WHERE id = $1', [grant.agent_key_id]);
  if (!k || k.status !== 'granted' || k.grant_id !== grant.id || String(k.account_id) !== String(grant.account_id) || k.address !== grant.agent_address || k.disabled_at) {
    no('This grant\'s agent key isn\'t live.', 409, 'agent_key_not_live');
  }
  if (k.storage === 'envelope') return { key_id: k.key_id };
  if (!ring() || !k.key_version.startsWith(`${ring()}/cryptoKeys/${k.key_id}/`)) no('This grant\'s agent key isn\'t on RektBull\'s key ring.', 503, 'agent_key_mismatch');
  await signerAt(k.key_version, grant.agent_address);
  return { key_version: k.key_version };
}

/**
 * The KMS signer for an agent key version on RektBull's ring, only while KMS shows it enabled and its address is
 * `expected` (the address the user approved). The signing service calls this with what the trade service asks for, and
 * checks both against KMS itself.
 */
async function signerAt(keyVersion, expected) {
  const m = new RegExp(`^${(ring() || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/cryptoKeys/(hl-agent-[0-9a-f]{32})/cryptoKeyVersions/1$`).exec(String(keyVersion || ''));
  if (!ring() || !m) no('That isn\'t an agent key on RektBull\'s key ring.', 503, 'agent_key_mismatch');
  // A version the owner disabled in KMS (to stop one account at once), or scheduled for destruction: the grant ends with
  // it (the caller ends it on this code), and the signing service records the end for good the first time it sees it
  // (signer/policy.js, signer.hl_key_ends), so enabling the version again never restarts trading under the same grant.
  // Re-enabling is also an alarm in the daily KMS check (agentKeyAudit.js).
  const v = await keyRing.version(kms(), keyVersion);
  if (['DISABLED', 'DESTROY_SCHEDULED', 'DESTROYED'].includes(v?.state)) {
    no(`This grant's agent key is ${String(v.state).toLowerCase().replace('_', ' ')} in KMS.`, 409, 'agent_key_disabled');
  }
  if (v?.state !== 'ENABLED') no(`This grant's agent key can't sign right now (KMS shows it ${v?.state || 'in no state'}).`, 503, 'agent_key_unavailable');
  const signer = new KmsSigner({ keyVersion, client: kms() });
  const address = (await signer.getAddress()).toLowerCase();
  if (address !== String(expected).toLowerCase()) no(`KMS's key is ${address}, but the grant approved ${expected}.`, 503, 'agent_key_mismatch');
  return signer;
}

module.exports = {
  RESTORE_LOCK_ID, restoreGate, KEYS_CAP_LOCK_ID, // the cap lock: Aster's keys count toward HL_AGENT_KEYS_MAX too (aster/agentKeys.js)
  KeyRefused, prepare, current, isOurs, claimable, claim, provision, retire, signerFor, signerAt, setClientForTests, ring, storage, whyNoKeys,
  MIN_FUNDS_USD, UNAPPROVED_MS, DESTROY_WAIT_SECONDS, ALGORITHM,
};
