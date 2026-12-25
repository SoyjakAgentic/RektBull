/**
 * One Aster key per automatic-trading grant (docs/ASTER.md, "The keys"), made and kept as Hyperliquid's sealed keys are
 * (hyperliquid/agentKeys.js): the signing service makes it and keeps it only sealed under its KMS wrap key
 * (signer/keystore.js, venue 'aster'); this service learns only its address, and only the signing service signs with it.
 *
 * An Aster agent's request names the account it trades for (`user`), and Aster takes it only for an account that
 * approved that agent. One key per grant still means a key that's leaked, or misused, reaches one account and no other,
 * and that every signature is that one account's, matched daily against KMS's audit log (hyperliquid/agentKeyAudit.js).
 *
 * Who does what:
 *   - The page asks for a key (prepare, the API): only a signed-in account with an EVM wallet, one key reused for 24 hours
 *     until it's approved, at most HL_AGENT_KEYS_PER_ACCOUNT_DAY a day per account, and at most HL_AGENT_KEYS_MAX open
 *     across Hyperliquid and Aster together. The API only writes the request.
 *   - The trade service has the signing service make it (provision).
 *   - The user's wallet approves that address (ApproveAgent "rektbull-auto") and signs terms for it; the grant claims the
 *     key (claim). A key belongs to one account for good and to one grant.
 *   - Once the grant ends, or after 24 hours unapproved, the trade service has the signing service shred it (retire).
 * Keys are free: no AI credits and no fee for them.
 */
const crypto = require('crypto');
const db = require('../config/db');
const env = require('../config/env');
const logger = require('../config/logger');
const signerClient = require('../signer/client');
const hlKeys = require('../hyperliquid/agentKeys');

const UNAPPROVED_MS = hlKeys.UNAPPROVED_MS; // an unapproved key is offered again for this long, then shredded
const MAX_TRIES = 5;
// With the account's id: one request at a time per account (test/advisoryLocks.test.js).
const ACCOUNT_KEYS_LOCK_ID = 727064;
const KEY_ID = /^aster-agent-[0-9a-f]{32}$/;

class KeyRefused extends Error {
  constructor(message, status = 422, code = 'agent_key_refused') { super(message); this.status = status; this.code = code; }
}
const no = (m, status, code) => { throw new KeyRefused(m, status, code); };

/** Why no new key can be made, or null. */
function whyNoKeys() {
  if (!require('../signer/keystore').wrapKey()) return 'RektBull\'s agent key wrap key isn\'t set (KMS_AGENT_WRAP_KEY).';
  return null;
}

const present = r => r && ({
  id: r.id, status: r.status, agent_address: r.status === 'ready' ? r.address : null,
  offered_until: new Date(new Date(r.created_at).getTime() + UNAPPROVED_MS).toISOString(),
  ...(r.status === 'requested' ? { note: 'RektBull\'s signing service is making your Aster key. This takes a few seconds.' } : {}),
  ...(r.status === 'failed' ? { error: r.error } : {}),
});

/* ── the API: asking for a key ── */

/** The key this account's next grant will approve: the open one from the last 24 hours, or a new request. */
async function prepare(account) {
  const why = whyNoKeys();
  if (why) no(why, 503, 'no_agent_key');
  if (!account?.wallet) no('Link an EVM wallet first: it is the Aster account RektBull\'s key would trade for.', 409, 'no_wallet');
  return db.tx(async c => {
    await c.query('SELECT pg_advisory_xact_lock($1, $2)', [ACCOUNT_KEYS_LOCK_ID, Number(account.id)]);
    const { rows: [open] } = await c.query(
      `SELECT * FROM aster_agent_keys WHERE account_id = $1 AND status IN ('requested', 'ready') AND created_at > now() - make_interval(secs => $2)
       ORDER BY created_at DESC LIMIT 1`, [account.id, UNAPPROVED_MS / 1000]);
    if (open) return present(open);
    const { rows: [mine] } = await c.query(`SELECT count(*)::int AS n FROM aster_agent_keys WHERE account_id = $1 AND created_at > now() - interval '24 hours'`, [account.id]);
    if (mine.n >= env.hlAgentKeysPerAccountDay) no(`RektBull made ${mine.n} Aster keys for this account in the last 24 hours, its most a day. Try again tomorrow.`, 429, 'too_many_keys');
    // The most open keys counts Hyperliquid's and Aster's together, under the lock Hyperliquid's requests take (after the
    // account's own lock, always in that order): two accounts can't both take the last place.
    await c.query('SELECT pg_advisory_xact_lock($1)', [hlKeys.KEYS_CAP_LOCK_ID]);
    const { rows: [all] } = await c.query(
      `SELECT (SELECT count(*) FROM hl_agent_keys WHERE status IN ('requested', 'ready', 'granted'))
            + (SELECT count(*) FROM aster_agent_keys WHERE status IN ('requested', 'ready', 'granted')) AS n`);
    if (Number(all.n) >= env.hlAgentKeysMax) {
      logger.error('agent keys: the most open keys reached; no new Aster ones until some end', { open: Number(all.n), max: env.hlAgentKeysMax });
      no('RektBull isn\'t taking new automatic-trading accounts right now. Try again later.', 503, 'keys_full');
    }
    const id = crypto.randomUUID();
    const { rows: [row] } = await c.query(
      'INSERT INTO aster_agent_keys (id, account_id, key_id) VALUES ($1, $2, $3) RETURNING *', [id, account.id, `aster-agent-${id.replace(/-/g, '')}`]);
    return present(row);
  });
}

/** The account's newest key, for the page to wait on. */
async function current(account) {
  const { rows: [r] } = await db.query('SELECT * FROM aster_agent_keys WHERE account_id = $1 ORDER BY created_at DESC LIMIT 1', [account.id]);
  return present(r) || null;
}

/** Is this address one of RektBull's Aster keys (any account's, any state)? */
async function isOurs(address) {
  const { rows } = await db.query('SELECT 1 FROM aster_agent_keys WHERE address = $1', [String(address || '').toLowerCase()]);
  return rows.length > 0;
}

/**
 * This account's open key with this address, with at least `marginMs` of its 24 hours left: checked before the user's
 * approval goes to Aster, so an approval never names a key that can no longer be claimed.
 */
async function claimable(account, address, { marginMs = 60000 } = {}) {
  const { rows: [k] } = await db.query(
    `SELECT id FROM aster_agent_keys WHERE account_id = $1 AND address = $2 AND status = 'ready' AND created_at > now() - make_interval(secs => $3)`,
    [account.id, String(address || '').toLowerCase(), (UNAPPROVED_MS - marginMs) / 1000]);
  return Boolean(k);
}

/**
 * The grant's key, held for it in the grant's transaction `c`: this account's ready key with this address. Refused for
 * any other: another account's, one already approved, one past its 24 hours. The grant row is written with its id, then
 * granted() marks the key as the grant's.
 */
async function claim(c, account, address) {
  await hlKeys.restoreGate(c); // the owner's `reshred` (scripts/hl-agent-keys.js) ends Aster's keys too
  const { rows: [k] } = await c.query(
    `SELECT * FROM aster_agent_keys WHERE account_id = $1 AND address = $2 AND status = 'ready' AND created_at > now() - make_interval(secs => $3) FOR UPDATE`,
    [account.id, String(address || '').toLowerCase(), UNAPPROVED_MS / 1000]);
  if (!k) no('This approval names an Aster key that isn\'t this account\'s open RektBull key. Reload the page for a fresh one.', 422, 'wrong_agent');
  return k;
}
const granted = (c, key, grantId) => c.query(`UPDATE aster_agent_keys SET status = 'granted', grant_id = $2, granted_at = now() WHERE id = $1 AND status = 'ready'`, [key.id, grantId]);

/* ── the trade service: making and shredding keys ── */

/** Has the signing service make the requested keys and keep them sealed: this service learns only their addresses. */
async function provision({ limit = 5 } = {}) {
  if (whyNoKeys()) return;
  const { rows } = await db.query(
    `SELECT * FROM aster_agent_keys WHERE status = 'requested' AND created_at > now() - make_interval(secs => $1) ORDER BY created_at LIMIT $2`,
    [UNAPPROVED_MS / 1000, limit]);
  for (const row of rows) {
    if (!KEY_ID.test(row.key_id)) { await failKey(row, 'a key id RektBull didn\'t make'); continue; }
    try {
      const k = await signerClient.asterMakeKey({ key_id: row.key_id, account_id: String(row.account_id) });
      const address = String(k?.address || '').toLowerCase();
      if (!/^0x[0-9a-f]{40}$/.test(address) || k.key_id !== row.key_id || k.venue !== 'aster') throw new Error('the signing service gave no Aster address for this key');
      await db.query(`UPDATE aster_agent_keys SET status = 'ready', address = $2, ready_at = now(), error = NULL WHERE id = $1 AND status = 'requested'`, [row.id, address]);
      logger.info('aster agent key ready (sealed by the signing service)', { key: row.id, account: row.account_id, address });
    } catch (err) {
      // Refused for good (an id shredded, or another account's): not asked again. Anything else is tried again.
      if (err instanceof signerClient.SignerRefused && err.status === 409) { await failKey(row, `The signing service refused it: ${err.message}`); continue; }
      const tries = row.tries + 1;
      await db.query('UPDATE aster_agent_keys SET tries = $2, error = $3 WHERE id = $1', [row.id, tries, err.message]);
      if (tries >= MAX_TRIES) await failKey(row, `The signing service couldn't make it: ${err.message}`);
      logger.warn('aster agent key not made yet', { key: row.id, error: err.message, tries });
    }
  }
}

async function failKey(row, why) {
  await db.query(`UPDATE aster_agent_keys SET status = 'failed', error = $2, ended_at = now() WHERE id = $1 AND status = 'requested'`, [row.id, why]);
  logger.error('aster agent key refused', { key: row.id, why });
}

/**
 * Ends what's no longer used: a grant's key once the grant has ended, and a key left unapproved for 24 hours, each
 * shredded by the signing service so it can sign nothing again. One that fails is tried again on the next pass.
 *
 * An ended grant's key first only reads, for up to an hour (the signing service enforces it, signer/aster.js endKey),
 * while orders of that grant whose outcome is unknown, or still being sent (a send a restart cut short becomes unknown
 * after ten minutes), are read back from Aster; it's shredded once none is left or the hour is up. If the signing service can't be told the grant ended, the key is shredded at once instead.
 */
async function retire() {
  await db.query(
    `UPDATE aster_agent_keys k SET status = 'ended', ended_at = now() FROM aster_auto_grants g
     WHERE k.status = 'granted' AND g.id = k.grant_id AND (g.status <> 'active' OR g.valid_until <= now())`);
  await db.query(`UPDATE aster_agent_keys SET status = 'unused', ended_at = now() WHERE status IN ('requested', 'ready') AND created_at <= now() - make_interval(secs => $1)`, [UNAPPROVED_MS / 1000]);
  const { rows: ending } = await db.query(
    `SELECT k.* FROM aster_agent_keys k WHERE k.status = 'ended' AND k.disabled_at IS NULL AND k.reads_until IS NULL
       AND k.retire_tried_at IS NULL AND EXISTS (SELECT 1 FROM aster_auto_intents i WHERE i.grant_id = k.grant_id AND i.status IN ('sending', 'unknown'))
     ORDER BY k.ended_at LIMIT 20`);
  for (const row of ending) {
    try {
      const { reads_until } = await signerClient.asterEndKey({ key_id: row.key_id, account_id: String(row.account_id) });
      await db.query('UPDATE aster_agent_keys SET reads_until = $2 WHERE id = $1', [row.id, new Date(reads_until)]);
      logger.info('aster agent key ended: it reads back its last orders before it\'s shredded', { key: row.id, reads_until });
    } catch (err) {
      // Not told: shredded below, now, as if nothing were left to read.
      logger.error('aster agent key could not be put to reads only: shredding it now', { key: row.id, error: err.message });
      await db.query('UPDATE aster_agent_keys SET retire_tried_at = now() WHERE id = $1', [row.id]).catch(() => {});
    }
  }
  // Keys made (with an address) first, and one refused last time after those not tried yet. An ended key still reading
  // waits until it has nothing unknown left to read, or its hour is up.
  const { rows } = await db.query(
    `SELECT * FROM aster_agent_keys k WHERE disabled_at IS NULL AND status IN ('ended', 'unused', 'failed')
       AND NOT (status = 'ended' AND COALESCE(reads_until > now(), false)
                AND EXISTS (SELECT 1 FROM aster_auto_intents i WHERE i.grant_id = k.grant_id AND i.status IN ('sending', 'unknown')))
       AND NOT (status = 'ended' AND reads_until IS NULL AND retire_tried_at IS NULL
                AND EXISTS (SELECT 1 FROM aster_auto_intents i WHERE i.grant_id = k.grant_id AND i.status IN ('sending', 'unknown')))
     ORDER BY address IS NULL, retire_tried_at NULLS FIRST, ended_at LIMIT 20`);
  for (const row of rows) {
    try {
      // A request the signing service never made is shredded too: a make still on its way then finds it shredded.
      await signerClient.asterShredKey({ key_id: row.key_id, account_id: String(row.account_id), reason: row.status });
      await db.query('UPDATE aster_agent_keys SET disabled_at = now() WHERE id = $1', [row.id]);
      logger.info('aster agent key shredded', { key: row.id, status: row.status });
    } catch (err) {
      logger.error('aster agent key not shredded yet: it will be tried again', { key: row.id, error: err.message });
      await db.query('UPDATE aster_agent_keys SET retire_tried_at = now() WHERE id = $1', [row.id]).catch(() => {});
    }
  }
}

/**
 * The grant's key, for the signing service to sign with: { key_id }, only while the grant and the key are this account's
 * and live; with `read`, also an ended grant's key in its hour of reads (retire above).
 */
async function keyFor(grant, { read = false } = {}) {
  const { rows: [k] } = await db.query('SELECT *, reads_until > now() AS reading FROM aster_agent_keys WHERE id = $1', [grant.agent_key_id]);
  const usable = k && (k.status === 'granted' || (read && k.status === 'ended' && k.reading));
  if (!usable || k.grant_id !== grant.id || String(k.account_id) !== String(grant.account_id) || k.address !== grant.agent_address || k.disabled_at) {
    no('This grant\'s Aster key isn\'t live.', 409, 'agent_key_not_live');
  }
  return { key_id: k.key_id };
}

module.exports = { KeyRefused, prepare, current, isOurs, claimable, claim, granted, provision, retire, keyFor, whyNoKeys, UNAPPROVED_MS };
