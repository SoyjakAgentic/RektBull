/**
 * DefiLlama's free, keyless APIs for Research: DeFi's fees, DEX volume and TVL,
 * stablecoins, and the record of hacks. Each answer is cut to what the hack
 * tracker and the weekly digest use and cached, so the site makes a few calls
 * an hour whatever the traffic.
 */
const axios = require('axios');
const { track } = require('./usage');
const { cached } = require('../lib/cache');

const API = 'https://api.llama.fi';
const get = (path, timeout = 30000) => track('defillama', async () => (await axios.get(API + path, { timeout, maxContentLength: 64 * 1024 * 1024 })).data);

// RektBull's chains, as DefiLlama names them (protocol lists, chainTvls) and keys them (fee breakdowns, token addresses).
const CHAINS = {
  ethereum: { name: 'Ethereum', key: 'ethereum' },
  base: { name: 'Base', key: 'base' },
  arbitrum: { name: 'Arbitrum', key: 'arbitrum' },
  optimism: { name: 'Optimism', key: 'optimism' },
  polygon: { name: 'Polygon', key: 'polygon' },
  bsc: { name: 'Binance', key: 'bsc' },
  solana: { name: 'Solana', key: 'solana' },
};
const byName = Object.fromEntries(Object.entries(CHAINS).map(([id, c]) => [c.name, id]));

/**
 * Fees in the last 24 hours: { protocols: { id: { total, chains } }, total_24h, change_1d }
 * (by protocol, overall and on each RektBull chain, and for all of DeFi). Cached 30 minutes.
 */
function fees() {
  return cached('llama:fees:v2', 1800, async () => {
    const data = await get('/overview/fees?excludeTotalDataChart=true&excludeTotalDataChartBreakdown=true');
    const out = {};
    for (const p of data.protocols || []) {
      if (!p.defillamaId || !(p.total24h >= 0)) continue;
      const perChain = {};
      for (const [id, c] of Object.entries(CHAINS)) {
        const v = p.breakdown24h?.[c.key] ? Object.values(p.breakdown24h[c.key]).reduce((s, x) => s + (Number(x) || 0), 0) : 0;
        if (v > 0) perChain[id] = v;
      }
      out[String(p.defillamaId)] = { total: p.total24h, chains: perChain };
    }
    return { protocols: out, total_24h: data.total24h ?? null, change_1d: data.change_1d ?? null };
  });
}

/** DEX trading volume across DeFi in the last 24 hours, and its change. Cached 30 minutes. */
function dexVolume() {
  return cached('llama:dexs:v1', 1800, async () => {
    const data = await get('/overview/dexs?excludeTotalDataChart=true&excludeTotalDataChartBreakdown=true');
    return { total_24h: data.total24h ?? null, change_1d: data.change_1d ?? null, total_7d: data.total7d ?? null };
  });
}

/** Total TVL across DeFi, one point a day: [{ date (YYYY-MM-DD), tvl }]. The last 400 days, cached 1 hour. */
function tvlHistory() {
  return cached('llama:tvlhist:v1', 3600, async () => (await get('/v2/historicalChainTvl')).slice(-400).map(d => ({
    date: new Date(d.date * 1000).toISOString().slice(0, 10), tvl: Math.round(d.tvl),
  })));
}

/** Every stablecoin, cut to what Markets shows. Cached 30 minutes. */
function stablecoins() {
  return cached('llama:stables:v1', 1800, async () => {
    const data = await track('defillama', async () => (await axios.get('https://stablecoins.llama.fi/stablecoins?includePrices=true', { timeout: 30000 })).data);
    return (data.peggedAssets || []).map(a => {
      const peg = String(a.pegType || '').replace(/^pegged/, '');
      const amount = o => (o && typeof o === 'object' ? Number(o[a.pegType]) || 0 : 0);
      return {
        id: String(a.id), name: a.name, symbol: a.symbol, peg, mechanism: String(a.pegMechanism || '').replace('crytpo', 'crypto') || null,
        price: typeof a.price === 'number' ? a.price : null, price_source: a.priceSource || null,
        supply: amount(a.circulating), supply_prev_day: amount(a.circulatingPrevDay), supply_prev_week: amount(a.circulatingPrevWeek), supply_prev_month: amount(a.circulatingPrevMonth),
        chains: (a.chains || []).length, rektbull_chains: (a.chains || []).map(c => byName[c] || (c === 'BSC' ? 'bsc' : null)).filter(Boolean),
        gecko_id: a.gecko_id || null,
      };
    }).filter(a => a.supply > 0);
  });
}

/** Every recorded hack, newest first, with the protocol's name: the hack tracker's list. Cached 6 hours. */
function hackList() {
  return cached('llama:hacklist:v1', 6 * 3600, async () => (await get('/hacks')).map(h => ({
    date: h.date ? new Date(h.date * 1000).toISOString().slice(0, 10) : null,
    name: h.name || '(not named)', amount_usd: typeof h.amount === 'number' ? h.amount : null,
    returned_usd: typeof h.returnedFunds === 'number' ? h.returnedFunds : null,
    technique: h.technique || null, classification: h.classification || null,
    chains: Array.isArray(h.chain) ? h.chain : [], bridge: !!h.bridgeHack, target: h.targetType || null,
    source: typeof h.source === 'string' && /^https?:\/\//.test(h.source) ? h.source : null,
    defillama_id: h.defillamaId ? String(h.defillamaId) : null,
  })).sort((a, b) => String(b.date).localeCompare(String(a.date))));
}

module.exports = { fees, dexVolume, tvlHistory, stablecoins, hackList, CHAINS };
