/**
 * Two-level cache: memory in this process, then the database (shared by
 * every instance). Caching is what keeps RektBull inside free API plans, so
 * every provider result worth reusing goes through `cached`.
 */
const db = require('../config/db');
const env = require('../config/env');
const logger = require('../config/logger');

const MEMORY_MAX = 2000;
const memory = new Map(); // key -> { value, expiresAt }

function memGet(key, now = Date.now()) {
  const hit = memory.get(key);
  if (!hit) return undefined;
  if (hit.expiresAt <= now) { memory.delete(key); return undefined; }
  return hit.value;
}

function memSet(key, value, ttlSeconds, now = Date.now()) {
  if (memory.size >= MEMORY_MAX) memory.delete(memory.keys().next().value); // oldest first
  memory.set(key, { value, expiresAt: now + ttlSeconds * 1000 });
}

// The checks service (SERVICE_ROLE=checks) and the signing service (signer) keep their cache in their own memory only:
// neither trusts a result another service wrote to the shared database, since their job is to check the trade service's
// proposals on their own.
const dbEnabled = () => !!env.databaseUrl && env.serviceRole !== 'checks' && env.serviceRole !== 'signer';

async function get(key) {
  const m = memGet(key);
  if (m !== undefined) return m;
  if (!dbEnabled()) return undefined;
  try {
    const { rows } = await db.query('SELECT value, expires_at FROM cache WHERE key = $1 AND expires_at > now()', [key]);
    if (!rows.length) return undefined;
    const ttl = Math.max(1, Math.floor((new Date(rows[0].expires_at) - Date.now()) / 1000));
    memSet(key, rows[0].value, ttl);
    return rows[0].value;
  } catch (err) {
    logger.warn('cache read failed', { key, error: err.message });
    return undefined;
  }
}

async function set(key, value, ttlSeconds) {
  memSet(key, value, ttlSeconds);
  if (!dbEnabled()) return;
  try {
    await db.query(
      `INSERT INTO cache (key, value, expires_at) VALUES ($1, $2, now() + make_interval(secs => $3))
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, expires_at = EXCLUDED.expires_at`,
      [key, JSON.stringify(value), ttlSeconds],
    );
  } catch (err) {
    logger.warn('cache write failed', { key, error: err.message });
  }
}

/**
 * A count every process shares (a live feed's logs for the day): read from the database itself, never this process's
 * memory (another process may have counted more since), and a failed read throws rather than reading as none
 * (#206 review). Without a database (tests, a local run), this process's memory.
 */
async function readCount(key, field) {
  if (!dbEnabled()) return Number(memGet(key)?.[field]) || 0;
  const { rows } = await db.query('SELECT value FROM cache WHERE key = $1 AND expires_at > now()', [key]);
  return Number(rows[0]?.value?.[field]) || 0;
}

/** Raises a shared count to n, never lowers it: a process that counted less can't overwrite one that counted more. */
async function raiseCount(key, field, n, ttlSeconds, q = db) {
  const now = Math.max(n, Number(memGet(key)?.[field]) || 0);
  memSet(key, { [field]: now }, ttlSeconds);
  if (!dbEnabled()) return;
  await q.query(
    `INSERT INTO cache (key, value, expires_at) VALUES ($1, $2, now() + make_interval(secs => $3))
     ON CONFLICT (key) DO UPDATE SET expires_at = EXCLUDED.expires_at,
       value = CASE WHEN COALESCE((cache.value->>$4)::numeric, 0) >= $5 THEN cache.value ELSE EXCLUDED.value END`,
    [key, JSON.stringify({ [field]: n }), ttlSeconds, field, n],
  );
}

/**
 * A count raised ahead of use (raiseCount) set back to what was used, `n`, by the one process that writes it (its lock
 * held): while it's still at most `upTo` (what that process raised it to), else only raised to n if it's below. So it
 * gives back what was raised and unused, and never goes below what was used.
 */
async function settleCount(key, field, n, upTo, ttlSeconds, q = db) {
  const mem = Number(memGet(key)?.[field]) || 0;
  if (mem <= upTo || mem < n) memSet(key, { [field]: n }, ttlSeconds);
  if (!dbEnabled()) return;
  await q.query(
    `INSERT INTO cache (key, value, expires_at) VALUES ($1, $2, now() + make_interval(secs => $3))
     ON CONFLICT (key) DO UPDATE SET expires_at = EXCLUDED.expires_at,
       value = CASE WHEN COALESCE((cache.value->>$4)::numeric, 0) <= $6 OR COALESCE((cache.value->>$4)::numeric, 0) < $5
                    THEN EXCLUDED.value ELSE cache.value END`,
    [key, JSON.stringify({ [field]: n }), ttlSeconds, field, n, upTo],
  );
}
// Misses being fetched now, by key: a second caller for the same key waits for the first one's fetch instead of
// making the same data call again (two copies of one coin, or the trade service's check and the checks service's
// own in the same process, at once). Each process's own: nothing here is read from another service.
const inflight = new Map();

/** The cached value for key, or fn()'s result, stored for ttlSeconds. Callers asking at once share one fn() call. */
async function cached(key, ttlSeconds, fn) {
  const m = memGet(key);
  if (m !== undefined) return m;
  if (inflight.has(key)) return inflight.get(key);
  const p = (async () => {
    const hit = await get(key);
    if (hit !== undefined) return hit;
    const value = await fn();
    if (value !== undefined) await set(key, value, ttlSeconds);
    return value;
  })();
  inflight.set(key, p);
  try {
    return await p;
  } finally {
    inflight.delete(key);
  }
}

async function purgeExpired() {
  if (dbEnabled()) await db.query('DELETE FROM cache WHERE expires_at <= now()');
}

module.exports = { cached, get, set, readCount, raiseCount, settleCount, purgeExpired, _memory: memory, _inflight: inflight, _memGet: memGet, _memSet: memSet };
