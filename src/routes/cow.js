/**
 * CoW Swap (trade/cow.js, docs/COWSWAP.md). RektBull checks the trade and builds the order; the user's own wallet
 * signs it (a message, not a transaction), and RektBull passes it to CoW's order book. A new buy is refused while the
 * service is paused; sales, placing what was already quoted, following and cancelling never are.
 */
const express = require('express');
const { requireAuth, requireEvmWallet } = require('../middleware/auth');
const services = require('../admin/services');
const cow = require('../trade/cow');

const router = express.Router();

const handle = fn => async (req, res, next) => {
  try { await fn(req, res); } catch (err) {
    if (err.isTradeBlocked) {
      return res.status(err.status || 422).json({ error: 'swap_refused', message: err.message, ...(err.needsAcknowledgement ? { needs_acknowledgement: true, risks: err.risks } : {}) });
    }
    if (err.status && err.status < 500) return res.status(err.status).json({ error: err.code || 'bad_request', message: err.message });
    next(err);
  }
};
const isSell = req => String(req.body?.side || '').toLowerCase() === 'sell';

router.get('/v1/cow/config', (_req, res) => res.json(cow.config()));
router.post('/v1/cow/quotes', requireEvmWallet, services.gate('trade', isSell), services.gate('cow', isSell), handle(async (req, res) => res.status(201).json(await cow.quote(req.account, req.body || {}))));
router.post('/v1/cow/orders/:id/sign', requireEvmWallet, handle(async (req, res) => res.json(await cow.place(req.account, req.params.id, req.body?.signature))));
router.get('/v1/cow/orders/:id', requireAuth, handle(async (req, res) => res.json(await cow.get(req.account, req.params.id))));
router.get('/v1/cow/orders', requireAuth, handle(async (req, res) => res.json({ orders: await cow.list(req.account) })));
router.post('/v1/cow/orders/:id/cancel', requireAuth, handle(async (req, res) => res.json(await cow.cancelData(req.account, req.params.id))));
router.post('/v1/cow/orders/:id/cancel/signed', requireAuth, handle(async (req, res) => res.json(await cow.cancel(req.account, req.params.id, req.body?.signature))));

module.exports = router;
