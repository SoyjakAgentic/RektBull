/**
 * Counts calls to each data provider per UTC day, so RektBull stays inside
 * free plans. Limits come from PROVIDER_DAILY_LIMITS. At 80% of a limit it
 * warns once a day and alerts the owner (alerts/owners.js); once only exits
 * may use what's left, it alerts the owner again; at 100% the provider is
 * skipped (callers fall back to the next one) until the day turns over.
 * The checks and signing services only log: they don't write to the rows
 * every service shares.
 *
 * The admin panel (docs/ADMIN.md) can switch a provider off, or set its own
 * daily limit in place of PROVIDER_DAILY_LIMITS (admin_settings provider:<name>).
 * Either way the caller sees the same refusal, so its fallback takes over.
 *
 * Room for exits (#217 review): a call made to protect money already in a position (a sale, a close, a stop-loss, a
 * cancel: run inside protective()) is never refused by a daily limit, and every other call stops short of it, at
 * PROVIDER_EXIT_RESERVE_PCT (10%) below, so reads can't use up what exits need. A provider switched off in the admin
 * panel is off for every call: that switch is the owner's.
 */
const { AsyncLocalStorage } = require('node:async_hooks');
const db = require('../config/db');
const env = require('../config/env');
const logger = require('../config/logger');

const WARN_AT = 0.8;
const context = new AsyncLocalStorage();

/** Runs fn with every provider call it makes, however deep, counted as protective. */
const protective = fn => context.run({ protective: true }, fn);
const isProtective = () => context.getStore()?.protective === true;
/** The share of each daily limit kept for protective calls. */
const reserve = () => Math.min(50, Math.max(0, Number(env.providerExitReservePct ?? 10))) / 100;

class ProviderLimitError extends Error {
  constructor(provider, message = `${provider} has used today's free-plan allowance`) {
    super(message);
    this.provider = provider;
    this.isProviderLimit = true;
  }
}

/**
 * What an admin set for this provider: { off, daily_limit }. A dynamic name (rpc:<host>) also takes its family's (rpc).
 * None in the checks service (the second key on DEX budget trades): its switches and limits are its own environment's
 * (PROVIDER_DAILY_LIMITS), never rows in the database every service shares, which would let another service switch its
 * sources off (the checks audit, CK2-2 and CK2-9).
 */
const adminFor = provider => {
  if (env.serviceRole === 'checks') return {};
  const settings = require('../admin/settings');
  return settings.get(`provider:${provider}`) || (provider.includes(':') ? settings.get(`provider:${provider.split(':')[0]}`) : null) || {};
};
const limitFor = provider => adminFor(provider).daily_limit ?? env.providerDailyLimits[provider];

const today = () => new Date().toISOString().slice(0, 10);

/**
 * Tells the owner, once a day per provider and stage, that a provider's daily limit is running out. Never waits, never
 * throws. Only where alerts are written (the API, the worker and the trade service): the checks and signing services
 * log only.
 */
function alertOwner(stage, provider, calls, limit, marker) {
  if (!env.databaseUrl || env.serviceRole === 'checks' || env.serviceRole === 'signer' || !(env.adminWallets || []).length) return;
  const title = stage === 'warn'
    ? `${provider} has used 80% of today's limit (${calls} of ${limit} calls)`
    : `${provider} is now kept for exits: other calls are refused until the day turns over (UTC)`;
  const text = stage === 'warn'
    ? `RektBull has made ${calls} of the ${limit} calls a day it allows ${provider}. At ${Math.round((1 - reserve()) * 100)}% only exits may use it; checks that need it then fall back or say they couldn't run. Raise its limit in the admin panel (Providers) if the plan allows more.`
    : `${provider} has used ${calls} of its ${limit} calls today, all but the share kept for exits (PROVIDER_EXIT_RESERVE_PCT). Checks that need it fall back to another source or say they couldn't run; an automatic buy that needs it waits.`;
  setImmediate(() => require('../alerts/owners').alertOwners({ monitorKind: 'provider_usage', source: 'RektBull provider usage' }, `provider_${stage}:${provider}`, title, text)
    .catch(err => {
      logger.warn('provider usage: the owner couldn\'t be alerted', { provider, error: err.message });
      // Not written: a call a minute from now may try again (alertOwners keeps one alert a day once one is written).
      if (marker) setTimeout(() => warned.delete(marker), RETRY_ALERT_MS).unref();
    }));
}

// In-process counts, so a limit check never waits on the database.
const counts = new Map(); // `${provider}|${day}` -> calls
const warned = new Set();
const RETRY_ALERT_MS = 60_000;

/** 'ok', 'warn' (crossed 80%) or 'blocked' (at or over the limit). */
function level(calls, limit) {
  if (!limit) return 'ok';
  if (calls >= limit) return 'blocked';
  if (calls >= limit * WARN_AT) return 'warn';
  return 'ok';
}

function record(provider, { error = null } = {}) {
  if (!env.databaseUrl) return;
  const why = error ? String(error.message || error).replace(/(api_?key|apikey|token|key)=[^&\s]+/gi, '$1=…').slice(0, 300) : null;
  db.query(
    `INSERT INTO provider_usage (provider, day, calls, errors, last_call_at, last_error_at, last_error)
     VALUES ($1, $2, 1, $3, now(), CASE WHEN $3 = 1 THEN now() END, $4)
     ON CONFLICT (provider, day) DO UPDATE SET calls = provider_usage.calls + 1, errors = provider_usage.errors + $3, last_call_at = now(),
       last_error_at = CASE WHEN $3 = 1 THEN now() ELSE provider_usage.last_error_at END,
       last_error = CASE WHEN $3 = 1 THEN $4 ELSE provider_usage.last_error END`,
    [provider, today(), error ? 1 : 0, why],
  ).catch(err => logger.warn('provider usage write failed', { provider, error: err.message }));
}

/**
 * Runs fn as one call to provider: refuses it when the day's limit is used,
 * counts it, and records whether it failed.
 */
async function track(provider, fn) {
  const day = today();
  const key = `${provider}|${day}`;
  const calls = counts.get(key) || 0;
  if (adminFor(provider).off) throw new ProviderLimitError(provider, `${provider} is switched off in the admin panel`);
  const limit = limitFor(provider);
  const lvl = level(calls, limit);
  if (isProtective()) {
    if (lvl === 'blocked' && !warned.has(`${key}|over`)) {
      warned.add(`${key}|over`);
      logger.warn('provider over its daily limit for exits, which are never refused', { provider, calls, limit });
    }
  } else if (limit && calls >= Math.floor(limit * (1 - reserve()))) {
    if (!warned.has(`${key}|reads`)) {
      warned.add(`${key}|reads`);
      logger.warn('provider kept for exits: other calls refused today', { provider, calls, limit });
      alertOwner('reads', provider, calls, limit, `${key}|reads`);
    }
    throw new ProviderLimitError(provider, lvl === 'blocked' ? undefined : `${provider} has used today's free-plan allowance, except what's kept for exits`);
  }
  if (lvl === 'warn' && !warned.has(key)) {
    warned.add(key);
    logger.warn('provider near its free-plan limit', { provider, calls, limit });
    alertOwner('warn', provider, calls, limit, key);
  }
  counts.set(key, calls + 1);
  try {
    const out = await fn();
    record(provider);
    return out;
  } catch (err) {
    record(provider, { error: err });
    throw err;
  }
}

/**
 * Counts n calls at once, already made: a stream's pushed messages (trade/memeStream.js), which a provider
 * bills as requests. Recorded in one write, so a busy stream doesn't write once a message.
 */
function add(provider, n) {
  if (!(n > 0)) return;
  const key = `${provider}|${today()}`;
  counts.set(key, (counts.get(key) || 0) + n);
  if (!env.databaseUrl) return;
  db.query(
    `INSERT INTO provider_usage (provider, day, calls, errors, last_call_at) VALUES ($1, $2, $3, 0, now())
     ON CONFLICT (provider, day) DO UPDATE SET calls = provider_usage.calls + $3, last_call_at = now()`,
    [provider, today(), n],
  ).catch(err => logger.warn('provider usage write failed', { provider, error: err.message }));
}
/** Calls counted today for a provider, in this process. */
const countToday = provider => counts.get(`${provider}|${today()}`) || 0;

async function report(days = 7) {
  const { rows } = await db.query(
    `SELECT provider, day, calls, errors FROM provider_usage WHERE day > current_date - $1::int ORDER BY day DESC, provider`,
    [days],
  );
  return rows.map(r => ({ ...r, limit: limitFor(r.provider) || null }));
}

module.exports = { track, add, countToday, level, report, limitFor, adminFor, protective, isProtective, ProviderLimitError, _counts: counts };
