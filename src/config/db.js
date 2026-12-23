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

/**
 * probeMs: how long alive() waits for the hold's connection to answer. idleMaxS: how long the server lets a hold sit idle
 * before it ends it, above the longest order a hold covers (Polymarket's 15-second post; an Aster opening, its read-back
 * and its exits, 10 seconds each).
 */
const HOLD = { probeMs: 2000, idleMaxS: 90 };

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
  // Bounded (#216 review): a half-open connection never answers, so a probe that takes longer than HOLD.probeMs counts
  // as lost. Its query may still be queued on the client, so nothing more is sent on it and it's discarded on release.
  const alive = async () => {
    if (broken) throw new HoldLost(broken);
    let timer;
    const late = new Promise((_, fail) => { timer = setTimeout(() => fail(new Error(`no answer within ${HOLD.probeMs} ms`)), HOLD.probeMs); });
    try { await Promise.race([client.query('SELECT 1'), late]); } catch (err) { broken = broken || err; throw new HoldLost(err); } finally { clearTimeout(timer); }
  };
  try {
    await client.query('BEGIN');
    // The server ends a hold left idle longer than any order takes (HOLD.idleMaxS), so a connection lost without the
    // server seeing it can't keep its rows held (and a stop waiting) until TCP gives up on it.
    await client.query(`SELECT set_config('idle_in_transaction_session_timeout', $1, true)`, [`${Number(HOLD.idleMaxS)}s`]);
    let out;
    try {
      out = await fn(client, alive);
    } catch (err) {
      if (!broken) await client.query('ROLLBACK').catch(() => {});
      throw err;
    }
    if (broken) {
      logger.warn('a hold ended after its connection was lost; it held rows only, so its order\'s answer stands', { error: broken.message });
      return out;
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

module.exports = { query, tx, holdTx, getPool, getHoldPool, NoDatabaseError, HoldLost, HOLD };
