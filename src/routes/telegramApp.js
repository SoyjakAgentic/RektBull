/**
 * The Telegram Mini App's API (telegram/webapp.js, docs/TELEGRAM_APP.md). Its token works here and nowhere else.
 */
const express = require('express');
const db = require('../config/db');
const regions = require('../compliance/regions');
const services = require('../admin/services');
const markets = require('../hyperliquid/markets');
const auto = require('../hyperliquid/auto');
const webapp = require('../telegram/webapp');
const tgPerps = require('../telegram/perps');

const router = express.Router();

const handled = fn => async (req, res, next) => {
  try { await fn(req, res); } catch (err) {
    if (err instanceof webapp.WebAppRefused) return res.status(err.status).json({ error: 'refused', message: err.message });
    if (err instanceof regions.RegionBlocked) return res.status(err.status).json({ error: err.code, message: err.message });
    if (err instanceof auto.AutoRefused) return res.status(err.status).json({ error: err.code, message: err.message });
    if (err instanceof tgPerps.TgRefused) return res.status(409).json({ error: 'refused', message: err.message });
    if (err.isHyperliquid || err.isProviderLimit) return res.status(503).json({ error: 'hyperliquid_unavailable', message: err.message });
    next(err);
  }
};

/** Only a Telegram token, for an account whose chat is still linked. */
function telegramOnly(req, res, next) {
  if (!req.account) return res.status(401).json({ error: 'sign_in_required', message: 'Open RektBull from Telegram again.' });
  if (req.account.scope !== webapp.SCOPE) return res.status(403).json({ error: 'telegram_only', message: 'This is the Telegram app\'s own API.' });
  webapp.stillLinked(req.account).then(ok => (ok ? next() : res.status(401).json({ error: 'unlinked', message: 'This Telegram is no longer linked to the account. Link it again on rektbull.com.' })), next);
}

/** Opening the Mini App: Telegram's signed launch data in, a Telegram token out. The Telegram region list applies. */
router.post('/v1/tg/session', handled(async (req, res) => {
  regions.refuseIfBlocked(req, 'telegram');
  res.json(await webapp.session(req.body?.init_data));
}));

/** The Mini App's first screen: automatic trading, the positions, and the latest alerts. */
router.get('/v1/tg/home', telegramOnly, handled(async (req, res) => {
  const account = req.account;
  const [ov, trading, { rows: alerts }] = await Promise.all([
    // A visit from the user's own device: where they are, for their automatic orders (as on the Perps page).
    auto.overview(account, { place: regions.placeOf(req) }),
    tgPerps.status(account.id, account.tg),
    db.query(`SELECT id, kind, severity, title, detail, created_at FROM monitor_alerts WHERE account_id = $1 ORDER BY created_at DESC LIMIT 20`, [account.id]),
  ]);
  let positions = null; let positionsError = null; let source = null;
  if (account.wallet) {
    try {
      const a = await markets.account(account.wallet, { ms: 3000 });
      source = a.source;
      if (a.positions_error) positionsError = a.positions_error; else positions = a.positions;
    } catch (err) { positionsError = `Positions couldn't be read: ${err.message}`; }
  } else positionsError = 'Hyperliquid accounts belong to EVM wallets: link one to your RektBull account on rektbull.com.';
  const g = ov.grant && ov.grant.status === 'active' && new Date(ov.grant.valid_until) > new Date() ? ov.grant : null;
  res.json({
    perps: {
      enabled: ov.enabled, why_off: ov.why_off, grant: g, used_24h_usd: ov.used_24h_usd, fee: ov.fee,
      enforced_by_rektbull: ov.enforced_by_rektbull, most_you_can_lose: ov.most_you_can_lose,
      positions, positions_error: positionsError, source, intents: ov.intents.slice(0, 10),
    },
    trading: { enabled: trading.enabled, risk: trading.risk },
    alerts: alerts.map(a => ({
      id: Number(a.id), kind: a.kind, severity: a.severity, title: a.title, at: a.created_at,
      link: a.detail?.link || null, copy: a.detail?.copy || null, token: a.detail?.token || null,
    })),
  });
}));

/** Opens a position: "Trade from Telegram" on, both Hyperliquid region lists (from the user's own device), confirmed in the app. */
router.post('/v1/tg/perps/open', telegramOnly, handled(async (req, res) => {
  const account = req.account;
  if (!(await tgPerps.status(account.id, account.tg)).enabled) {
    return res.status(409).json({ error: 'telegram_trading_off', message: 'Trading from Telegram is off for this chat. Switch on "Trade from Telegram" in the Automatic trading section of the Perps page on rektbull.com (a chat linked since it was switched on trades once it\'s switched on again).' });
  }
  regions.refuseAutoIfBlocked(req, 'hyperliquid');
  await services.refuseIfPaused('perps');
  const why = await tgPerps.openRefusal(account);
  if (why) return res.status(409).json({ error: 'refused', message: why });
  const b = req.body || {};
  if (!['long', 'short'].includes(b.side)) return res.status(400).json({ error: 'bad_request', message: 'side must be long or short.' });
  const intent = await auto.queue(account, {
    coin: b.coin, side: b.side, size_usd: b.size_usd, leverage: b.leverage,
    stop_loss_pct: b.stop_loss_pct ?? null, take_profit_pct: b.take_profit_pct ?? null,
  }, { source: 'user', reason: 'From the Telegram app', notifyChat: String(account.tg) });
  res.status(201).json({ intent, message: 'Queued: sent within about 15 seconds. The result comes to this chat.' });
}));

/** Closes a position: a way out, never held back by a region, a pause or the Telegram switch. */
router.post('/v1/tg/perps/close', telegramOnly, handled(async (req, res) => {
  const intent = await auto.queue(req.account, { coin: req.body?.coin, side: 'close' }, { source: 'user', reason: 'From the Telegram app', notifyChat: String(req.account.tg) });
  res.status(201).json({ intent, message: 'Closing: sent within about 15 seconds. The result comes to this chat.' });
}));

module.exports = router;
