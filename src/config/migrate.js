/**
 * The main schema's migrations: migrations/*.sql in name order, each once.
 *
 * In production they're applied only by the migration job (SERVICE_ROLE=migrate, cloudbuild.yaml), under the migration
 * user (rektbull_owner, docs/DEPLOY.md "The database users"), which then applies the users' rights
 * (deploy/db-grants.sql). No running service holds that user: each only checks at start that every migration ran
 * (requireApplied), and can read and write rows, never create or change a table. In one-process development and tests
 * (SERVICE_ROLE=all) they're applied at start. `npm run db:migrate`.
 */
const fs = require('fs');
const path = require('path');
const db = require('./db');
const { ident } = require('../lib/sqlText'); // the record's table, only one of the two
const logger = require('./logger');

const DIR = path.join(__dirname, '..', '..', 'migrations');
const GRANTS = path.join(__dirname, '..', '..', 'deploy', 'db-grants.sql');
const files = dir => fs.readdirSync(dir).filter(f => f.endsWith('.sql')).sort();

async function migrate() {
  await db.query('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())');
  const { rows } = await db.query('SELECT name FROM schema_migrations');
  const done = new Set(rows.map(r => r.name));
  for (const file of files(DIR)) {
    if (done.has(file)) continue;
    const sql = fs.readFileSync(path.join(DIR, file), 'utf8');
    await db.tx(async c => {
      await c.query(sql);
      await c.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
    });
    logger.info(`applied ${file}`);
  }
}

/** The migrations not yet applied to `query`'s database (`table`: its record of them), by name. */
async function pendingIn(query, table, dir) {
  let done;
  try {
    done = new Set((await query(`SELECT name FROM ${ident(table, ['schema_migrations', 'signer.schema_migrations'])}`)).rows.map(r => r.name));
  } catch (err) {
    if (err.code === '42P01') return files(dir); // no record yet: none ran
    throw err;
  }
  return files(dir).filter(f => !done.has(f));
}

/** Refuses to start a service on a schema the migration job hasn't brought up to this build's. */
async function requireApplied() {
  const left = await pendingIn((t, p) => db.query(t, p), 'schema_migrations', DIR);
  if (left.length) throw new Error(`the database is missing this build's migrations (${left.slice(0, 5).join(', ')}${left.length > 5 ? ` and ${left.length - 5} more` : ''}): the migration job applies them before the services are deployed (docs/DEPLOY.md, "The database users")`);
}

/** The database users' rights (deploy/db-grants.sql), applied by the migration job after the migrations. */
async function grants() {
  await db.query(fs.readFileSync(GRANTS, 'utf8'));
  logger.info('applied deploy/db-grants.sql');
}

if (require.main === module) {
  migrate().then(() => process.exit(0)).catch(err => { logger.error('migration failed', { error: err.message }); process.exit(1); });
}

module.exports = { migrate, requireApplied, pendingIn, grants, GRANTS };
