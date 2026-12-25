/**
 * The daily check of the Hyperliquid agent keys against Google Cloud KMS's own audit log (docs/HYPERLIQUID.md,
 * "The agent keys").
 *
 * The signing service writes every signature it makes to key_signatures before it signs (signer/policy.js). KMS's Data
 * Access audit log records every use of a key:
 *   - a sealed key (envelope storage, signer/keystore.js; Hyperliquid's, Aster's and GMX's) is opened with one Decrypt on the wrap
 *     key per signature, so the wrap key's successful Decrypts are compared with the signatures logged for all sealed keys
 *     together: more
 *     Decrypts than signatures is an alarm (someone opened sealed keys RektBull didn't sign with), and so is a day with
 *     signatures but no Decrypts in the log (the log is off or incomplete, so nothing could be checked);
 *   - an HSM key (hsm storage) signs in KMS, so each key's AsymmetricSign entries are compared with what was logged for
 *     its address, and a signature on the ring by a key RektBull doesn't know is an alarm.
 * For each UTC day once it has ended (every day from the first key on, in order; one that can't be checked is tried
 * again, and the days after wait for it), counts are summed from the first day. Any key import on the agent ring or the
 * wrap key's ring (Admin Activity log, always on) is an alarm too: no one is given the right to import, so one would mean
 * a key someone else has had. The owners are alerted (until the alert goes through), and when a log can't be read.
 *
 * It runs in the worker, which has no KMS role: it only reads the audit log (roles/logging.privateLogViewer).
 */
const axios = require('axios');
const db = require('../config/db');
const logger = require('../config/logger');
const usage = require('../providers/usage');
const keys = require('./agentKeys');
const keystore = require('../signer/keystore');

const SOURCE = 'Google Cloud KMS Data Access audit log, compared with RektBull\'s key_signatures';
const ringOf = key => key.split('/cryptoKeys/')[0];
const SLACK_MS = 5 * 60 * 1000; // a signature logged just before midnight may be made just after it
// A day this check has finished: no error (its per-key counts are recorded with it).
const CHECKED = `error IS NULL`;
const MAX_PAGES = 50; // 50,000 log entries a day: past that, the day is reported as unmatched (check())
const DAY_MS = 86400000;

let transport = null;
/** Tests: a stand-in for the metadata server and Cloud Logging ({ method, url, data, headers } → data). */
const setTransportForTests = t => { transport = t; };
async function http(req) {
  if (transport) return transport(req);
  const res = await axios({ ...req, timeout: 20000 });
  return res.data;
}

/** An access token for the worker's own service account, from Cloud Run's metadata server. */
async function token() {
  const t = await http({ method: 'GET', url: 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token', headers: { 'Metadata-Flavor': 'Google' } });
  if (!t?.access_token) throw new Error('the metadata server gave no access token');
  return t.access_token;
}

/**
 * KMS's audit log entries in [from, to) under `scope` (a key ring, or with `key` a key and its versions): a count per
 * resource (a key version, an import job). With `succeeded`, only calls that succeeded (a refused or failed one used
 * nothing).
 */
async function kmsEntries(scope, from, to, { log, methods, key = false, succeeded = false }) {
  const project = scope.split('/')[1];
  const filter = [
    `logName="projects/${project}/logs/cloudaudit.googleapis.com%2F${log}"`,
    'protoPayload.serviceName="cloudkms.googleapis.com"',
    `(${methods.map(m => `protoPayload.methodName="${m}"`).join(' OR ')})`,
    key ? `(protoPayload.resourceName="${scope}" OR protoPayload.resourceName:"${scope}/")` : `protoPayload.resourceName:"${scope}/"`,
    ...(succeeded ? ['(NOT protoPayload.status.code:* OR protoPayload.status.code=0)'] : []),
    `timestamp>="${from.toISOString()}"`,
    `timestamp<"${to.toISOString()}"`,
  ].join(' AND ');
  const bearer = await token();
  const counts = new Map();
  let pageToken;
  for (let page = 0; page < MAX_PAGES; page++) {
    const data = await usage.track('gcp_logging', () => http({
      method: 'POST', url: 'https://logging.googleapis.com/v2/entries:list',
      headers: { Authorization: `Bearer ${bearer}` },
      data: { resourceNames: [`projects/${project}`], filter, pageSize: 1000, ...(pageToken ? { pageToken } : {}) },
    }));
    for (const e of data?.entries || []) {
      const name = e.protoPayload?.resourceName || '';
      counts.set(name, (counts.get(name) || 0) + 1);
    }
    pageToken = data?.nextPageToken;
    if (!pageToken) return counts;
  }
  // More than this check reads in a day: what it read is kept, and the day is reported as unmatched (check()), so one
  // such day doesn't hold up the days after it.
  counts.truncated = true;
  return counts;
}

/** The UTC day before `now`, checked once it has ended (with SLACK_MS for the last signatures to be logged). */
function dayBefore(now = new Date()) {
  return dayOf(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - DAY_MS));
}
const dayOf = start => ({ day: start.toISOString().slice(0, 10), from: start, to: new Date(start.getTime() + DAY_MS) });

/** True when the owners were alerted (or there was no one to alert); false when it should be tried again. */
const alert = (kind, title, text) => require('../alerts/owners').alertOwners({ monitorKind: 'kms_audit', source: SOURCE }, kind, title, text)
  .then(() => true, err => { logger.error('kms audit: the owners couldn\'t be alerted', { error: err.message }); return false; });

/**
 * Checks one UTC day: { day, kms_count, logged_count, kms_by_key, unmatched }. Counted from the first day on: for each
 * key, every signature KMS made up to the day's end against every one RektBull logged up to SLACK_MS after it. So a
 * signature logged just before midnight and made just after it counts once, never once on each day, and one KMS made
 * that RektBull didn't ask for stays over the count until it's found. A key is unmatched on the day its excess grows.
 * Only a request logged within SLACK_MS of the day's start carries into it unsigned: an older one never signed (its
 * run stopped before signing) is no credit for a signature KMS made later. Days before this one must all have been
 * checked (tick() checks them in order). A day too big to count fully leaves its keys' counts short, so the count starts
 * afresh the day after the last such day, as on a first day: nothing from before it is carried in, neither signatures
 * nor requests, so a request logged just before that midnight and signed just after it shows as unmatched (and says
 * so) rather than the short count hiding one RektBull didn't ask for.
 */
async function check({ day, from, to }) {
  const ring = keys.ring();
  const wrap = keystore.wrapKey();
  if (!ring && !wrap) throw new Error('neither KMS_AGENT_WRAP_KEY nor KMS_HL_AGENT_KEY_RING is set');
  // Uses, by key: each HSM key's signatures, and the wrap key's Decrypts (one per sealed key's signature) under its name.
  const kms = ring ? await kmsEntries(ring, from, to, { log: 'data_access', methods: ['AsymmetricSign'] }) : new Map();
  let tried = 0; // the wrap key's Decrypts that day, refused ones too: any at all shows the log is on
  if (wrap) {
    const opened = await kmsEntries(wrap, from, to, { log: 'data_access', methods: ['Decrypt'], key: true, succeeded: true });
    kms.set(wrap, [...opened.values()].reduce((a, n) => a + n, 0));
    if (opened.truncated) kms.truncated = true;
    const asked = await kmsEntries(wrap, from, to, { log: 'data_access', methods: ['Decrypt'], key: true });
    tried = [...asked.values()].reduce((a, n) => a + n, 0);
  }
  const imports = new Map();
  for (const r of new Set([ring, wrap && ringOf(wrap)].filter(Boolean))) {
    const m = await kmsEntries(r, from, to, { log: 'activity', methods: ['CreateImportJob', 'ImportCryptoKeyVersion'] });
    for (const [name, n] of m) imports.set(name, n);
    if (m.truncated) imports.truncated = true;
  }
  const { rows: [cut] } = await db.query(
    `SELECT to_char(max(day), 'YYYY-MM-DD') AS day FROM kms_audit_runs
     WHERE day < $1 AND ${CHECKED} AND unmatched @> '[{"truncated":"signatures"}]'::jsonb`, [day]);
  const since = cut.day ? new Date(Date.parse(`${cut.day}T00:00:00Z`) + DAY_MS) : new Date(0);
  const { rows: before } = await db.query(
    `SELECT e.key AS version, sum(e.value::int)::int AS n FROM kms_audit_runs r, jsonb_each_text(r.kms_by_key) e
     WHERE r.day < $1 AND ($2::date IS NULL OR r.day > $2::date) AND ${CHECKED} GROUP BY e.key`, [day, cut.day]);
  const kmsBefore = new Map(before.map(r => [r.version, r.n]));
  const versions = [...new Set([...kms.keys(), ...kmsBefore.keys()])];
  const { rows: known } = await db.query('SELECT key_version, address FROM hl_agent_keys WHERE key_version = ANY($1::text[])', [versions]);
  // Each key KMS counts uses of, with the addresses whose signatures it covers: an HSM key, its own; the wrap key, every
  // sealed key's.
  const byVersion = new Map(known.map(k => [k.key_version, [k.address]]));
  if (wrap) {
    // The wrap key also opens the Aster keys (signer/aster.js) and the GMX subaccount keys (signer/gmx.js) the signing
    // service keeps, one Decrypt per signature it logs (aster:…, gmx:…), so their signatures count against its Decrypts too.
    const { rows: sealed } = await db.query(
      `SELECT address FROM hl_agent_keys WHERE storage = 'envelope' AND address IS NOT NULL
       UNION SELECT address FROM aster_agent_keys WHERE address IS NOT NULL
       UNION SELECT DISTINCT signer FROM key_signatures WHERE purpose LIKE 'gmx:%'`);
    byVersion.set(wrap, sealed.map(k => k.address));
  }
  const { rows: logged } = await db.query(
    `SELECT signer,
            count(*) FILTER (WHERE created_at < $2)::int AS upto_from,
            count(*) FILTER (WHERE created_at < $3)::int AS upto_to,
            count(*) FILTER (WHERE created_at >= $4 AND created_at < $5)::int AS that_day,
            count(*) FILTER (WHERE created_at >= $6 AND created_at < $2)::int AS at_start,
            count(*) FILTER (WHERE created_at >= $4 AND created_at < $8)::int AS before_end
     FROM key_signatures WHERE signer = ANY($1::text[]) AND created_at >= $7 GROUP BY signer`,
    [[...new Set([...byVersion.values()].flat())], new Date(from.getTime() + SLACK_MS), new Date(to.getTime() + SLACK_MS), from, to,
      new Date(from.getTime() - SLACK_MS), since, new Date(to.getTime() - SLACK_MS)]);
  const loggedBy = new Map(logged.map(r => [r.signer, r]));
  const unmatched = [];
  let kmsCount = 0;
  const none = { upto_from: 0, upto_to: 0, that_day: 0, at_start: 0, before_end: 0 };
  for (const [version, addresses] of byVersion) {
    const l = addresses.map(a => loggedBy.get(a) || none).reduce((a, b) => ({
      upto_from: a.upto_from + b.upto_from, upto_to: a.upto_to + b.upto_to, that_day: a.that_day + b.that_day, at_start: a.at_start + b.at_start,
      before_end: a.before_end + b.before_end }), none);
    const address = version === wrap ? undefined : addresses[0];
    const what = version === wrap ? 'KMS opened sealed agent keys more often than RektBull signed with them' : 'KMS signed more often than RektBull asked';
    // Requests not yet signed at the day's start count only as far as they were logged around it.
    const was = Math.max((kmsBefore.get(version) || 0) - l.upto_from, -l.at_start);
    const now = was + (kms.get(version) || 0) - (l.upto_to - l.upto_from);
    if (now > Math.max(0, was)) {
      const afresh = since.getTime() === from.getTime()
        ? ` (counted afresh after ${cut.day}, which was too big to count: a request logged in its last ${SLACK_MS / 60000} minutes and signed after midnight shows here too)` : '';
      unmatched.push({ key_version: version, address, kms: kms.get(version) || 0, logged: l.that_day, excess: now, why: `${what}${afresh}` });
    }
    // Signed with sealed keys, but no Decrypt in the log, not even a refused one: the log is off or incomplete, so this
    // day shows nothing. Only requests logged before the day's last SLACK_MS count: a later one may be opened after
    // midnight.
    if (version === wrap && l.before_end > 0 && !(tried > 0) && !kms.truncated) {
      unmatched.push({ key_version: wrap, unchecked: true, kms: 0, logged: l.that_day,
        why: 'RektBull signed with sealed agent keys that day, but KMS\'s Data Access log shows no Decrypt on the wrap key: the log is off or incomplete, so that day\'s use couldn\'t be checked' });
    }
  }
  for (const [version, n] of kms) {
    kmsCount += n;
    if (version === wrap) continue;
    if (!byVersion.has(version)) unmatched.push({ key_version: version, kms: n, logged: 0, why: 'a key on the ring RektBull has no record of' });
  }
  for (const [resource, n] of imports) unmatched.push({ key_version: resource, kms: n, logged: 0, why: 'a key import on the ring, which no one is allowed' });
  for (const [what, m, truncated] of [['signatures', kms, 'signatures'], ['import entries', imports, 'imports']]) {
    if (m.truncated) {
      unmatched.push({ key_version: ring || wrap, truncated, kms: [...m.values()].reduce((a, n) => a + n, 0), logged: 0,
        why: `more than ${MAX_PAGES * 1000} ${what} on the ring that day, more than this check reads: the rest weren't counted` });
    }
  }
  const loggedCount = [...loggedBy.values()].reduce((a, r) => a + r.that_day, 0);
  return { day, kms_count: kmsCount, logged_count: loggedCount, kms_by_key: Object.fromEntries(kms), unmatched };
}

const BACKLOG_PER_PASS = 7; // days checked in one pass, oldest first

/**
 * The days still to check, oldest first: from the day the first agent key was asked for (or the first day checked, or
 * yesterday, whichever is earliest) to yesterday (once it has ended), any without a check that ran. A day that couldn't be checked stays here until it is: the later days wait for
 * it, since each day's count starts from the days before.
 */
async function dueDays(now) {
  const last = dayBefore(now);
  if (now.getTime() < last.to.getTime() + SLACK_MS) last.from = new Date(last.from.getTime() - DAY_MS); // yesterday isn't over yet
  // From the first agent key, or the first day already checked, whichever is earlier; with neither yet, from yesterday:
  // a stray key or an import on the ring is found before any agent key is made.
  const { rows: [first] } = await db.query(
    `SELECT LEAST((SELECT min(created_at) FROM hl_agent_keys), (SELECT min(created_at) FROM aster_agent_keys), (SELECT min(day)::timestamp AT TIME ZONE 'UTC' FROM kms_audit_runs), $1::timestamptz) AS at`,
    [last.from]);
  const { rows } = await db.query(
    `SELECT to_char(d, 'YYYY-MM-DD') AS day FROM generate_series(($1::timestamptz AT TIME ZONE 'UTC')::date, $2::date, interval '1 day') d
     WHERE NOT EXISTS (SELECT 1 FROM kms_audit_runs r WHERE r.day = d::date AND ${CHECKED}) ORDER BY d LIMIT $3`,
    [first.at, last.from.toISOString().slice(0, 10), BACKLOG_PER_PASS]);
  return rows.map(r => dayOf(new Date(`${r.day}T00:00:00Z`)));
}

/** Owners not yet told of a day's unmatched signatures: told now (each pass until it goes through). */
async function notifyPending() {
  const { rows } = await db.query(`SELECT to_char(day, 'YYYY-MM-DD') AS day, unmatched FROM kms_audit_runs
    WHERE ${CHECKED} AND notified_at IS NULL AND jsonb_array_length(unmatched) > 0 ORDER BY day`);
  for (const r of rows) {
    // One alert per day checked: owners' alerts are kept to one a day per kind, and a pass can find several days.
    // A day only too big to count shows nothing RektBull didn't ask for: the owners are told to look, not to stop signing.
    const onlyTruncated = r.unmatched.every(u => u.truncated || u.unchecked);
    const ok = await alert(`kms_audit_unmatched:${r.day}`,
      onlyTruncated ? 'The KMS check couldn\'t count all of a day\'s Hyperliquid agent key log' : 'KMS used Hyperliquid agent keys more often than RektBull signed',
      `On ${r.day}: ${r.unmatched.map(u => `${u.address || u.key_version}: ${u.kms} in KMS's log, ${u.logged} asked for${u.excess ? ` (${u.excess} more in all than asked for)` : ''} (${u.why})`).join('; ')}. ` +
      (onlyTruncated
        ? 'Nothing counted shows signing RektBull didn\'t ask for, but the rest of that day wasn\'t checked: look at the ring\'s audit log for that day (docs/HYPERLIQUID.md, "The agent keys"). The next day is counted afresh.'
        : 'Someone else may be signing with these keys. Remove the signing service\'s role on the agent wrap key (sealed keys) and the hl-agents key ring (HSM keys) to stop all signing (docs/HYPERLIQUID.md, "If a key may be misused"), then look into it.'));
    if (!ok) return;
    await db.query('UPDATE kms_audit_runs SET notified_at = now() WHERE day = $1', [r.day]);
  }
}

/**
 * The worker's pass, every hour, independent of whether automatic trading is on: the days not yet checked, oldest
 * first (stopping at one that can't be checked: it's tried again next pass), then any alert not yet delivered.
 */
async function tick({ now = new Date() } = {}) {
  if (!keys.ring() && !keystore.wrapKey()) return null;
  const out = [];
  for (const d of await dueDays(now)) {
    try {
      const r = await check(d);
      await db.query(
        `INSERT INTO kms_audit_runs (day, kms_count, logged_count, kms_by_key, unmatched) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (day) DO UPDATE SET checked_at = now(), kms_count = EXCLUDED.kms_count, logged_count = EXCLUDED.logged_count,
           kms_by_key = EXCLUDED.kms_by_key, unmatched = EXCLUDED.unmatched, error = NULL, notified_at = NULL`,
        [d.day, r.kms_count, r.logged_count, JSON.stringify(r.kms_by_key), JSON.stringify(r.unmatched)]);
      if (r.unmatched.length) logger.error('kms audit: agent key use RektBull didn\'t log', { day: d.day, unmatched: r.unmatched });
      else logger.info('kms audit: every agent key signature matched', { day: d.day, kms: r.kms_count, logged: r.logged_count });
      out.push(r);
    } catch (err) {
      await db.query(
        `INSERT INTO kms_audit_runs (day, kms_count, logged_count, error) VALUES ($1, 0, 0, $2)
         ON CONFLICT (day) DO UPDATE SET checked_at = now(), error = EXCLUDED.error`, [d.day, err.message]);
      logger.error('kms audit: the agent keys couldn\'t be checked against KMS\'s audit log', { day: d.day, error: err.message });
      await alert('kms_audit_failed', 'The Hyperliquid agent keys couldn\'t be checked against KMS\'s audit log',
        `The check of ${d.day} didn't run: ${err.message}. It is tried again every hour, and the days after it wait for it. Check that Data Access audit logs are on for Cloud KMS and that the worker can read them.`);
      out.push({ day: d.day, error: err.message });
      break;
    }
  }
  await notifyPending();
  return out;
}

module.exports = { tick, check, dayBefore, dueDays, kmsEntries, setTransportForTests, SOURCE };
