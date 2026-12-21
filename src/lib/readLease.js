'use strict';
/**
 * One read of a followed trader at a time (the poll's or the live feed's), as a lease on the trader's row: taken with
 * one UPDATE, renewed while the read runs, given back after it. An advisory lock would keep a pool connection for the
 * whole read, while the read itself needs others from the same pool (#203 review). A lease a stopped process held
 * lapses after LEASE_S, and the trader is read again from then.
 */
const crypto = require('crypto');
const db = require('../config/db');
const logger = require('../config/logger');

const LEASE_S = 60;
const RENEW_MS = 20_000;
const TABLES = new Set(['hl_copy_leaders', 'polymarket_copy_leaders']);

/**
 * fn() under `leader`'s lease in `table`: { taken: false } while another read of them holds it, else { taken: true,
 * value }. A trader with no row (nobody follows them) has nothing to share, so fn() runs as it is.
 */
async function withLease(table, leader, fn) {
  if (!TABLES.has(table)) throw new Error(`readLease: unknown table ${table}`);
  const me = crypto.randomUUID();
  const { rows } = await db.query(
    `UPDATE ${table} SET reading_until = now() + make_interval(secs => $2), reading_by = $3
      WHERE leader = $1 AND (reading_until IS NULL OR reading_until <= now()) RETURNING leader`, [leader, LEASE_S, me]);
  if (!rows.length) {
    const { rows: [row] } = await db.query(`SELECT 1 FROM ${table} WHERE leader = $1`, [leader]);
    if (row) return { taken: false };
    return { taken: true, value: await fn() };
  }
  const renew = setInterval(() => {
    db.query(`UPDATE ${table} SET reading_until = now() + make_interval(secs => $2) WHERE leader = $1 AND reading_by = $3`, [leader, LEASE_S, me])
      .catch(err => logger.warn('Copy read lease not renewed', { table, leader, error: err.message }));
  }, RENEW_MS);
  renew.unref();
  try {
    return { taken: true, value: await fn() };
  } finally {
    clearInterval(renew);
    await db.query(`UPDATE ${table} SET reading_until = NULL, reading_by = NULL WHERE leader = $1 AND reading_by = $2`, [leader, me])
      .catch(err => logger.warn('Copy read lease not given back (it lapses)', { table, leader, error: err.message }));
  }
}

module.exports = { LEASE_S, withLease };
