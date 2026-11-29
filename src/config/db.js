const { Pool } = require('pg');
const env = require('./env');

let pool = null;

/**
 * A route that needs the database on a server without one: a plain refusal (503, its message shown as is by
 * app.errorHandler), not a crash reported as "Something went wrong on our side".
 */
class NoDatabaseError extends Error {
  constructor() {
    super('This needs RektBull\'s database, which isn\'t set up on this server (DATABASE_URL).');
    this.status = 503;
    this.isNoDatabase = true;
  }
}

function getPool() {
  if (!env.databaseUrl) throw new NoDatabaseError();
  if (!pool) pool = new Pool({ connectionString: env.databaseUrl, max: 10 });
  return pool;
}

const query = (text, params) => getPool().query(text, params);

/** Runs fn(client) inside one transaction; rolls back if it throws. */
async function tx(fn) {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { query, tx, getPool, NoDatabaseError };
