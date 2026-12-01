/**
 * Aster's perp markets for the Aster page (docs/ASTER.md): each perpetual trading now, with its lot size, tick,
 * smallest order, mark price, funding and 24-hour figures. Every figure from Aster's public market data.
 */
const aster = require('../providers/aster');

const filter = (s, type) => (s.filters || []).find(f => f.filterType === type) || {};
const num = v => (v === undefined || v === null || v === '' ? null : Number(v));

async function list({ fresh = false } = {}) {
  const [info, tick, prem] = await Promise.all([aster.exchangeInfo(), aster.tickers().catch(() => []), fresh ? aster.premium({ fresh }) : aster.premium().catch(() => [])]);
  const t = new Map((Array.isArray(tick) ? tick : []).map(x => [x.symbol, x]));
  const m = new Map((Array.isArray(prem) ? prem : []).map(x => [x.symbol, x]));
  const out = (info.symbols || [])
    .filter(s => s.contractType === 'PERPETUAL' && s.status === 'TRADING')
    .map(s => {
      const lot = filter(s, 'LOT_SIZE'); const mkt = filter(s, 'MARKET_LOT_SIZE'); const px = filter(s, 'PRICE_FILTER'); const n = filter(s, 'MIN_NOTIONAL');
      const tk = t.get(s.symbol) || {}; const pm = m.get(s.symbol) || {};
      return {
        symbol: s.symbol, base: s.baseAsset, quote: s.quoteAsset, margin_asset: s.marginAsset,
        step: lot.stepSize, market_step: mkt.stepSize || lot.stepSize, min_qty: num(lot.minQty), max_market_qty: num(mkt.maxQty),
        tick: px.tickSize, min_notional: num(n.notional),
        mark: num(pm.markPrice), index: num(pm.indexPrice), funding: num(pm.lastFundingRate), next_funding: pm.nextFundingTime || null,
        last: num(tk.lastPrice), change_pct: num(tk.priceChangePercent), volume_usd: num(tk.quoteVolume),
        order_types: s.orderTypes || [],
      };
    })
    .sort((a, b) => (b.volume_usd || 0) - (a.volume_usd || 0));
  return { markets: out, source: aster.SOURCE, read_at: new Date().toISOString() };
}

/** The symbols an order may name: Aster's perps trading now. */
async function symbols() {
  const info = await aster.exchangeInfo();
  return new Set((info.symbols || []).filter(s => s.contractType === 'PERPETUAL' && s.status === 'TRADING').map(s => s.symbol));
}

module.exports = { list, symbols };
