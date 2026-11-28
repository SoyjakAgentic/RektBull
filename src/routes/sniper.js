/**
 * The graduation sniper (trade/sniper.js, docs/SNIPER.md): the user's budget for automatic buys at graduation and
 * their exits. RektBull prepares each transaction; the user's own wallet signs and sends it. Placing a budget is new
 * work, refused while the sniper is paused; cancelling, withdrawing and changing the exits never are.
 */
const express = require('express');
const { requireAuth, currentWallets } = require('../middleware/auth');
const services = require('../admin/services');
const sniper = require('../trade/sniper');

const router = express.Router();

const handle = fn => async (req, res, next) => {
  try { await fn(req, res); } catch (err) {
    if (err.isTradeBlocked) return res.status(err.status || 422).json({ error: 'sniper_refused', message: err.message });
    next(err);
  }
};

router.get('/v1/solana/sniper', requireAuth, handle(async (req, res) => res.json(await sniper.list(req.account))));
// What was checked and sniped lately: public, like the Launches feed it sits on.
router.get('/v1/solana/sniper/recent', handle(async (_req, res) => res.json({
  off: sniper.config().off || null, items: await sniper.recent(), defaults: await sniper.defaults(),
  sol_usd: await require('../providers/prices').usdPrice('coingecko:solana').catch(() => null), // for the worst case in dollars
})));
router.post('/v1/solana/sniper/budgets', currentWallets, services.gate('sniper'), handle(async (req, res) => res.status(201).json(await sniper.prepare(req.account, req.body || {}))));
router.post('/v1/solana/sniper/budgets/:id/confirm', requireAuth, handle(async (req, res) => res.json(await sniper.confirm(req.account, req.params.id))));
router.post('/v1/solana/sniper/budgets/:id/cancel', requireAuth, handle(async (req, res) => res.json(await sniper.cancel(req.account, req.params.id))));
router.put('/v1/solana/sniper/budgets/:id/exits', requireAuth, handle(async (req, res) => res.json(await sniper.setExits(req.account, req.params.id, req.body || {}))));
router.post('/v1/solana/sniper/positions/:id/withdraw', requireAuth, handle(async (req, res) => res.json(await sniper.withdraw(req.account, req.params.id))));

module.exports = router;
