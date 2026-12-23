const { Pool } = require('pg');
const env = require('./env');
const logger = require('./logger');

let pool = null;
let holdPool = null;
const HOLD_POOL_MAX = 4;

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

/**
 * A second, small pool, only for the transactions that hold rows while a venue answers (holdTx). What such a
 * transaction writes meanwhile, it writes through the main pool, so the write is kept even if the hold's own
 * transaction is lost (an order's hash, kept before it's signed). With one pool, a few holds that each wait for a second
 * client to write could take every client and wait for each other forever (#216 review); from their own pool, a hold
 * never waits for another hold to give a client back, only for the main pool. Idle, it doesn't keep the process up.
 */
function getHoldPool() {
  if (!env.databaseUrl) throw new NoDatabaseError();
  if (!holdPool) holdPool = new Pool({ connectionString: env.databaseUrl, max: HOLD_POOL_MAX, allowExitOnIdle: true });
  return holdPool;
}

const query = (text, params) => getPool().query(text, params);

/** Runs fn(client) inside one transaction; rolls back if it throws. */
const tx = fn => inTx(getPool(), fn);

/** The hold's connection was lost: its rows are no longer held, so nothing may be signed or sent under it. */
class HoldLost extends Error {
  constructor(cause) { super(`the hold on its rows was lost (${cause?.message || 'connection lost'})`); this.name = 'HoldLost'; }
}

/**
 * A transaction on the hold pool (getHoldPool) that holds rows (FOR SHARE) while an order is sent and answered. fn's
 * other reads and writes go through the main pool as usual. The hold itself only reads and locks, so once fn has
 * returned, a COMMIT that fails loses nothing: fn's result stands, and a confirmed order is never taken for an unknown
 * one (#216 review). A connection lost while held fails the hold's next query, never the process.
 *
 * fn(client, alive): alive() resolves only while the hold still holds its rows (its connection answers), and throws
 * HoldLost otherwise. A lost connection releases the rows, so a stop may already have gone through: senders call it just
 * before signing and just before posting, and send nothing once it throws (#216 review).
 */
async function holdTx(fn) {
  const client = await getHoldPool().connect();
  let broken;
  const onError = err => { broken = err; };
  client.on('error', onError);
  const alive = async () => {
    if (broken) throw new HoldLost(broken);
    try { await client.query('SELECT 1'); } catch (err) { broken = broken || err; throw new HoldLost(err); }
  };
  try {
    await client.query('BEGIN');
    let out;
    try {
      out = await fn(client, alive);
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    }
    try {
      await client.query('COMMIT');
    } catch (err) {
      broken = err;
      logger.warn('a hold ended without its COMMIT; it held rows only, so its order\'s answer stands', { error: err.message });
    }
    return out;
  } finally {
    client.removeListener('error', onError);
    client.release(broken);
  }
}

async function inTx(p, fn) {
  const client = await p.connect();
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

module.exports = { query, tx, holdTx, getPool, getHoldPool, NoDatabaseError, HoldLost };
