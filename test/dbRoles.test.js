/**
 * The database users' rights (deploy/db-grants.sql, docs/DEPLOY.md "The database users"), as the migration job leaves
 * them: no running service's user can change a table's shape or its own rights, and each reads and writes only its own
 * rows. The same file, applied to users of this run's own (test/helpers/dbRoles.js), so what's tested is what's deployed.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const DB = process.env.TEST_DATABASE_URL;
if (DB) process.env.DATABASE_URL = DB;
const skip = !DB && 'set TEST_DATABASE_URL to run';

test.after(() => DB && require('../src/config/db').getPool().end());

async function setup(t) {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  const ledger = require('../src/signer/ledger');
  await ledger.resetForTests();
  await ledger.migrate();
  t.after(() => ledger.end());
  return { db, roles: await require('./helpers/dbRoles').withRoles(t, db) };
}

const refused = (roles, role, sql, why) => assert.rejects(roles.query(role, sql), err => err.code === '42501', `${role}: ${why}: ${sql}`);
const allowed = async (roles, role, sql, params) => { await roles.query(role, sql, params); };

test('no running service can change a table, a function or anyone\'s rights', { skip }, async t => {
  const { roles } = await setup(t);
  for (const role of ['app', 'signer', 'checks', 'kms_audit']) {
    await refused(roles, role, 'CREATE TABLE public.sneaky (x int)', 'made a table');
    await refused(roles, role, 'CREATE SCHEMA sneaky', 'made a schema');
    await refused(roles, role, 'ALTER TABLE public.accounts ADD COLUMN sneaky int', 'changed a table');
    await refused(roles, role, 'DROP TABLE public.key_signatures', 'dropped a table');
    await refused(roles, role, 'TRUNCATE public.key_signatures', 'emptied a table');
    await refused(roles, role, 'CREATE FUNCTION public.sneaky() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$', 'made a function');
    await refused(roles, role, 'CREATE TABLE signer.sneaky (x int)', 'made a table in the signing service\'s schema');
    await refused(roles, role, 'ALTER TABLE signer.hl_signatures ADD COLUMN sneaky int', 'changed the signing service\'s record');
    await refused(roles, role, 'CREATE TABLE kms_audit.sneaky (x int)', 'made a table in the check\'s schema');
    await refused(roles, role, 'CREATE OR REPLACE VIEW signer.key_uses AS SELECT NULL::text AS signer, NULL::text AS key_version, now() AS signed_at', 'replaced the view the check counts');
    // Which migrations ran: read only (requireApplied), written only by the migration job.
    await refused(roles, role, `INSERT INTO public.schema_migrations (name) VALUES ('999_sneaky.sql')`, 'marked a migration applied');
    await refused(roles, role, `INSERT INTO signer.schema_migrations (name) VALUES ('999_sneaky.sql')`, 'marked a signer migration applied');
  }
});

test('the app: the main schema\'s rows, never the checks service\'s record, the signing service\'s or the KMS check\'s', { skip }, async t => {
  const { roles } = await setup(t);
  await allowed(roles, 'app', `INSERT INTO accounts (wallet) VALUES ('0x' || md5(random()::text))`);
  await allowed(roles, 'app', 'SELECT count(*) FROM accounts');
  await allowed(roles, 'app', 'SELECT name FROM schema_migrations LIMIT 1');
  await allowed(roles, 'app', `INSERT INTO key_signatures (signer, digest, purpose) VALUES ('0x', '0x', 'test')`);
  await refused(roles, 'app', 'SELECT * FROM check_decisions', 'read the checks service\'s record');
  await refused(roles, 'app', `INSERT INTO check_decisions (chain, target, coin, venue, verdict) VALUES ('base', 'b', 'c', 'zeroex', 'signed')`, 'added a "signed" decision');
  for (const sql of ['SELECT * FROM signer.hl_signatures', 'SELECT * FROM signer.hl_terms', 'SELECT * FROM signer.key_uses', `INSERT INTO signer.hl_key_ends (key_version, why) VALUES ('v', 'x')`]) {
    await refused(roles, 'app', sql, 'touched the signing service\'s schema');
  }
  await refused(roles, 'app', 'SELECT * FROM kms_audit.runs', 'read the KMS check\'s results');
  await refused(roles, 'app', `INSERT INTO kms_audit.runs (day, kms_count, logged_count) VALUES ('2026-01-01', 0, 0)`, 'marked a day checked');
});

test('the signing service: its own schema\'s rows, and in the main one only the signature log and its provider count', { skip }, async t => {
  const { roles } = await setup(t);
  await allowed(roles, 'signer', `INSERT INTO signer.hl_signatures (agent, account, digest, kind, action) VALUES ('0x', '0x', '0x', 'open', '{}')`);
  await allowed(roles, 'signer', `INSERT INTO signer.hl_key_ends (key_version, why) VALUES ('projects/p/locations/l/keyRings/r/cryptoKeys/k/cryptoKeyVersions/1', 'test')`);
  await allowed(roles, 'signer', 'SELECT name FROM signer.schema_migrations LIMIT 1');
  await allowed(roles, 'signer', `INSERT INTO key_signatures (signer, digest, purpose) VALUES ('0x', '0x', 'test')`);
  await refused(roles, 'signer', 'SELECT * FROM public.key_signatures', 'read the signature log (it only adds to it)');
  await refused(roles, 'signer', 'SELECT * FROM public.accounts', 'read the accounts');
  await refused(roles, 'signer', 'SELECT * FROM hl_auto_grants', 'read the trade service\'s grants');
  await refused(roles, 'signer', 'SELECT * FROM check_decisions', 'read the checks service\'s record');
  await refused(roles, 'signer', `INSERT INTO kms_audit.runs (day, kms_count, logged_count) VALUES ('2026-01-01', 0, 0)`, 'marked a day checked');
});

test('the checks service: its own record (added to, never rewritten), the signature log and its provider count', { skip }, async t => {
  const { roles } = await setup(t);
  await allowed(roles, 'checks', `INSERT INTO check_decisions (chain, target, coin, venue, verdict) VALUES ('base', 'b', 'c', 'zeroex', 'refused')`);
  await allowed(roles, 'checks', 'SELECT * FROM check_decisions');
  await refused(roles, 'checks', `UPDATE check_decisions SET verdict = 'signed'`, 'rewrote a decision');
  await refused(roles, 'checks', 'DELETE FROM check_decisions', 'deleted a decision');
  await allowed(roles, 'checks', `INSERT INTO key_signatures (signer, digest, purpose) VALUES ('0x', '0x', 'test')`);
  await refused(roles, 'checks', 'SELECT * FROM public.accounts', 'read the accounts');
  await refused(roles, 'checks', 'SELECT * FROM signer.hl_signatures', 'read the signing service\'s record');
  await refused(roles, 'checks', 'SELECT * FROM kms_audit.runs', 'read the KMS check\'s results');
});

test('the KMS check: the signing service\'s two views and its own results, nothing else', { skip }, async t => {
  const { roles } = await setup(t);
  await allowed(roles, 'kms_audit', 'SELECT * FROM signer.key_uses LIMIT 1');
  await allowed(roles, 'kms_audit', 'SELECT * FROM signer.key_start');
  await allowed(roles, 'kms_audit', `INSERT INTO kms_audit.runs (day, kms_count, logged_count) VALUES ('2026-01-01', 0, 0)`);
  await allowed(roles, 'kms_audit', `UPDATE kms_audit.runs SET notified_at = now() WHERE day = '2026-01-01'`);
  await refused(roles, 'kms_audit', 'DELETE FROM kms_audit.runs', 'deleted its results');
  for (const table of ['signer.hl_signatures', 'signer.aster_signatures', 'signer.gmx_signatures', 'signer.agent_keys', 'signer.hl_terms']) {
    await refused(roles, 'kms_audit', `SELECT * FROM ${table}`, 'read the signing service\'s tables, not only the views');
  }
  await refused(roles, 'kms_audit', `INSERT INTO signer.hl_signatures (agent, account, digest, kind, action) VALUES ('0x', '0x', '0x', 'open', '{}')`, 'added to the signing service\'s record');
  await refused(roles, 'kms_audit', 'SELECT * FROM public.accounts', 'read the accounts');
  await refused(roles, 'kms_audit', 'SELECT * FROM public.key_signatures', 'read the signature log');
});

test('the image carries what the migration job reads: both migration sets and the grants file (#255 review)', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const root = path.join(__dirname, '..');
  const copied = fs.readFileSync(path.join(root, 'Dockerfile'), 'utf8').split('\n')
    .map(l => /^COPY\s+(\S+)\s+(\S+)/.exec(l)).filter(Boolean).map(m => path.posix.normalize(m[2].replace(/^\.\//, '')));
  const { GRANTS } = require('../src/config/migrate');
  for (const need of ['migrations', 'migrations-signer', path.relative(root, GRANTS)]) {
    assert.ok(copied.includes(need), `the Dockerfile copies ${need} (it copies ${copied.join(', ')})`);
  }
});
