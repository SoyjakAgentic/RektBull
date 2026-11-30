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

const router = express.Router();
const APP = 'https://www.asterdex.com/en/futures';

const refusal = fn => async (req, res) => {
  try { await fn(req, res); } catch (err) {
    if (err instanceof relay.RelayRefused || err instanceof regions.RegionBlocked) return res.status(err.status).json({ error: err.code, message: err.message });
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
  const out = await relay.relay(action, req.body?.signed, {
    wallet: req.account.wallet,
    markets: needsMarkets ? await markets.symbols() : new Set(),
    refuseIfBlocked: async () => { regions.refuseIfBlocked(req, 'aster'); await services.refuseIfPaused('aster'); },
  });
  res.json({ action: out.checked.action, result: out.result });
}));

module.exports = router;
