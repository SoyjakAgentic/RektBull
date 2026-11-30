/**
 * Budgets on BNB Chain and Base (trade/memeBudgets.js, docs/BUDGET_ORDERS.md "BNB Chain and Base"): the user's budget
 * for the graduation sniper or copy buys, and its exits. RektBull prepares each call; the user's own wallet sends it.
 * Opening a budget is new work, refused while the sniper is paused; cancelling, withdrawing and changing the exits
 * never are.
 */
const express = require('express');
const { requireAuth, currentWallets } = require('../middleware/auth');
const services = require('../admin/services');
const budgets = require('../trade/memeBudgets');

const router = express.Router();

const handle = fn => async (req, res, next) => {
  try { await fn(req, res); } catch (err) {
    if (err.isTradeBlocked) return res.status(err.status || 422).json({ error: 'budget_refused', message: err.message });
    next(err);
  }
};

router.get('/v1/evm/budgets', requireAuth, handle(async (req, res) => res.json(await budgets.list(req.account))));
// What was checked and sniped lately, and the screen's defaults: public, like the Launches feed it sits on.
router.get('/v1/evm/budgets/recent', handle(async (req, res) => {
  const chain = ['bsc', 'base'].includes(req.query.chain) ? req.query.chain : 'bsc';
  const kind = req.query.kind === 'copy' ? 'copy' : 'snipe';
  const quote = budgets.quotesOf(chain).find(q => q.symbol === String(req.query.quote_symbol || '').toUpperCase())?.address || null;
  res.json({ off: budgets.config().off || null, chain, items: await budgets.recent(chain), defaults: await budgets.defaults(chain, quote, kind) });
}));
router.post('/v1/evm/budgets', currentWallets, services.gate('sniper'), handle(async (req, res) => res.status(201).json(await budgets.prepare(req.account, req.body || {}))));
router.post('/v1/evm/budgets/:id/confirm', requireAuth, handle(async (req, res) => res.json(await budgets.confirm(req.account, req.params.id, req.body || {}))));
router.post('/v1/evm/budgets/:id/cancel', requireAuth, handle(async (req, res) => res.json(await budgets.cancel(req.account, req.params.id))));
router.put('/v1/evm/budgets/:id/exits', requireAuth, handle(async (req, res) => res.json(await budgets.setExits(req.account, req.params.id, req.body || {}))));
router.post('/v1/evm/budgets/positions/:id/withdraw', requireAuth, handle(async (req, res) => res.json(await budgets.withdraw(req.account, req.params.id))));

module.exports = router;
