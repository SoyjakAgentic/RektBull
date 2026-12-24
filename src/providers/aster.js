/**
 * Aster's futures API, v3 (asterdex.github.io/aster-api-website, read 30 November 2026). No key: Aster limits by IP,
 * 2,400 request weight a minute (a 429, then a ban of minutes to days if it goes on), and orders per account.
 *
 * - Market data (exchangeInfo, 24-hour tickers, mark prices and funding) is public: counted through
 *   usage.track('aster'), shared between requests here, and the slow-changing exchange info kept in lib/cache.
 * - send(): relays a request that is ALREADY SIGNED, by the user's wallet or by the trading key in their browser.
 *   This file never signs and never sees a key.
 *
 * A weight budget is kept here (ASTER_WEIGHT_PER_MINUTE), so RektBull refuses with a plain message before Aster
 * would block the server's address.
 */
const axios = require('axios');
const env = require('../config/env');
const { track } = require('./usage');
const { cached } = require('../lib/cache');
const A = require('../../public/aster-core.js');

const SOURCE = 'Aster\'s futures API (v3)';

class AsterError extends Error {
  constructor(message, status = 502, code = null) { super(message); this.status = status; this.isAster = true; this.asterCode = code; }
}

const network = () => (env.asterNetwork === 'testnet' ? 'testnet' : 'mainnet');
const baseUrl = () => env.asterApiBase || A.NETWORKS[network()].base;

// Tests replace this to avoid the network: ({ method, path, query, body }) -> { status, data }.
let transport = async ({ method, path, query, body }) => {
  const res = await axios({
    method, url: `${baseUrl()}${path}${query ? `?${query}` : ''}`, data: body || undefined, timeout: 10000,
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': 'RektBull/1.0' }, validateStatus: () => true,
  });
  return { status: res.status, data: res.data };
};
const setTransport = fn => { transport = fn; };

let spent = [];
function spend(weight, now = Date.now()) {
  spent = spent.filter(([t]) => now - t < 60000);
  const used = spent.reduce((n, [, w]) => n + w, 0);
  if (used + weight > env.asterWeightPerMinute) throw new AsterError('RektBull is calling Aster as fast as Aster allows just now. Try again in a few seconds.', 503);
  spent.push([now, weight]);
}

/** Aster's answer, or an AsterError in Aster's own words. */
function answer({ status, data }) {
  if (status >= 200 && status < 300 && !(data && typeof data === 'object' && !Array.isArray(data) && Number(data.code) < 0)) return data;
  const code = data && typeof data === 'object' ? Number(data.code) : null;
  const msg = data && typeof data === 'object' ? data.msg : String(data || '').slice(0, 200);
  if (status === 429 || status === 418) throw new AsterError('Aster is rate-limiting RektBull just now. Nothing was sent; try again in a minute.', 503, code);
  if (code === -5050) throw new AsterError('Aster needs a deposit in this account first: deposit on Aster, then come back.', 409, code);
  if (status === 503) throw new AsterError('Aster didn\'t say whether it went through (503). Check your orders before trying again.', 503, code);
  throw new AsterError(`Aster: ${msg || `HTTP ${status}`}`, status >= 500 ? 502 : 400, code);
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

/** A public market-data request. */
async function pub(path, { weight = 1, ms = 15000, ttl = 0 } = {}) {
  const key = `aster:${network()}:${path}`;
  const read = () => track('aster', async () => {
    spend(weight);
    try { return answer(await transport({ method: 'GET', path })); } catch (err) {
      if (err.isAster) throw err;
      throw new AsterError(`Aster's API didn't answer (${String(err.message).slice(0, 120)})`, 502);
    }
  });
  const viaCache = ttl ? () => cached(key, ttl, read) : read;
  return shared(key, ttl ? ttl * 1000 : ms, viaCache);
}

const exchangeInfo = () => pub('/fapi/v3/exchangeInfo', { ttl: 600 });
const tickers = () => pub('/fapi/v3/ticker/24hr', { weight: 40 });
/** Mark and index prices; `fresh` reads them now (just before an automatic order is signed). */
const premium = ({ fresh = false } = {}) => pub('/fapi/v3/premiumIndex', { weight: 10, ms: fresh ? 0 : 15000 });

/**
 * Sends a signed request on, as Aster's own demo does: a user's (account change) in the form body, signature and
 * signatureChainId included; a trading key's in the query string, signature last, with the same parameters (bar
 * the signature) as the form body on POST.
 */
async function send({ method, path, signed, kind }) {
  return track('aster-trade', async () => {
    spend(kind === 'read' ? 5 : 1);
    let req;
    if (kind === 'user') req = { method, path, body: signed };
    else req = { method, path, query: signed, body: method === 'POST' ? signed.replace(/&signature=[^&]*$/, '') : undefined };
    try { return answer(await transport(req)); } catch (err) {
      if (err.isAster) throw err;
      throw new AsterError(`Aster didn't answer, so it's not known whether this went through (${String(err.message).slice(0, 120)}). Check your orders before trying again.`, 502);
    }
  });
}

const _reset = () => { spent = []; recent.clear(); };

module.exports = { exchangeInfo, tickers, premium, pub, send, setTransport, network, baseUrl, AsterError, SOURCE, _reset };
