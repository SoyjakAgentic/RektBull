/**
 * Polymarket endpoints (docs/POLYMARKET.md). Reads are public and cached.
 * RektBull prepares orders and wallet set-up for the user's wallet to sign;
 * it never signs for a user and never sees their CLOB API credentials: the
 * browser sends signed orders straight to Polymarket.
 */
const express = require('express');
const env = require('../config/env');
const pm = require('../providers/polymarket');
const markets = require('../polymarket/markets');
const desk = require('../polymarket/desk');
const wallets = require('../polymarket/wallets');
const { requireAuth, requireEvmWallet } = require('../middleware/auth');
const regions = require('../compliance/regions');

const router = express.Router();

/** A read that failed answers with which Polymarket API failed and why; never an empty list that looks like "no markets". */
const read = fn => async (req, res) => {
  try { await fn(req, res); } catch (err) {
    if (err.isPolymarketUnavailable) return res.status(err.status).json({ error: 'source_unavailable', source: err.source, message: err.message });
    if (err.isOrderRefused || err.isWalletRefused) return res.status(err.status).json({ error: err.code, message: err.message });
    throw err;
  }
};
const isAddress = a => /^0x[0-9a-fA-F]{40}$/.test(String(a || ''));
const slugOk = s => /^[a-z0-9-]{1,200}$/.test(String(s || ''));
const idOk = s => /^[0-9]{1,80}$/.test(String(s || ''));

router.get('/v1/polymarket/events', read(async (req, res) => {
  res.set('cache-control', 'public, max-age=30');
  res.json(await markets.browse({ q: req.query.q, limit: req.query.limit, offset: req.query.offset, tag: req.query.tag }));
}));

router.get('/v1/polymarket/events/:slug', read(async (req, res) => {
  if (!slugOk(req.params.slug)) return res.status(400).json({ error: 'bad_request', message: 'not an event slug' });
  const out = await markets.eventBySlug(req.params.slug);
  if (!out) return res.status(404).json({ error: 'not_found', message: 'Polymarket has no event with that slug.' });
  res.json(out);
}));

router.get('/v1/polymarket/markets/:slug', read(async (req, res) => {
  if (!slugOk(req.params.slug)) return res.status(400).json({ error: 'bad_request', message: 'not a market slug' });
  const out = await markets.marketBySlug(req.params.slug);
  if (!out) return res.status(404).json({ error: 'not_found', message: 'Polymarket has no market with that slug.' });
  res.json(out);
}));

router.get('/v1/polymarket/books/:assetId', read(async (req, res) => {
  if (!idOk(req.params.assetId)) return res.status(400).json({ error: 'bad_request', message: 'asset_id must be the outcome\'s numeric id' });
  res.json(markets.presentBook(await pm.book(req.params.assetId)));
}));

/** Up or Down: the open window of a coin's short market and the next one (polymarket/updown.js). Public, cached briefly. */
const updown = require('../polymarket/updown');
router.get('/v1/polymarket/updown', read(async (req, res) => {
  if (req.query.coin === undefined && req.query.interval === undefined) return res.json(updown.choices());
  try {
    const out = await updown.windows(req.query.coin, req.query.interval);
    res.set('cache-control', 'public, max-age=2');
    res.json(out);
  } catch (err) {
    if (err.isUpDownRefused) return res.status(400).json({ error: 'bad_request', message: err.message });
    throw err;
  }
}));

/** Positions and PnL of any Polymarket wallet (public data; the page passes the user's own). */
router.get('/v1/polymarket/positions', read(async (req, res) => {
  if (!isAddress(req.query.wallet)) return res.status(400).json({ error: 'bad_request', message: 'wallet must be a Polymarket wallet address (0x…)' });
  res.json(await markets.positionsFor(req.query.wallet));
}));

// ── Trading: everything below prepares something for the signed-in wallet to sign ──

/**
 * The one place a region block applies: every route that prepares an order, a trading approval
 * or any other Polymarket wallet transaction passes through here first.
 * (Polymarket also blocks by the IP that sends the order, which is the user's own browser:
 * the page asks https://polymarket.com/api/geoblock before it offers to trade.)
 */
/** Getting out is never blocked: selling, redeeming winnings, withdrawing, and sending what was already prepared. */
function isExit(req) {
  const kind = String(req.body?.kind || '');
  return req.path.endsWith('/submit') || (req.path.endsWith('/transactions') && kind !== 'approvals') || (req.path === '/v1/polymarket/orders' && String(req.body?.side || '').toUpperCase() === 'SELL');
}
const pausedGate = require('../admin/services').gate('predictions', isExit);

function regionGate(req, res, next) {
  if (isExit(req)) return next();
  const r = regions.blockedFor(req, 'polymarket');
  if (r.blocked) return res.status(451).json({ error: 'region_blocked', message: r.reason });
  // Paused in the admin panel: the same ways out stay open.
  pausedGate(req, res, next);
}

router.get('/v1/polymarket/config', (_req, res) => res.json(desk.config()));

/** The signed-in wallet's Polymarket wallet: its address, whether it's deployed and funded, and each approval. */
router.get('/v1/polymarket/wallet', requireEvmWallet, read(async (req, res) => res.json(await wallets.status(req.account, { walletType: req.query.wallet_type || 'deposit', address: req.query.address || null }))));
router.post('/v1/polymarket/wallet/deploy', requireEvmWallet, regionGate, read(async (req, res) => res.status(201).json(await wallets.deploy(req.account))));
/** Fund from the user's own Polygon USDC.e (two transactions their wallet sends). */
router.post('/v1/polymarket/wallet/fund', requireEvmWallet, regionGate, read(async (req, res) => res.json(await wallets.fundCalls(req.account, req.body || {}))));
/** A wallet transaction to sign: kind is approvals, redeem or withdraw. */
router.post('/v1/polymarket/wallet/transactions', requireEvmWallet, regionGate, read(async (req, res) => {
  const kind = String(req.body?.kind || '');
  if (!['approvals', 'redeem', 'withdraw'].includes(kind)) return res.status(400).json({ error: 'bad_request', message: 'kind must be approvals, redeem or withdraw' });
  res.status(201).json(await wallets.prepare(req.account, kind, req.body || {}));
}));
/** The relay: forwards a transaction prepared above, with the wallet's signature, to Polymarket's relayer. */
router.post('/v1/polymarket/wallet/transactions/:id/submit', requireEvmWallet, regionGate, read(async (req, res) => res.json(await wallets.submit(req.account, req.params.id, String(req.body?.signature || '')))));
router.get('/v1/polymarket/wallet/transactions/:id', requireAuth, read(async (req, res) => res.json(await wallets.progress(req.account, req.params.id))));

/** An order for the wallet to sign. The browser sends the signed order to Polymarket itself. */
router.post('/v1/polymarket/orders', requireEvmWallet, regionGate, read(async (req, res) => res.status(201).json(await desk.prepare(req.account, req.body || {}))));
router.get('/v1/polymarket/orders', requireAuth, async (req, res) => res.json({ orders: await desk.list(req.account) }));
router.post('/v1/polymarket/orders/:id/result', requireAuth, async (req, res) => res.json(await desk.result(req.account, req.params.id, req.body || {})));
router.post('/v1/polymarket/orders/:id/cancelled', requireAuth, async (req, res) => res.json(await desk.cancelled(req.account, req.params.id)));

// ── Automatic trading through RektBull's Session Key (polymarket/auto.js) ──
const auto = require('../polymarket/auto');
const where = req => { const l = regions.locate(req); return l.region || l.country; }; // CA-ON when the region is known, else CA
const autoRead = fn => read(async (req, res) => {
  try { await fn(req, res); } catch (err) {
    if (err instanceof auto.AutoRefused) return res.status(err.status).json({ error: err.code, message: err.message });
    throw err;
  }
});
/** The disclosures, the user's key (if any), its limits, and the automated orders. Records where the user is now. */
router.get('/v1/polymarket/auto', requireEvmWallet, autoRead(async (req, res) => res.json(await auto.overview(req.account, where(req)))));
/** Turning it on: checks the region now, then prepares the authorization for the user's own key to sign and submit. */
router.post('/v1/polymarket/auto/start', requireEvmWallet, pausedGate, autoRead(async (req, res) => {
  const r = [regions.blockedFor(req, 'polymarket'), regions.blockedFor(req, 'polymarket_auto')].find(x => x.blocked);
  if (r) return res.status(451).json({ error: 'region_blocked', message: r.reason });
  res.status(201).json(await auto.start(req.account, req.body || {}, { country: where(req) }));
}));
/** Turning it off: never blocked. RektBull stops at once; the returned revocation ends the key on Polymarket too. */
router.post('/v1/polymarket/auto/stop', requireEvmWallet, autoRead(async (req, res) => res.json(await auto.stop(req.account))));

/** Which AI work the key does: the AI's entries on or off (copies are set per trader). Never blocked. */
router.put('/v1/polymarket/auto/ai-entries', requireEvmWallet, autoRead(async (req, res) => res.json({ session: await auto.setAiEntries(req.account, req.body?.on === true) })));

// ── Copy trading: following Polymarket traders (polymarket/copy.js) ──
const copy = require('../polymarket/copy');
const copyRead = fn => autoRead(async (req, res) => {
  try { await fn(req, res); } catch (err) {
    if (err instanceof copy.CopyRefused) return res.status(err.status).json({ error: err.code, message: err.message });
    throw err;
  }
});
/** Automatic copies are sent from RektBull's servers: turning them on checks the region now, like automatic trading. */
const autoRegion = req => async s => {
  if (!s.automatic) return;
  const r = [regions.blockedFor(req, 'polymarket'), regions.blockedFor(req, 'polymarket_auto')].find(x => x.blocked);
  if (r) throw new copy.CopyRefused(r.reason, 451, 'region_blocked');
};
/** Polymarket's own leaderboard (public). */
router.get('/v1/polymarket/copy/leaders', copyRead(async (req, res) => res.json(await copy.leaders({ period: req.query.period || 'week' }))));
/** RektBull's own boards of Polymarket traders (public; polymarket/rankings.js): 24h, 7d, 30d or 90d. */
router.get('/v1/polymarket/rankings', read(async (req, res) => {
  const rankings = require('../polymarket/rankings');
  const w = req.query.window === undefined ? '7d' : String(req.query.window);
  if (!rankings.WINDOWS[w]) return res.status(400).json({ error: 'bad_window', message: `window is one of ${Object.keys(rankings.WINDOWS).join(', ')}` });
  res.json(await rankings.board(w));
}));
/** One trader's results and latest trades (public). */
router.get('/v1/polymarket/copy/traders/:address', copyRead(async (req, res) => res.json(await copy.trader(req.params.address))));
router.get('/v1/polymarket/copy', requireAuth, copyRead(async (req, res) => res.json(await copy.overview(req.account))));
router.post('/v1/polymarket/copy/follows', requireEvmWallet, copyRead(async (req, res) => res.status(201).json(await copy.follow(req.account, req.body || {}, { before: autoRegion(req) }))));
router.put('/v1/polymarket/copy/follows/:id', requireEvmWallet, copyRead(async (req, res) => res.json(await copy.update(req.account, req.params.id, req.body || {}, { before: autoRegion(req) }))));
/** Stopping is never blocked. */
router.post('/v1/polymarket/copy/follows/:id/stop', requireAuth, copyRead(async (req, res) => res.json(await copy.stop(req.account, req.params.id))));
/** A one-tap copy for the user's own wallet to sign. A buy passes the region and pause checks; a sale never waits. */
router.post('/v1/polymarket/copy/signals/:id/order', requireEvmWallet, copyRead(async (req, res) => {
  const sell = await copy.signalSide(req.params.id) === 'SELL';
  if (!sell) {
    const r = regions.blockedFor(req, 'polymarket');
    if (r.blocked) return res.status(451).json({ error: 'region_blocked', message: r.reason });
    if (await require('../admin/services').isPaused('predictions')) return res.status(503).json({ error: 'paused', message: 'Buying on Polymarket through RektBull is paused for now.' });
  }
  res.status(201).json(await copy.prepareCopy(req.account, req.params.id, req.body || {}));
}));

module.exports = router;
module.exports.read = read;
