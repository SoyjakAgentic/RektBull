/**
 * GMX's public API for Arbitrum (the host GMX's own interface uses, with its two fallbacks:
 * gmx-interface sdk/src/configs/oracleKeeper.ts, read 6 December 2026). No key.
 *
 * - /markets: every GMX market (name, market token, index, long and short tokens, listed or not);
 * - /markets/info: the same with open interest and liquidity available, long and short (USD, 30 decimals);
 * - /prices/tickers: GMX's oracle prices, min and max, per token (USD per smallest unit, 30 decimals);
 * - /tokens: each token's symbol and decimals.
 *
 * Counted through usage.track('gmx'); the slow-changing lists kept in lib/cache, prices shared for a few seconds.
 * Orders aren't sent through here: the user's wallet sends them to GMX's contracts itself.
 *
 * And GMX's own indexer (Subsquid, the one GMX's leaderboard reads: gmx-interface src/domain/synthetics/leaderboard,
 * read 7 December 2026), through squid(), counted as usage.track('gmx-squid'): each trader's stats over a period
 * (periodAccountStats) and the positions open now, for RektBull's board of GMX traders (gmx/rankings.js).
 */
const axios = require('axios');
const { track } = require('./usage');
const { cached } = require('../lib/cache');

const SOURCE = 'GMX\'s API (arbitrum-api.gmxinfra.io)';
const HOSTS = ['https://arbitrum-api.gmxinfra.io', 'https://arbitrum-api-fallback.gmxinfra.io', 'https://arbitrum-api-fallback.gmxinfra2.io'];

class GmxError extends Error {
  constructor(message, status = 502) { super(message); this.status = status; this.isGmx = true; }
}

// Tests replace this to avoid the network: (url) -> { status, data }.
let transport = async url => {
  const res = await axios.get(url, { timeout: 10000, headers: { 'user-agent': 'RektBull/1.0' }, validateStatus: () => true });
  return { status: res.status, data: res.data };
};
const setTransport = fn => { transport = fn; };

/** One path, from GMX's main host or, if it doesn't answer, each fallback in turn. */
async function get(path) {
  return track('gmx', async () => {
    let last;
    for (const host of HOSTS) {
      try {
        const { status, data } = await transport(`${host}${path}`);
        if (status >= 200 && status < 300 && data) return data;
        last = `HTTP ${status}`;
      } catch (err) { last = String(err.message).slice(0, 120); }
    }
    throw new GmxError(`GMX's API didn't answer (${last})`);
  });
}

/* Answers shared for a few seconds in this process, with one request in flight per key. */
const recent = new Map();
async function shared(key, ms, fn) {
  const hit = recent.get(key);
  if (hit?.pending) return hit.pending;
  if (hit && Date.now() - hit.at < ms) return hit.value;
  const pending = fn().then(value => { recent.set(key, { at: Date.now(), value }); return value; }, err => { recent.delete(key); throw err; });
  recent.set(key, { pending });
  return pending;
}

const list = (path, field) => async () => {
  const data = await get(path);
  const out = field ? data[field] : data;
  if (!Array.isArray(out)) throw new GmxError(`GMX's API answered ${path} in a form RektBull doesn't read`);
  return out;
};

const markets = () => shared('gmx:markets', 300000, () => cached('gmx:markets', 300, list('/markets', 'markets')));
const marketsInfo = () => shared('gmx:markets-info', 30000, list('/markets/info', 'markets'));
const tokens = () => shared('gmx:tokens', 600000, () => cached('gmx:tokens', 600, list('/tokens', 'tokens')));
/** GMX's oracle prices; `fresh` reads them now (just before an order is prepared). */
const tickers = ({ fresh = false } = {}) => shared('gmx:tickers', fresh ? 0 : 5000, list('/prices/tickers'));

/* ── GMX's indexer ── */

const SQUID = 'https://gmx.squids.live/gmx-synthetics-arbitrum:prod/api/graphql';
const SQUID_SOURCE = 'GMX\'s indexer (gmx.squids.live, the one GMX\'s own leaderboard reads)';

// Tests replace this too: (url, body) -> { status, data }.
let squidTransport = async (url, body) => {
  const res = await axios.post(url, body, { timeout: 20000, headers: { 'user-agent': 'RektBull/1.0', 'content-type': 'application/json' }, validateStatus: () => true });
  return { status: res.status, data: res.data };
};
const setSquidTransport = fn => { squidTransport = fn; };

/** One GraphQL query to GMX's indexer: its data, or a GmxError saying why not (an error in the answer is never data). */
async function squid(query, variables = {}) {
  return track('gmx-squid', async () => {
    let out;
    try { out = await squidTransport(SQUID, { query, variables }); } catch (err) { throw new GmxError(`GMX's indexer didn't answer (${String(err.message).slice(0, 120)})`); }
    if (out.status < 200 || out.status >= 300 || !out.data) throw new GmxError(`GMX's indexer didn't answer (HTTP ${out.status})`);
    if (Array.isArray(out.data.errors) && out.data.errors.length) throw new GmxError(`GMX's indexer refused the query: ${String(out.data.errors[0]?.message || 'no reason given').slice(0, 160)}`);
    if (!out.data.data) throw new GmxError('GMX\'s indexer answered without data');
    return out.data.data;
  });
}

const _reset = () => recent.clear();

module.exports = { markets, marketsInfo, tokens, tickers, get, squid, setTransport, setSquidTransport, GmxError, SOURCE, SQUID_SOURCE, HOSTS, _reset };
