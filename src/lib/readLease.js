'use strict';
/**
 * One read of a followed trader at a time (the poll's or the live feed's), as a lease on the trader's row: taken with
 * one UPDATE, renewed while the read runs, given back after it. An advisory lock would keep a pool connection for the
 * whole read, while the read itself needs others from the same pool (#203 review). A lease a stopped process held
 * lapses after LEASE_S, and the trader is read again from then.
 *
 * A lease that lapsed while its read ran (a process paused past LEASE_S) may already be another read's, so the read's
 * own writes are fenced (#206 review): `lease.fence(c)` inside a write's transaction renews the lease only while it's
 * still this read's, and takes the trader's row lock until that transaction commits, so no other read can take the
 * lease in between; otherwise it throws LeaseLost, the transaction rolls back, and the read ends having written nothing
 * more.
 *
 * A write that can't go in a transaction (an order posted to an exchange) checks `lease.held()` just before it's sent:
 * it throws LeaseLost unless the last fence started under LEASE_S - POST_MARGIN_S ago, from before the fence's query was
 * sent, by both this process's monotonic clock (which a clock change can't move) and the wall clock (which keeps
 * counting while the machine is suspended, when the monotonic one stops), whichever says longer. The lease then has at least POST_MARGIN_S left in the database, so no
 * other read can have taken it when the write goes out (#206 review).
 */
const crypto = require('crypto');
const db = require('../config/db');
const { ident } = require('./sqlText'); // the table's name, only one of TABLES
const logger = require('../config/logger');

const LEASE_S = 60;
const RENEW_MS = 20_000;
const POST_MARGIN_S = 15;
const TABLES = new Set(['hl_copy_leaders', 'polymarket_copy_leaders']);

class LeaseLost extends Error {}

/** A read with nothing to fence (no row: nobody follows the trader yet). */
const UNFENCED = { fence: async () => {}, held: () => {} };

/**
 * fn(lease) under `leader`'s lease in `table`: { taken: false } while another read of them holds it, else { taken: true,
 * value }, or { taken: true, lost: true } when a write found the lease gone (lease.fence). A trader with no row (nobody
 * follows them) has nothing to share, so fn() runs as it is.
 */
async function withLease(table, leader, fn) {
  if (!TABLES.has(table)) throw new Error(`readLease: unknown table ${ident(table, TABLES)}`);
  const me = crypto.randomUUID();
  const { rows } = await db.query(
    `UPDATE ${ident(table, TABLES)} SET reading_until = now() + make_interval(secs => $2), reading_by = $3
      WHERE leader = $1 AND (reading_until IS NULL OR reading_until <= now()) RETURNING leader`, [leader, LEASE_S, me]);
  if (!rows.length) {
    const { rows: [row] } = await db.query(`SELECT 1 FROM ${ident(table, TABLES)} WHERE leader = $1`, [leader]);
    if (row) return { taken: false };
    return { taken: true, value: await fn(UNFENCED) };
  }
  let fencedAt = null; // [performance.now(), Date.now()] as the last fence that held was sent
  const lease = {
    async fence(c = db) {
      const at = [performance.now(), Date.now()];
      const { rows: mine } = await c.query(
        `UPDATE ${ident(table, TABLES)} SET reading_until = now() + make_interval(secs => $2) WHERE leader = $1 AND reading_by = $3 AND reading_until > now() RETURNING 1`,
        [leader, LEASE_S, me]);
      if (!mine.length) throw new LeaseLost(`the read lease on ${leader} lapsed`);
      fencedAt = at;
    },
    held() {
      const since = fencedAt && Math.max(performance.now() - fencedAt[0], Date.now() - fencedAt[1]);
      if (fencedAt === null || since >= (LEASE_S - POST_MARGIN_S) * 1000) {
        throw new LeaseLost(`the read lease on ${leader} was last confirmed too long ago to send`);
      }
    },
  };
  const renew = setInterval(() => {
    db.query(`UPDATE ${ident(table, TABLES)} SET reading_until = now() + make_interval(secs => $2) WHERE leader = $1 AND reading_by = $3`, [leader, LEASE_S, me])
      .catch(err => logger.warn('Copy read lease not renewed', { table, leader, error: err.message }));
  }, RENEW_MS);
  renew.unref();
  try {
    return { taken: true, value: await fn(lease) };
  } catch (err) {
    if (!(err instanceof LeaseLost)) throw err;
    logger.warn('Copy read stopped: its lease lapsed, and another read may have it', { table, leader });
    return { taken: true, lost: true };
  } finally {
    clearInterval(renew);
    await db.query(`UPDATE ${ident(table, TABLES)} SET reading_until = NULL, reading_by = NULL WHERE leader = $1 AND reading_by = $2`, [leader, me])
      .catch(err => logger.warn('Copy read lease not given back (it lapses)', { table, leader, error: err.message }));
  }
}

module.exports = { LEASE_S, POST_MARGIN_S, LeaseLost, UNFENCED, withLease };
