/**
 * The signing service's own records (migrations-signer/), in the `signer` schema, reached under its own database role
 * (SIGNER_DATABASE_URL) in production: the terms each user signed, the opens it signed (what counts against the 24-hour
 * limit) and every signature. No other service holds that role, so a trade service that's been taken over can't loosen
 * a user's terms or forget what was spent.
 *
 * In one-process development and tests (SERVICE_ROLE=all, no SIGNER_DATABASE_URL), the schema lives in DATABASE_URL,
 * and its migrations are applied on first use. Otherwise only the migration job applies them (SERVICE_ROLE=migrate,
 * under the migration user, which owns the schema; docs/DEPLOY.md "The database users"): this service's own role can
 * read and write its rows, never change a table, and it only checks that every migration ran before it signs.
 */
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const env = require('../config/env');
const logger = require('../config/logger');

const ACCOUNT_LOCK_ID = 727061; // with the account: one open at a time per account passes the 24-hour check (test/advisoryLocks.test.js)
let pool = null;
let ready = null;

class LedgerUnavailable extends Error {
  constructor(m) { super(m); this.status = 503; this.code = 'signer_ledger_unavailable'; }
}

function url() {
  if (env.signerDatabaseUrl) return env.signerDatabaseUrl;
  if ((env.serviceRole === 'all' || env.serviceRole === 'migrate') && env.databaseUrl) return env.databaseUrl;
  throw new LedgerUnavailable('The signing service has no database of its own (SIGNER_DATABASE_URL), so it signs nothing.');
}

function getPool() {
  if (!pool) pool = new Pool({ connectionString: url(), max: 5 });
  return pool;
}

/** Applies migrations-signer/*.sql in name order, each once (its own record of them, in the signer schema). */
async function migrate() {
  const p = getPool();
  await p.query('CREATE SCHEMA IF NOT EXISTS signer');
  await p.query('CREATE TABLE IF NOT EXISTS signer.schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())');
  const dir = path.join(__dirname, '..', '..', 'migrations-signer');
  const done = new Set((await p.query('SELECT name FROM signer.schema_migrations')).rows.map(r => r.name));
  for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) {
    if (done.has(file)) continue;
    await tx(async c => {
      await c.query(fs.readFileSync(path.join(dir, file), 'utf8'));
      await c.query('INSERT INTO signer.schema_migrations (name) VALUES ($1)', [file]);
    }, { skipReady: true });
    logger.info(`signer: applied ${file}`);
  }
}

const DIR = path.join(__dirname, '..', '..', 'migrations-signer');
/** Refuses to sign on a schema the migration job hasn't brought up to this build's. */
async function requireApplied() {
  const left = await require('../config/migrate').pendingIn((t, p) => getPool().query(t, p), 'signer.schema_migrations', DIR);
  if (left.length) throw new LedgerUnavailable(`The signing service's records are missing this build's migrations (${left.join(', ')}): the migration job applies them (docs/DEPLOY.md, "The database users").`);
}
const ensure = () => { ready = ready || (env.serviceRole === 'all' ? migrate() : requireApplied()).catch(err => { ready = null; throw err; }); return ready; };

async function query(text, params) {
  await ensure();
  return getPool().query(text, params);
}

async function tx(fn, { skipReady = false } = {}) {
  if (!skipReady) await ensure();
  const c = await getPool().connect();
  try {
    await c.query('BEGIN');
    const out = await fn(c);
    await c.query('COMMIT');
    return out;
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}

/* ── terms ── */

/** The latest terms stored for this agent, or null. */
async function terms(agent) {
  const { rows: [r] } = await query('SELECT * FROM signer.hl_terms WHERE agent = $1', [String(agent).toLowerCase()]);
  return r || null;
}

/**
 * Stores terms the user signed, unless the stored ones were signed later (or at the same time): an older signing can
 * never replace a newer one. Returns { stored, current }.
 */
async function storeTerms({ agent, account, terms: t, chainId, signature }) {
  const { rows } = await query(
    `INSERT INTO signer.hl_terms (agent, account, terms, chain_id, signature, issued_at) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (agent) DO UPDATE SET terms = EXCLUDED.terms, chain_id = EXCLUDED.chain_id, signature = EXCLUDED.signature,
       issued_at = EXCLUDED.issued_at, received_at = now()
     WHERE signer.hl_terms.issued_at < EXCLUDED.issued_at AND signer.hl_terms.account = EXCLUDED.account
     RETURNING *`,
    [agent, account, JSON.stringify(t), chainId, signature, t.issuedAt]);
  return { stored: rows.length > 0, current: rows[0] || await terms(agent) };
}

/* ── opens and the 24-hour limit ── */

/**
 * What this account's automatic opens used of the last 24 hours: what filled, where Hyperliquid has said, and the full
 * notional while it hasn't. c: the transaction holding the account's lock.
 */
async function usedToday(c, account) {
  const { rows: [r] } = await c.query(
    `SELECT COALESCE(SUM(COALESCE(filled_usd, notional_usd)), 0) AS used FROM signer.hl_opens WHERE account = $1 AND signed_at > now() - interval '24 hours'`,
    [account]);
  return Number(r.used);
}

/**
 * Inside a transaction: whether the terms in force for this agent are still the ones signed at `issuedAt`, holding their
 * row until the transaction ends, so newer terms (storeTerms) wait for a signature checked against the older ones.
 */
async function termsStill(c, agent, issuedAt) {
  const { rows: [r] } = await c.query('SELECT issued_at FROM signer.hl_terms WHERE agent = $1 FOR UPDATE', [String(agent).toLowerCase()]);
  return !!r && Number(r.issued_at) === Number(issuedAt);
}

/** Runs fn(c) holding this account's lock, in one transaction. */
function withAccount(account, fn) {
  return tx(async c => {
    await c.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [ACCOUNT_LOCK_ID, account]);
    return fn(c);
  });
}

/** Opens this account signed that can no longer change and haven't been read back yet. */
async function unsettled(account, limit = 20) {
  const { rows } = await query(
    `SELECT * FROM signer.hl_opens WHERE account = $1 AND settled_at IS NULL AND expires_at < now() - interval '15 seconds'
       AND signed_at > now() - interval '24 hours' ORDER BY signed_at LIMIT $2`, [account, limit]);
  return rows;
}

async function settle(cloid, filledUsd) {
  await query('UPDATE signer.hl_opens SET filled_usd = $2, settled_at = now() WHERE cloid = $1 AND settled_at IS NULL', [cloid, filledUsd]);
}

async function logSignature(c, { agent, account, digest, kind, action, checks, keyVersion = null }) {
  await (c || { query }).query(
    'INSERT INTO signer.hl_signatures (agent, account, digest, kind, action, checks, key_version) VALUES ($1, $2, $3, $4, $5, $6, $7)',
    [agent, account, digest, kind, JSON.stringify(action), checks ? JSON.stringify(checks) : null, keyVersion]);
}

/* ── GMX (signer/gmx.js) ── */

async function gmxTerms(subaccount) {
  const { rows: [r] } = await query('SELECT * FROM signer.gmx_terms WHERE subaccount = $1', [String(subaccount).toLowerCase()]);
  return r || null;
}

/** As storeTerms, for a GMX subaccount key. */
async function storeGmxTerms({ subaccount, account, terms: t, chainId, signature }) {
  const { rows } = await query(
    `INSERT INTO signer.gmx_terms (subaccount, account, terms, chain_id, signature, issued_at) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (subaccount) DO UPDATE SET terms = EXCLUDED.terms, chain_id = EXCLUDED.chain_id, signature = EXCLUDED.signature,
       issued_at = EXCLUDED.issued_at, received_at = now()
     WHERE signer.gmx_terms.issued_at < EXCLUDED.issued_at AND signer.gmx_terms.account = EXCLUDED.account
     RETURNING *`,
    [subaccount, account, JSON.stringify(t), chainId, signature, t.issuedAt]);
  return { stored: rows.length > 0, current: rows[0] || await gmxTerms(subaccount) };
}

/** As termsStill, for a GMX subaccount key. */
async function gmxTermsStill(c, subaccount, issuedAt) {
  const { rows: [r] } = await c.query('SELECT issued_at FROM signer.gmx_terms WHERE subaccount = $1 FOR UPDATE', [String(subaccount).toLowerCase()]);
  return !!r && Number(r.issued_at) === Number(issuedAt);
}

/** What this account's automatic GMX opens signed in the last 24 hours add up to, in dollars of size. Under its lock. */
async function gmxUsedToday(c, account) {
  const { rows: [r] } = await c.query(
    `SELECT COALESCE(SUM(size_usd), 0) AS used FROM signer.gmx_opens WHERE account = $1 AND signed_at > now() - interval '24 hours'`, [account]);
  return Number(r.used);
}

/** Logs a GMX signature before it's made; returns its row's id (the signed transaction is added to it, keptGmxSigned). */
async function logGmxSignature(c, { subaccount, account, txHash, kind, tx, checks, termsIssuedAt = null, intent = null }) {
  const { rows: [r] } = await (c || { query }).query(
    `INSERT INTO signer.gmx_signatures (subaccount, account, tx_hash, kind, tx, checks, nonce, terms_issued_at, intent) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING id`,
    [subaccount, account, txHash, kind, JSON.stringify(tx, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)), checks ? JSON.stringify(checks) : null,
      Number(tx.nonce), termsIssuedAt, intent]);
  return r.id;
}

/** The signed transaction, kept with its log row: this service alone sends it (signer/gmx.js). */
async function keptGmxSigned(c, id, raw, sentHash) {
  await c.query('UPDATE signer.gmx_signatures SET raw = $2, sent_hash = $3 WHERE id = $1', [id, raw, sentHash]);
}

/** Tests: drops the schema, so the next call applies the migrations again. */
async function resetForTests() {
  await getPool().query('DROP SCHEMA IF EXISTS signer CASCADE');
  ready = null;
}
async function end() { if (pool) await pool.end(); pool = null; ready = null; }

module.exports = { query, tx, migrate, requireApplied, terms, storeTerms, termsStill, usedToday, withAccount, unsettled, settle, logSignature, gmxTerms, storeGmxTerms, gmxTermsStill, gmxUsedToday, logGmxSignature, keptGmxSigned, resetForTests, end, LedgerUnavailable, ACCOUNT_LOCK_ID };
