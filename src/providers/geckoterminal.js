/**
 * GeckoTerminal's free, keyless API: the pools trending on a network, and the
 * newest ones; and for the token page, a pool's latest trades and its price
 * candles; for the DEX rankings, the busiest pools and every trade they show. Its free plan allows about 30 calls a minute, so each list is
 * cached for 5 minutes (14 lists at most: a call every ~20 seconds at worst),
 * a pool's trades for 15 seconds and its candles for 20 seconds (1-minute
 * candles) up to 30 minutes (daily ones).
 */
const axios = require('axios');
const { track } = require('./usage');
const { cached } = require('../lib/cache');

// RektBull chain → GeckoTerminal network id.
const NETWORKS = { ethereum: 'eth', base: 'base', arbitrum: 'arbitrum', optimism: 'optimism', polygon: 'polygon_pos', bsc: 'bsc', solana: 'solana' };
const KINDS = { trending: 'trending_pools', new: 'new_pools' };

const n = v => (v === null || v === undefined || v === '' ? null : Number(v));

function pool(p, tokens) {
  const a = p.attributes || {};
  const base = tokens[p.relationships?.base_token?.data?.id] || {};
  const quote = tokens[p.relationships?.quote_token?.data?.id] || {};
  const tx = a.transactions?.h24 || {};
  return {
    pool: a.address, name: a.name, dex: p.relationships?.dex?.data?.id || null,
    token: { address: base.address || null, symbol: base.symbol || null, name: base.name || null },
    quote: quote.symbol || null,
    price_usd: n(a.base_token_price_usd),
    change_24h_pct: n(a.price_change_percentage?.h24), change_1h_pct: n(a.price_change_percentage?.h1),
    volume_24h_usd: n(a.volume_usd?.h24), liquidity_usd: n(a.reserve_in_usd),
    fdv_usd: n(a.fdv_usd), market_cap_usd: n(a.market_cap_usd),
    created_at: a.pool_created_at || null,
    buys_24h: tx.buys ?? null, sells_24h: tx.sells ?? null, buyers_24h: tx.buyers ?? null, sellers_24h: tx.sellers ?? null,
  };
}

/** A GET on GeckoTerminal; its free plan answers 429 when calls bunch up: wait once, then give up. */
async function get(path, params) {
  const fetch = () => track('geckoterminal', async () => (await axios.get(`https://api.geckoterminal.com/api/v2${path}`, {
    params, headers: { accept: 'application/json' }, timeout: 15000,
  })).data);
  return fetch().catch(async err => {
    if (err.response?.status !== 429) throw err;
    await new Promise(r => setTimeout(r, module.exports.RETRY_MS));
    return fetch();
  });
}

const POOL = /^0x[0-9a-f]{40}$/;
const SOLANA_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
// An address as it's compared on its chain: EVM lowercased; Solana's base58 is case-sensitive, so kept as given. Null if it isn't one.
const address = (chain, a) => {
  if (chain === 'solana') return SOLANA_ADDRESS.test(String(a)) ? String(a) : null;
  const x = String(a).toLowerCase();
  return POOL.test(x) ? x : null;
};

/**
 * A pool's latest trades of one token (newest first, at most 50): buy or sell
 * as seen from that token, whichever side of the pool it is on.
 */
function trades(chain, pool, token, { before } = {}) {
  const net = NETWORKS[chain];
  const p = address(chain, pool); const t = address(chain, token);
  if (!net || !p || !t) throw new Error(`no trades for ${pool} on ${chain}`);
  pool = p; token = t;
  return cached(`gt:trades:${chain}:${pool}:${token}`, 15, async () => {
    before?.();
    const data = await get(`/networks/${net}/pools/${pool}/trades`);
    return (data.data || []).map(t => t.attributes || {}).map(a => {
      const bought = address(chain, a.to_token_address) === token;
      const sold = address(chain, a.from_token_address) === token;
      if (!bought && !sold) return null;
      return {
        at: a.block_timestamp || null, side: bought ? 'buy' : 'sell',
        tokens: n(bought ? a.to_token_amount : a.from_token_amount), usd: n(a.volume_in_usd),
        price_usd: n(bought ? a.price_to_in_usd : a.price_from_in_usd),
        wallet: a.tx_from_address ? address(chain, a.tx_from_address) || String(a.tx_from_address) : null, tx: a.tx_hash || null,
      };
    }).filter(Boolean).slice(0, 50);
  });
}

// Candle sizes the token page offers: GeckoTerminal's timeframe, aggregate, how many, and how long to cache them.
// 1-minute candles (3 hours) for meme coins' pace, cached 20 seconds.
const CANDLES = { '1m': ['minute', 1, 180, 20], '5m': ['minute', 5, 144, 60], '1h': ['hour', 1, 168, 300], '1d': ['day', 1, 180, 1800] };

/** A pool's price candles for one token, in dollars, oldest first: [[unix seconds, open, high, low, close, volume], …]. */
function candles(chain, pool, token, size = '1h', { before } = {}) {
  const net = NETWORKS[chain];
  const c = CANDLES[size];
  const p = address(chain, pool); const t = address(chain, token);
  if (!net || !c || !p || !t) throw new Error(`no candles for ${pool} on ${chain}`);
  pool = p; token = t;
  const [timeframe, aggregate, limit, ttl] = c;
  return cached(`gt:candles:${chain}:${pool}:${token}:${size}`, ttl, async () => {
    before?.();
    const data = await get(`/networks/${net}/pools/${pool}/ohlcv/${timeframe}`, { aggregate, limit, currency: 'usd', token });
    return (data.data?.attributes?.ohlcv_list || []).map(r => r.map(Number)).filter(r => r.length >= 6 && r.every(Number.isFinite)).sort((a, b) => a[0] - b[0]);
  });
}

/** The trending or newest pools on a chain, with each pool's base token. */
function pools(kind, chain) {
  const net = NETWORKS[chain];
  if (!net || !KINDS[kind]) throw new Error(`no ${kind} list for ${chain}`);
  return cached(`gt:${kind}:${chain}`, 300, async () => {
    const data = await get(`/networks/${net}/${KINDS[kind]}`, { include: 'base_token,quote_token' });
    const tokens = Object.fromEntries((data.included || []).filter(i => i.type === 'token').map(i => [i.id, i.attributes || {}]));
    return (data.data || []).map(p => pool(p, tokens));
  });
}

/**
 * The newest pools on a chain, one page of 20, not cached (the live launch
 * feed keeps its own state and reads this every 20 seconds). Each with its dex
 * and its base token's address, symbol and name.
 */
async function newPoolsPage(chain, page = 1) {
  const net = NETWORKS[chain];
  if (!net) throw new Error(`no new pools for ${chain}`);
  const data = await get(`/networks/${net}/new_pools`, { include: 'base_token,quote_token', page });
  const tokens = Object.fromEntries((data.included || []).filter(i => i.type === 'token').map(i => [i.id, i.attributes || {}]));
  return (data.data || []).map(p => pool(p, tokens));
}

/** One dex's busiest pools on a chain (by transactions in 24 hours), cached a minute. */
function dexPools(chain, dex) {
  const net = NETWORKS[chain];
  if (!net || !/^[a-z0-9-]+$/.test(String(dex))) throw new Error(`no pools for ${dex} on ${chain}`);
  return cached(`gt:dex:${chain}:${dex}`, 60, async () => {
    const data = await get(`/networks/${net}/dexes/${dex}/pools`, { include: 'base_token,quote_token', sort: 'h24_tx_count_desc' });
    const tokens = Object.fromEntries((data.included || []).filter(i => i.type === 'token').map(i => [i.id, i.attributes || {}]));
    return (data.data || []).map(p => pool(p, tokens));
  });
}

// A pool or token address on an EVM chain or on Solana (base58).
const ANY = /^(0x[0-9a-fA-F]{40}|[1-9A-HJ-NP-Za-km-z]{32,44})$/;

/** A network's pools by 24-hour dollar volume, 20 a page, cached an hour: the DEX rankings' choice of pools. */
function busiestPools(chain, page = 1) {
  const net = NETWORKS[chain];
  if (!net || !(page >= 1 && page <= 10)) throw new Error(`no busiest pools for ${chain}`);
  return cached(`gt:busiest:${chain}:${page}`, 3600, async () => {
    const data = await get(`/networks/${net}/pools`, { include: 'base_token,quote_token', sort: 'h24_volume_usd_desc', page });
    const tokens = Object.fromEntries((data.included || []).filter(i => i.type === 'token').map(i => [i.id, i.attributes || {}]));
    return (data.data || []).map(p => pool(p, tokens));
  });
}

/**
 * Every trade GeckoTerminal has for a pool (its latest 300, within 24 hours), oldest first, with the wallet that sent
 * each. Not cached: the DEX rankings read each pool once per turn and keep what they've seen.
 */
async function poolTrades(chain, address) {
  const net = NETWORKS[chain];
  if (!net || !ANY.test(String(address))) throw new Error(`no trades for ${address} on ${chain}`);
  const data = await get(`/networks/${net}/pools/${address}/trades`);
  return (data.data || []).map(t => {
    const a = t.attributes || {};
    const at = Math.floor(Date.parse(a.block_timestamp) / 1000);
    return {
      id: String(t.id), at, wallet: a.tx_from_address || null, kind: a.kind, anomalous: a.is_anomalous === true,
      from_token: a.from_token_address || null, to_token: a.to_token_address || null,
      from_amount: n(a.from_token_amount), to_amount: n(a.to_token_amount), usd: n(a.volume_in_usd),
    };
  }).filter(t => Number.isFinite(t.at)).sort((x, y) => x.at - y.at);
}

module.exports = { pools, trades, candles, newPoolsPage, dexPools, busiestPools, poolTrades, NETWORKS, KINDS, CANDLES, RETRY_MS: 3000 };
