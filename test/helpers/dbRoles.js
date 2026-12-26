/**
 * The production database users (docs/DEPLOY.md, "The database users") in the test database: each made under a name of
 * this run's own (roles are the whole server's), given exactly the rights deploy/db-grants.sql gives, as the migration
 * job applies them after the migrations. Needs the test database's user to be able to create roles (CI's is the
 * server's superuser). Returns { url(role), query(role, sql, params), names }, and drops the roles afterwards.
 */
const crypto = require('crypto');
const fs = require('fs');
const { Pool } = require('pg');
const { GRANTS } = require('../../src/config/migrate');

const ROLES = ['app', 'signer', 'checks', 'kms_audit'];

async function withRoles(t, db) {
  const tag = `rbt${crypto.randomBytes(4).toString('hex')}`;
  const names = Object.fromEntries(ROLES.map(r => [r, `${tag}_${r}`]));
  const password = crypto.randomBytes(12).toString('hex');
  for (const n of Object.values(names)) await db.query(`CREATE ROLE ${n} LOGIN PASSWORD '${password}'`);
  // The production file, with this run's names for the users.
  const sql = fs.readFileSync(GRANTS, 'utf8').replace(/\brektbull_(app|signer|checks|kms_audit)\b/g, (_m, r) => names[r]);
  await db.query(sql);
  const base = new URL(process.env.TEST_DATABASE_URL);
  const pools = new Map();
  const url = role => { const u = new URL(base); u.username = names[role]; u.password = password; return u.toString(); };
  const pool = role => { if (!pools.has(role)) pools.set(role, new Pool({ connectionString: url(role), max: 1 })); return pools.get(role); };
  t.after(async () => {
    for (const p of pools.values()) await p.end();
    for (const n of Object.values(names)) await db.query(`DROP OWNED BY ${n}; DROP ROLE ${n}`);
  });
  return { names, url, query: (role, text, params) => pool(role).query(text, params) };
}

module.exports = { withRoles, ROLES };
