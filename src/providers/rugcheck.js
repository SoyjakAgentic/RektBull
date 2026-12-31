/**
 * RugCheck (https://api.rugcheck.xyz): its risk summary of a Solana token (the public report summary, no key). A second
 * source beside RektBull's own Solana reads, never one a buy waits for: it's read ahead of time (checks/ahead.js, for
 * the coins followed wallets bought lately, and in the background when a token is checked), and a check only takes
 * what's already kept (`known`). Every call is counted (providers/usage); an answer is kept 30 minutes. RUGCHECK_ENABLED
 * (on by default) and the admin panel's provider switch turn it off.
 */
const axios = require('axios');
const env = require('../config/env');
const logger = require('../config/logger');
const { track } = require('./usage');
const cache = require('../lib/cache');

const BASE = 'https://api.rugcheck.xyz/v1/tokens';
const TTL = 30 * 60;
const key = mint => `rugcheck:${mint}`;
const isMint = a => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(a || ''));

/** RugCheck's summary, cut to what the scan uses. */
function shape(d) {
  if (!d || typeof d !== 'object' || !Array.isArray(d.risks)) throw new Error('RugCheck: no summary');
  const risks = d.risks.slice(0, 20).map(r => ({
    name: String(r?.name || 'unnamed').slice(0, 80),
    level: ['danger', 'warn', 'info'].includes(r?.level) ? r.level : 'info',
    description: String(r?.description || '').slice(0, 200),
    value: r?.value === undefined || r?.value === null ? '' : String(r.value).slice(0, 60),
  }));
  const n = v => (Number.isFinite(Number(v)) ? Number(v) : null);
  return { source: 'RugCheck', score_normalised: n(d.score_normalised), lp_locked_pct: n(d.lpLockedPct), risks, read_at: new Date().toISOString() };
}

/** Reads RugCheck now and keeps the answer. → the summary, or throws. */
async function read(mint) {
  if (!env.rugcheckEnabled) throw new Error('RugCheck is off (RUGCHECK_ENABLED)');
  if (!isMint(mint)) throw new Error('not a Solana mint');
  return cache.cached(key(mint), TTL, async () => {
    const d = await track('rugcheck', async () => (await axios.get(`${BASE}/${mint}/report/summary`, { timeout: 10000 })).data);
    return shape(d);
  });
}

/** What's already kept for a mint, without asking RugCheck: the summary, or null. */
async function known(mint) {
  // The admin panel's switch covers what's kept too (none in the checks service, whose settings are its own).
  if (!env.rugcheckEnabled || !isMint(mint) || require('./usage').adminFor('rugcheck').off) return null;
  const hit = await cache.get(key(mint));
  return hit && Array.isArray(hit.risks) ? hit : null;
}

/** Starts a read in the background (never waits, never throws), so the next check of the coin has it. */
function warm(mint) {
  if (!env.rugcheckEnabled || !isMint(mint)) return;
  read(mint).catch(err => logger.info('rugcheck: not read', { mint, error: err.message }));
}

module.exports = { read, known, warm, shape, TTL };
