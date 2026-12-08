/**
 * The daily check of the Hyperliquid agent keys against Google Cloud KMS's own audit log (docs/HYPERLIQUID.md,
 * "The agent keys").
 *
 * The trade service writes every signature it asks KMS for to key_signatures before asking (auto.js). KMS's Data Access
 * audit log records every signature KMS actually made. Once a day, for the UTC day before, this counts KMS's
 * AsymmetricSign entries on each agent key and compares them with what RektBull logged for that key's address: a key
 * KMS signed with more often than RektBull asked is an alarm, and so is a signature on the ring by a key RektBull
 * doesn't know. So is any key import on the ring (Admin Activity log, always on): no one is given the right to import,
 * so one would mean a key whose private part someone else has had. The owners are alerted, and when a log can't be read.
 *
 * It runs in the worker, which has no KMS role: it only reads the audit log (roles/logging.privateLogViewer).
 */
const axios = require('axios');
const db = require('../config/db');
const env = require('../config/env');
const logger = require('../config/logger');
const usage = require('../providers/usage');
const keys = require('./agentKeys');

const SOURCE = 'Google Cloud KMS Data Access audit log, compared with RektBull\'s key_signatures';
const SLACK_MS = 5 * 60 * 1000; // a signature logged just before midnight may be made just after it
const MAX_PAGES = 50; // 50,000 signatures a day: past that, the check says it couldn't finish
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

/** KMS's audit log entries on the agent key ring in [from, to): a count per resource (a key version, an import job). */
async function kmsEntries(ring, from, to, { log, methods }) {
  const project = ring.split('/')[1];
  const filter = [
    `logName="projects/${project}/logs/cloudaudit.googleapis.com%2F${log}"`,
    'protoPayload.serviceName="cloudkms.googleapis.com"',
    `(${methods.map(m => `protoPayload.methodName="${m}"`).join(' OR ')})`,
    `protoPayload.resourceName:"${ring}/"`,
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
  throw new Error(`more than ${MAX_PAGES * 1000} signatures in a day: the count didn't finish`);
}

/** The UTC day before `now`, checked once it has ended (with SLACK_MS for the last signatures to be logged). */
function dayBefore(now = new Date()) {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - DAY_MS);
  return { day: start.toISOString().slice(0, 10), from: start, to: new Date(start.getTime() + DAY_MS) };
}

const alert = (kind, title, text) => require('../alerts/owners').alertOwners({ monitorKind: 'kms_audit', source: SOURCE }, kind, title, text)
  .catch(err => logger.error('kms audit: the owners couldn\'t be alerted', { error: err.message }));

/** Checks one UTC day: { day, kms_count, logged_count, unmatched }. */
async function check({ day, from, to }) {
  const ring = keys.ring();
  if (!ring) throw new Error('KMS_HL_AGENT_KEY_RING isn\'t set');
  const kms = await kmsEntries(ring, from, to, { log: 'data_access', methods: ['AsymmetricSign'] });
  const imports = await kmsEntries(ring, from, to, { log: 'activity', methods: ['CreateImportJob', 'ImportCryptoKeyVersion'] });
  const { rows: known } = await db.query('SELECT key_version, address FROM hl_agent_keys WHERE key_version = ANY($1::text[])', [[...kms.keys()]]);
  const byVersion = new Map(known.map(k => [k.key_version, k.address]));
  const { rows: logged } = await db.query(
    `SELECT signer, count(*)::int AS n FROM key_signatures WHERE signer = ANY($1::text[]) AND created_at >= $2 AND created_at < $3 GROUP BY signer`,
    [[...byVersion.values()], new Date(from.getTime() - SLACK_MS), new Date(to.getTime() + SLACK_MS)]);
  const loggedBy = new Map(logged.map(r => [r.signer, r.n]));
  const unmatched = [];
  let kmsCount = 0;
  for (const [version, n] of kms) {
    kmsCount += n;
    const address = byVersion.get(version);
    if (!address) { unmatched.push({ key_version: version, kms: n, logged: 0, why: 'a key on the ring RektBull has no record of' }); continue; }
    const mine = loggedBy.get(address) || 0;
    if (n > mine) unmatched.push({ key_version: version, address, kms: n, logged: mine, why: 'KMS signed more often than RektBull asked' });
  }
  for (const [resource, n] of imports) unmatched.push({ key_version: resource, kms: n, logged: 0, why: 'a key import on the ring, which no one is allowed' });
  return { day, kms_count: kmsCount, logged_count: [...loggedBy.values()].reduce((a, b) => a + b, 0), unmatched };
}

/** The worker's pass: yesterday, once, after it has ended. A check that couldn't run is tried again next pass. */
async function tick({ now = new Date() } = {}) {
  if (!env.hlAutoEnabled || !keys.ring()) return null;
  const d = dayBefore(now);
  if (now.getTime() < d.to.getTime() + SLACK_MS) return null;
  const { rows: [done] } = await db.query('SELECT * FROM kms_audit_runs WHERE day = $1 AND error IS NULL', [d.day]);
  if (done) return null;
  let out;
  try {
    out = await check(d);
  } catch (err) {
    await db.query(
      `INSERT INTO kms_audit_runs (day, kms_count, logged_count, error) VALUES ($1, 0, 0, $2)
       ON CONFLICT (day) DO UPDATE SET checked_at = now(), error = EXCLUDED.error`, [d.day, err.message]);
    logger.error('kms audit: the agent keys couldn\'t be checked against KMS\'s audit log', { day: d.day, error: err.message });
    await alert('kms_audit_failed', 'The Hyperliquid agent keys couldn\'t be checked against KMS\'s audit log',
      `The check of ${d.day} didn't run: ${err.message}. It is tried again every hour. Check that Data Access audit logs are on for Cloud KMS and that the worker can read them.`);
    return { day: d.day, error: err.message };
  }
  await db.query(
    `INSERT INTO kms_audit_runs (day, kms_count, logged_count, unmatched) VALUES ($1, $2, $3, $4)
     ON CONFLICT (day) DO UPDATE SET checked_at = now(), kms_count = EXCLUDED.kms_count, logged_count = EXCLUDED.logged_count, unmatched = EXCLUDED.unmatched, error = NULL`,
    [d.day, out.kms_count, out.logged_count, JSON.stringify(out.unmatched)]);
  if (out.unmatched.length) {
    logger.error('kms audit: signatures RektBull didn\'t ask for', { day: d.day, unmatched: out.unmatched });
    await alert('kms_audit_unmatched', 'KMS made Hyperliquid agent signatures RektBull didn\'t ask for',
      `On ${d.day}: ${out.unmatched.map(u => `${u.address || u.key_version}: ${u.kms} in KMS's log, ${u.logged} asked for (${u.why})`).join('; ')}. ` +
      'Someone else may be signing with these keys. Remove the trade service\'s role on the hl-agents key ring to stop all signing (docs/HYPERLIQUID.md, "The agent keys"), then look into it.');
  } else {
    logger.info('kms audit: every agent key signature matched', { day: d.day, kms: out.kms_count, logged: out.logged_count });
  }
  return out;
}

module.exports = { tick, check, dayBefore, kmsEntries, setTransportForTests, SOURCE };
