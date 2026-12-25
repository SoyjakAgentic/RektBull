/**
 * Aster perps (docs/ASTER.md). Manual trading only: the page makes a trading key in the user's browser, the user's
 * wallet approves it (perps only, never withdrawals) and RektBull's builder fee, and every request is signed in the
 * browser and passed on by the relay (aster/relay.js), which never signs and never receives a key.
 */
const express = require('express');
const env = require('../config/env');
const { requireEvmWallet } = require('../middleware/auth');
const aster = require('../providers/aster');
const markets = require('../aster/markets');
const relay = require('../aster/relay');
const A = require('../../public/aster-core.js');
const regions = require('../compliance/regions');
const services = require('../admin/services');
const auto = require('../aster/auto');
const copy = require('../hyperliquid/copy');
const agentKeys = require('../aster/agentKeys');

const router = express.Router();
const APP = 'https://www.asterdex.com/en/futures';

const refusal = fn => async (req, res) => {
  try { await fn(req, res); } catch (err) {
    if (err instanceof relay.RelayRefused || err instanceof regions.RegionBlocked || err instanceof auto.AutoRefused || err instanceof agentKeys.KeyRefused || err instanceof copy.CopyRefused) return res.status(err.status).json({ error: err.code, message: err.message, ...(err.extra || {}) });
    if (err.code === 'service_paused') return res.status(503).json({ error: 'service_paused', message: err.message });
    if (err.isAster || err.isProviderLimit) return res.status(err.status || 503).json({ error: 'aster_unavailable', message: err.isProviderLimit ? `Aster couldn't be reached: ${err.message}.` : err.message, aster_code: err.asterCode ?? null });
    throw err;
  }
};

function config(req) {
  const b = relay.builder();
  const r = regions.blockedFor(req, 'aster');
  return {
    enabled: env.asterEnabled,
    network: aster.network(),
    aster_chain: A.NETWORKS[aster.network()].asterChain,
    source: aster.SOURCE,
    app_url: APP,
    // Deposits and withdrawals are made on Aster itself, from the user's own wallet: the relay never carries one.
    deposit_note: 'Deposit and withdraw on Aster itself, from your own wallet. Aster needs a first deposit before an account can trade.',
    agent: { name: A.AGENT_NAME, days: 30, max_days: A.MAX_AGENT_DAYS },
    user_chain_id: A.USER_CHAIN_ID,
    builder: b
      ? { address: b.address, fee_rate: b.rate, fee_pct: Number(b.rate) * 100, name: 'RektBull', note: `RektBull's fee is ${Number(b.rate) * 100}% of each fill, taken by Aster when an order fills and never otherwise. You approve it once, as a most-per-fill rate: it isn't a token approval, and it can't be raised without a new signature from your wallet.` }
      : { address: null, note: 'No builder address is set (ASTER_BUILDER_ADDRESS), so orders carry no builder and RektBull takes no fee on them.' },
    region: { blocked: r.blocked, country: r.country, message: r.reason },
    auto: auto.status(),
  };
}

router.get('/v1/aster/config', (req, res) => res.json(config(req)));

router.get('/v1/aster/markets', refusal(async (_req, res) => {
  if (!env.asterEnabled) return res.status(503).json({ error: 'aster_off', message: 'Aster perps aren\'t switched on on this server yet.' });
  res.json(await markets.list());
}));

/**
 * One signed request, passed on to Aster: { action, signed }. For the signed-in wallet only; what opens or adds risk
 * is refused in a blocked region or while the service is paused, and closing, cancelling, revoking and reading never are.
 */
router.post('/v1/aster/relay', requireEvmWallet, refusal(async (req, res) => {
  if (!env.asterEnabled) return res.status(503).json({ error: 'aster_off', message: 'Aster perps aren\'t switched on on this server yet.' });
  const action = String(req.body?.action || '');
  const needsMarkets = ['order', 'leverage', 'marginType'].includes(action);
  // An approval of one of RektBull's own keys (any account's) only through the automatic-trading grant, with terms.
  let ourKey = false;
  if (action === 'approveAgent') { try { ourKey = await agentKeys.isOurs(relay.parse(req.body?.signed).agentAddress); } catch { /* the relay refuses it below */ } }
  const out = await relay.relay(action, req.body?.signed, {
    wallet: req.account.wallet, ourKey,
    markets: needsMarkets ? await markets.symbols() : new Set(),
    refuseIfBlocked: async () => { regions.refuseIfBlocked(req, 'aster'); await services.refuseIfPaused('aster'); },
  });
  res.json({ action: out.checked.action, result: out.result });
}));

/* ── automatic trading: a RektBull key of the account's own, with the terms the user's wallet signs (aster/auto.js) ── */

router.get('/v1/aster/auto', requireEvmWallet, refusal(async (req, res) => res.json(await auto.overview(req.account, { place: regions.placeOf(req) }))));

// The key the next approval names: this account's own, made and kept sealed by the signing service (aster/agentKeys.js).
// Free. Asking for one is refused in a blocked region or while paused, like the approval itself.
router.post('/v1/aster/auto/agent-key', requireEvmWallet, refusal(async (req, res) => {
  if (!env.asterEnabled || auto.whyOff()) return res.status(503).json({ error: 'not_enabled', message: auto.whyOff() || 'Aster perps aren\'t switched on on this server yet.' });
  regions.refuseAutoIfBlocked(req, 'aster'); await services.refuseIfPaused('aster');
  res.status(201).json(await agentKeys.prepare(req.account));
}));
router.get('/v1/aster/auto/agent-key', requireEvmWallet, refusal(async (req, res) => res.json({ key: await agentKeys.current(req.account) })));

/** { terms, signed }: the user's wallet signed terms for its key and approved it; refused in a blocked region or while paused. */
router.post('/v1/aster/auto/grant', requireEvmWallet, refusal(async (req, res) => {
  res.status(201).json(await auto.grant(req.account, req.body || {}, {
    place: regions.placeOf(req),
    before: async () => { regions.refuseAutoIfBlocked(req, 'aster'); await services.refuseIfPaused('aster'); },
  }));
}));
/** Stopping is never blocked. With { signed } (the wallet's removal of RektBull's key), Aster removes it too. */
router.post('/v1/aster/auto/revoke', requireEvmWallet, refusal(async (req, res) => res.json(await auto.revoke(req.account, req.body || {}))));
/** New terms the user's wallet signed for the grant that's on (limits, thin markets): sent to the signing service. */
router.post('/v1/aster/auto/terms', requireEvmWallet, refusal(async (req, res) => res.json(await auto.setTerms(req.account, req.body || {}))));

/** An automatic order the user queues: opens are held to the region and the switch; closes never are. */
router.post('/v1/aster/auto/orders', requireEvmWallet, refusal(async (req, res) => {
  if (req.body?.side !== 'close') { regions.refuseAutoIfBlocked(req, 'aster'); await services.refuseIfPaused('aster'); }
  res.status(201).json(await auto.queue(req.account, req.body || {}));
}));
router.delete('/v1/aster/auto/orders/:id', requireEvmWallet, refusal(async (req, res) => res.json(await auto.cancel(req.account, req.params.id))));

/* ── copying Hyperliquid traders onto Aster (aster/copy.js, through hyperliquid/copy.js's watcher) ── */

router.get('/v1/aster/copy', requireEvmWallet, refusal(async (req, res) => res.json(await copy.overview(req.account, { venue: 'aster' }))));
router.post('/v1/aster/copy', requireEvmWallet, refusal(async (req, res) => {
  res.status(201).json(await copy.follow(req.account, { ...(req.body || {}), venue: 'aster' }, {
    before: async () => { regions.refuseAutoIfBlocked(req, 'aster'); await services.refuseIfPaused('aster'); await services.refuseIfPaused('perps_copy'); },
  }));
}));
router.post('/v1/aster/copy/:id/stop', requireEvmWallet, refusal(async (req, res) => res.json(await copy.stop(req.account, req.params.id, { close: !!req.body?.close }))));

module.exports = router;
