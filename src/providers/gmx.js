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

const _reset = () => recent.clear();

module.exports = { markets, marketsInfo, tokens, tickers, setTransport, GmxError, SOURCE, HOSTS, _reset };
