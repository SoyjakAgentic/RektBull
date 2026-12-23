'use strict';
const test = require('node:test');
const assert = require('node:assert');

const DB = process.env.TEST_DATABASE_URL;
if (DB) process.env.DATABASE_URL = DB;

// The holds that keep a key's or a grant's rows read while an order is sent (OPEN_ITEMS 9) take their client from their
// own pool, and write through the main one (#216 review): with one pool, holds that each wait for a second client could
// take every client and wait for each other forever, and orders and stops would stall.
test('holds still finish with the main pool nearly all taken', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const db = require('../src/config/db');
  const auto = require('../src/polymarket/auto');
  const pool = db.getPool();
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  t.after(async () => { await pool.end(); await db.getHoldPool().end(); });
  // Nine of the main pool's ten clients taken, as listeners and stream locks keep theirs.
  const taken = await Promise.all(Array.from({ length: pool.options.max - 1 }, () => pool.connect()));
  try {
    const hold = () => auto.withKeyHeld('00000000-0000-0000-0000-000000000000', null, async () => {
      await new Promise(r => setTimeout(r, 50)); // the others start their holds meanwhile
      return (await db.query('SELECT 1 AS one')).rows[0].one; // a write through the main pool, as an order's hash is kept
    });
    const all = Promise.all([hold(), hold(), hold(), hold()]);
    const late = new Promise(r => setTimeout(() => r('stuck'), 5000).unref());
    assert.deepStrictEqual(await Promise.race([all, late]), [1, 1, 1, 1], 'every hold finishes');
  } finally {
    for (const c of taken) c.release();
  }
});

// A hold only reads and locks: once fn has its answer (a venue confirmed the order), a COMMIT that fails loses nothing,
// so the answer stands, never taken for unknown (#216 review). fn's own failure still fails it.
test('a hold whose COMMIT fails after fn returned keeps fn\'s answer', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  for (const k of Object.keys(require.cache)) if (k.includes('/src/')) delete require.cache[k];
  const db = require('../src/config/db');
  t.after(async () => { await db.getPool().end(); await db.getHoldPool().end(); });
  const answer = await db.holdTx(async c => {
    const { rows: [{ pid }] } = await c.query('SELECT pg_backend_pid() AS pid');
    await db.query('SELECT pg_terminate_backend($1)', [pid]); // the hold's connection is lost before its COMMIT
    await new Promise(r => setTimeout(r, 100));
    return 'filled';
  });
  assert.equal(answer, 'filled');
  // alive(): while held it answers; once the connection is lost (its rows no longer held, so a stop may have gone
  // through) it throws HoldLost, and senders sign nothing (#216 review).
  const lost = await db.holdTx(async (c, alive) => {
    await alive();
    const { rows: [{ pid }] } = await c.query('SELECT pg_backend_pid() AS pid');
    await db.query('SELECT pg_terminate_backend($1)', [pid]);
    await new Promise(r => setTimeout(r, 100));
    return alive().then(() => 'still held', err => err);
  });
  assert.ok(lost instanceof db.HoldLost, String(lost));
  await assert.rejects(db.holdTx(async () => { throw new Error('refused'); }), /refused/);
  assert.equal((await db.query('SELECT 1 AS one')).rows[0].one, 1, 'the pools still work after');
});
