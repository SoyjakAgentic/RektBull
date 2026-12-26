/**
 * For tests of Hyperliquid automatic trading through the signing service (src/signer/):
 *   - signedTerms: the terms a user's wallet signs (public/hl-core.js termsTypedData);
 *   - answer: a stand-in Hyperliquid's answers to what the market rules read (daily candles, the order book, the
 *     account's leverage), for a transport to fall back on;
 *   - outsidePrices: a stand-in for Coinbase and Kraken (providers/exchanges.js) that agrees with Hyperliquid's oracle;
 *   - ledger: the signing service's own records, emptied for the test and closed after it.
 */
const H = require('../../public/hl-core.js');

const DAY = 86400000;

async function signedTerms(user, { agent, validUntil, limits, optIns = {}, mainnet = false, chainId = 42161, issuedAt = Date.now() }) {
  const terms = {
    venue: H.termsVenue(mainnet), account: user.address, agent, validUntil: Math.floor(validUntil),
    maxTradeUsd: limits.max_trade_usd, maxDayUsd: limits.max_day_usd, maxLeverage: limits.max_leverage, markets: limits.markets || [],
    thinMarkets: !!optIns.thin, exchangePriced: !!optIns.exchange_priced, offHours: !!optIns.off_hours, issuedAt,
  };
  const d = H.termsTypedData(terms, chainId);
  return { terms: d.message, chain_id: chainId, signature: await user.signTypedData(d.domain, d.types, d.message) };
}

/** A market from a metaAndAssetCtxs answer, by name: { mark, oracle, oi, vol } (numbers). */
function marketIn(meta, coin) {
  const i = meta?.[0]?.universe?.findIndex(u => u.name === coin);
  if (!(i >= 0)) return null;
  const c = meta[1][i];
  return { mark: Number(c.markPx), oracle: Number(c.oraclePx), vol: Number(c.dayNtlVlm) };
}

/**
 * Answers for the reads the market rules make, or undefined for any other. meta: the metaAndAssetCtxs answer in use.
 * opts.bookUsd: dollars on each side within the band (default ten million); opts.leverage: the account's leverage.
 */
function answer(body, meta, opts = {}) {
  if (body.type === 'candleSnapshot') {
    const m = marketIn(meta, body.req.coin);
    const px = m?.mark || 1;
    const perDay = opts.dayVolumeUsd ?? Math.max(m?.vol || 0, 50_000_000);
    const end = body.req.endTime;
    const days = opts.daysListed ?? 8;
    return Array.from({ length: days }, (_, k) => {
      const t = Math.floor(end / DAY) * DAY - (days - 1 - k) * DAY;
      return { t, T: t + DAY - 1, s: body.req.coin, i: '1d', o: String(px), c: String(px), h: String(px), l: String(px), v: String(perDay / px), n: 1000 };
    });
  }
  if (body.type === 'l2Book') {
    const m = marketIn(meta, body.coin);
    const px = m?.mark || 1;
    const usd = opts.bookUsd ?? 10_000_000;
    const sz = String(usd / px);
    return { coin: body.coin, time: Date.now(), levels: [[{ px: String(px * 0.9995), sz, n: 5 }], [{ px: String(px * 1.0005), sz, n: 5 }]] };
  }
  if (body.type === 'activeAssetData') return { user: body.user, coin: body.coin, leverage: opts.leverage || { type: 'isolated', value: 1 } };
  return undefined;
}

/** Replaces Coinbase and Kraken with prices that agree with the oracle in `getMeta()` (gap: how far off, as a fraction). */
function outsidePrices(getMeta, { gap = 0, none = false } = {}) {
  const ex = require('../../src/providers/exchanges');
  const saved = { coinQuotes: ex.coinQuotes, stockQuote: ex.stockQuote, kraken: ex.kraken, usMarketOpen: ex.usMarketOpen };
  const priceOf = base => {
    const meta = getMeta();
    const m = marketIn(meta, base) || marketIn(meta, `k${base}`);
    if (!m) return null;
    return m.oracle * (1 + gap) / (marketIn(meta, base) ? 1 : 1000);
  };
  const q = p => ({ mid: p, bid: p, ask: p, spread_bps: 0, source: 'a stand-in for Coinbase\'s ticker' });
  ex.coinQuotes = async base => { const p = none ? null : priceOf(base); return { quotes: p ? [q(p)] : [], errors: [] }; };
  ex.stockQuote = async () => null;
  ex.kraken = async () => null;
  ex.usMarketOpen = async () => ({ open: true, source: 'a stand-in for Pyth\'s feed list' });
  return () => Object.assign(ex, saved);
}

/** The signing service's records: emptied now, closed after the test. */
async function freshLedger(t) {
  const ledger = require('../../src/signer/ledger');
  await ledger.resetForTests();
  await ledger.migrate(); // as the deploy's migrate job does before any service starts
  require('../../src/signer/policy')._roles.clear();
  t.after(() => ledger.end());
  return ledger;
}

module.exports = { signedTerms, answer, outsidePrices, freshLedger, marketIn };
