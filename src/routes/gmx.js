/**
 * GMX v2 perps on Arbitrum (docs/GMX.md). Manual trading only: RektBull prepares each order and the user's own wallet
 * sends it to GMX's contracts (gmx/orders.js). Opening, and adding a take-profit or stop-loss with an open, are refused
 * in a blocked region or while the service is paused; closing, a take-profit or stop-loss on an open position,
 * cancelling and reading never are.
 */
const express = require('express');
const env = require('../config/env');
const { requireEvmWallet, requireAuth } = require('../middleware/auth');
const markets = require('../gmx/markets');
const orders = require('../gmx/orders');
const chain = require('../gmx/chain');
const C = require('../gmx/constants');
const regions = require('../compliance/regions');
const { RpcError } = require('../providers/rpc');
const services = require('../admin/services');

const router = express.Router();
const APP = 'https://app.gmx.io/#/trade';

const copy = require('../gmx/copy');
const rankings = require('../gmx/rankings');
const auto = require('../gmx/auto');
const hlCopy = require('../hyperliquid/copy');

const refusal = fn => async (req, res) => {
  try { await fn(req, res); } catch (err) {
    if (err instanceof orders.OrderRefused || err instanceof regions.RegionBlocked || err instanceof copy.CopyRefused || err instanceof auto.AutoRefused || err instanceof hlCopy.CopyRefused) return res.status(err.status).json({ error: err.code, message: err.message, ...(err.extra || {}) });
    if (err.refused) return res.status(err.status).json({ error: err.code, message: err.message }); // the signing service's refusal
    if (err.code === 'service_paused') return res.status(503).json({ error: 'service_paused', message: err.message });
    if (err.isGmx || err.isProviderLimit) return res.status(503).json({ error: 'gmx_unavailable', message: err.isProviderLimit ? `GMX couldn't be reached: ${err.message}.` : err.message });
    if (err instanceof RpcError) return res.status(503).json({ error: 'arbitrum_unavailable', message: `Arbitrum couldn't be read just now (${String(err.message).slice(0, 120)}). Nothing was prepared.` });
    throw err;
  }
};
const off = res => res.status(503).json({ error: 'gmx_off', message: 'GMX perps aren\'t switched on on this server yet.' });

router.get('/v1/gmx/config', refusal(async (req, res) => {
  const r = regions.blockedFor(req, 'gmx');
  const { receiver, maxFactor } = orders.feeSettings();
  // Mention the referral code only once GMX records it as RektBull's (GMX_REFERRAL_OWNER): otherwise orders don't carry it.
  const referralLive = env.gmxEnabled && await orders.referralLive();
  res.json({
    enabled: env.gmxEnabled,
    chain: C.CHAIN, chain_id: C.CHAIN_ID, chain_hex: C.CHAIN_HEX,
    contracts: { exchange_router: C.ADDRESSES.exchangeRouter, router: C.ADDRESSES.router, order_vault: C.ADDRESSES.orderVault, reader: C.ADDRESSES.reader, usdc: C.ADDRESSES.usdc },
    source: C.SOURCE, app_url: APP,
    collateral: 'USDC',
    max_leverage: env.gmxMaxLeverage, max_slippage_bps: orders.MAX_SLIPPAGE_BPS, default_slippage_bps: orders.DEFAULT_SLIPPAGE_BPS,
    fee: receiver
      ? { receiver, max_pct: Number(maxFactor) / 1e28, note: 'RektBull\'s fee is GMX\'s UI fee: a share of the position size each order opens or closes, fixed into the order when it\'s created and taken by GMX only when the order executes. It isn\'t a token approval and nothing is taken if the order is cancelled.' }
      : { receiver: null, max_pct: 0, note: 'No fee receiver is set (GMX_UI_FEE_RECEIVER), so orders carry no RektBull fee.' },
    referral: referralLive
      ? { code: env.gmxReferralCode, note: `Orders carry RektBull's GMX referral code (${env.gmxReferralCode}) when your wallet has no code of its own: GMX gives you its referral discount on its own position fee, and RektBull a share of that fee. GMX keeps any code you already have.` }
      : { code: null, note: null },
    region: { blocked: r.blocked, country: r.country, message: r.reason },
  });
}));

router.get('/v1/gmx/markets', refusal(async (_req, res) => {
  if (!env.gmxEnabled) return off(res);
  res.json(await markets.list());
}));

const n = (v, d) => C.toNumber(v, d);

/** The signed-in wallet's GMX positions (with profit or loss at GMX's price now, before fees and funding), open orders, and balances. */
router.get('/v1/gmx/account', requireEvmWallet, refusal(async (req, res) => {
  if (!env.gmxEnabled) return off(res);
  const wallet = req.account.wallet;
  const [list, pos, ords, w] = await Promise.all([markets.read(), chain.positions(wallet), chain.orders(wallet, { partial: true }), chain.wallet(wallet)]);
  const byMarket = new Map(list.map(m => [m.market, m]));
  const positions = pos.filter(p => p.size_usd > 0n).map(p => {
    const m = byMarket.get(p.market);
    const usdcCollateral = p.collateral_token === C.ADDRESSES.usdc;
    const size = n(p.size_usd, 30);
    const value = m && m.price !== null ? n(p.size_tokens, m.index_decimals) * m.price : null;
    const collateral = usdcCollateral ? n(p.collateral_amount, C.USDC_DECIMALS) : null;
    return {
      market: p.market, symbol: m?.symbol || null, name: m?.name || null, side: p.is_long ? 'long' : 'short',
      size_usd: size, collateral_usdc: collateral, collateral_token: p.collateral_token,
      leverage: collateral ? size / collateral : null,
      entry_price: m ? (size / n(p.size_tokens, m.index_decimals)) : null,
      price: m?.price ?? null,
      pnl_usd: value === null ? null : (p.is_long ? value - size : size - value),
      // Positions with other collateral (opened on GMX itself) are shown, but closed on GMX: the page trades USDC only.
      managed_here: usdcCollateral && !!m,
      opened_at: p.increased_at ? new Date(p.increased_at * 1000).toISOString() : null,
    };
  });
  const openOrders = ords.map(o => {
    const m = byMarket.get(o.market);
    return {
      key: o.key, type: o.type, market: o.market, symbol: m?.symbol || null, side: o.is_long ? 'long' : 'short',
      size_usd: n(o.size_usd, 30), trigger_price: m && o.trigger_price > 0n ? n(o.trigger_price, 30 - m.index_decimals) : null,
      frozen: o.frozen, ui_fee_pct: n(o.ui_fee_factor, 28),
    };
  });
  res.json({
    wallet, positions, orders: openOrders,
    // Past the first page, one that couldn't be read (or over GMX's thousand) leaves the list short: said so (#265 review).
    ...(ords.complete === false ? { orders_note: `Only the first ${openOrders.length} of this wallet's GMX orders could be read just now: see the rest on GMX's page.` } : {}),
    balances: { usdc: n(w.usdc, C.USDC_DECIMALS), eth: n(w.eth, 18), usdc_allowance: n(w.allowance, C.USDC_DECIMALS) },
    note: 'Profit or loss is at GMX\'s price now, before GMX\'s fees, borrowing and funding; GMX\'s own page shows the liquidation price.',
    source: C.SOURCE, read_at: new Date().toISOString(),
  });
}));

/**
 * Prepares one action for the wallet to send: { action: 'open'|'close'|'take_profit'|'stop_loss'|'cancel', ... }.
 * Returns { chain_id, atomic, calls, summary }: the page hands the calls to the wallet (RB.sendCalls).
 */
router.post('/v1/gmx/orders', requireEvmWallet, refusal(async (req, res) => {
  if (!env.gmxEnabled) return off(res);
  const body = req.body || {};
  const wallet = req.account.wallet;
  const action = String(body.action || '');
  if (action === 'open') {
    regions.refuseIfBlocked(req, 'gmx');
    await services.refuseIfPaused('gmx');
    return res.json(await orders.open(wallet, body));
  }
  if (action === 'close') return res.json(await orders.close(wallet, body));
  if (action === 'take_profit' || action === 'stop_loss') return res.json(await orders.protect(wallet, { ...body, kind: action }));
  if (action === 'cancel') return res.json(await orders.cancel(wallet, body));
  res.status(400).json({ error: 'bad_action', message: 'Say what to prepare: open, close, take_profit, stop_loss or cancel.' });
}));

/* ── GMX traders: RektBull's board, following, and one-tap copies the wallet signs (gmx/rankings.js, gmx/copy.js) ── */

/** The board of GMX traders over ?window=24h, 7d (the default), 30d or 90d: public, read again every 15 minutes. */
router.get('/v1/gmx/traders', refusal(async (req, res) => {
  if (!env.gmxEnabled) return off(res);
  const w = String(req.query.window || '7d');
  if (!rankings.WINDOWS[w]) return res.status(400).json({ error: 'bad_window', message: `window must be one of: ${Object.keys(rankings.WINDOWS).join(', ')}.` });
  res.json(await rankings.board(w));
}));

router.get('/v1/gmx/copy', requireAuth, refusal(async (req, res) => res.json(await copy.overview(req.account))));
router.post('/v1/gmx/copy/follows', requireEvmWallet, refusal(async (req, res) => res.status(201).json(await copy.follow(req.account, req.body || {}))));
router.patch('/v1/gmx/copy/follows/:id', requireAuth, refusal(async (req, res) => res.json(await copy.update(req.account, req.params.id, req.body || {}))));
// Stopping is never blocked.
router.post('/v1/gmx/copy/follows/:id/stop', requireAuth, refusal(async (req, res) => res.json(await copy.stop(req.account, req.params.id))));
/**
 * Prepares a one-tap copy for the signed-in wallet to send: { chain_id, calls, summary, copy }. Copying an open is
 * refused in a blocked region or while GMX or its copying is paused; copying a close never is.
 */
router.post('/v1/gmx/copy/signals/:id/order', requireEvmWallet, refusal(async (req, res) => {
  if (!env.gmxEnabled) return off(res);
  if (await copy.signalKind(req.params.id) === 'open') {
    regions.refuseIfBlocked(req, 'gmx');
    await services.refuseIfPaused('gmx');
    await services.refuseIfPaused('gmx_copy');
  }
  res.json(await copy.prepare(req.account, req.params.id, req.body || {}));
}));

/*
 * Automatic GMX trading (gmx/auto.js): a key made for this approval alone, added on GMX as a subaccount of the user's
 * account by their own wallet, trading under the terms their wallet signed. Starting is refused in a blocked region or
 * while paused; stopping never is.
 */
router.get('/v1/gmx/auto', requireAuth, refusal(async (req, res) => res.json(await auto.overview(req.account, { place: regions.placeOf(req) }))));
router.post('/v1/gmx/auto/prepare', requireEvmWallet, refusal(async (req, res) => {
  regions.refuseIfBlocked(req, 'gmx');
  regions.refuseIfBlocked(req, 'gmx_auto');
  res.json(await auto.prepare(req.account, req.body || {}, { place: regions.placeOf(req) }));
}));
router.post('/v1/gmx/auto/terms', requireEvmWallet, refusal(async (req, res) => res.json(await auto.signTerms(req.account, req.body || {}))));
router.post('/v1/gmx/auto/activate', requireEvmWallet, refusal(async (req, res) => res.json(await auto.activate(req.account, req.body || {}))));
router.post('/v1/gmx/auto/allowances', requireEvmWallet, refusal(async (req, res) => res.json(auto.allowances(req.account, req.body || {}))));
// Stopping is never blocked.
router.post('/v1/gmx/auto/stop', requireAuth, refusal(async (req, res) => res.json(await auto.stop(req.account))));

/*
 * Copying Hyperliquid traders onto GMX (gmx/hlCopy.js, through hyperliquid/copy.js's watcher), under automatic GMX
 * trading. Starting is refused in a blocked region or while paused; stopping never is.
 */
router.get('/v1/gmx/hl-copy', requireEvmWallet, refusal(async (req, res) => res.json(await hlCopy.overview(req.account, { venue: 'gmx' }))));
router.post('/v1/gmx/hl-copy', requireEvmWallet, refusal(async (req, res) => {
  res.status(201).json(await hlCopy.follow(req.account, { ...(req.body || {}), venue: 'gmx' }, {
    before: async () => {
      regions.refuseIfBlocked(req, 'gmx');
      regions.refuseIfBlocked(req, 'gmx_auto');
      await services.refuseIfPaused('gmx');
      await services.refuseIfPaused('gmx_auto');
      await services.refuseIfPaused('perps_copy');
    },
  }));
}));
router.post('/v1/gmx/hl-copy/:id/stop', requireEvmWallet, refusal(async (req, res) => {
  const { rows: [f] } = await require('../config/db').query(`SELECT venue FROM hl_copy_follows WHERE id = $1 AND account_id = $2`, [req.params.id, req.account.id]);
  if (f && f.venue !== 'gmx') return res.status(404).json({ error: 'not_found', message: 'No such copy onto GMX.' });
  res.json(await hlCopy.stop(req.account, req.params.id, { close: req.body?.close === true }));
}));

module.exports = router;
