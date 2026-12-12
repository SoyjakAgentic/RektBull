/**
 * Copy budgets in DEX pools on Ethereum, Arbitrum, Base, BNB Chain and Robinhood Chain (trade/dexBudgets.js, docs/BUDGET_ORDERS.md "DEX
 * pools"): the user's budget for copying the wallets they follow, its copy settings and exits. RektBull prepares each
 * call; the user's own wallet sends it. Opening a budget is new work, refused while the sniper is paused; cancelling,
 * withdrawing and changing the settings never are.
 */
const express = require('express');
const { requireAuth, currentWallets } = require('../middleware/auth');
const services = require('../admin/services');
const budgets = require('../trade/dexBudgets');

const router = express.Router();

const handle = fn => async (req, res, next) => {
  try { await fn(req, res); } catch (err) {
    if (err.isTradeBlocked) return res.status(err.status || 422).json({ error: 'budget_refused', message: err.message });
    next(err);
  }
};

router.get('/v1/dex/budgets', requireAuth, handle(async (req, res) => res.json(await budgets.list(req.account))));
// The screen's defaults: public, like the Launches page it sits on.
router.get('/v1/dex/budgets/defaults', handle(async (req, res) => {
  const chain = Object.keys(budgets.CHAINS).includes(req.query.chain) ? req.query.chain : 'base';
  const quote = budgets.quotesOf(chain).find(q => q.symbol === String(req.query.quote_symbol || '').toUpperCase())?.address || null;
  res.json({ off: budgets.config().off || null, chain, defaults: await budgets.defaults(chain, quote) });
}));
router.post('/v1/dex/budgets', currentWallets, services.gate('sniper'), handle(async (req, res) => res.status(201).json(await budgets.prepare(req.account, req.body || {}))));
router.post('/v1/dex/budgets/:id/confirm', requireAuth, handle(async (req, res) => res.json(await budgets.confirm(req.account, req.params.id, req.body || {}))));
router.post('/v1/dex/budgets/:id/cancel', requireAuth, handle(async (req, res) => res.json(await budgets.cancel(req.account, req.params.id))));
router.put('/v1/dex/budgets/:id/settings', requireAuth, handle(async (req, res) => res.json(await budgets.setSettings(req.account, req.params.id, req.body || {}))));
router.post('/v1/dex/budgets/positions/:id/withdraw', requireAuth, handle(async (req, res) => res.json(await budgets.withdraw(req.account, req.params.id))));

module.exports = router;
