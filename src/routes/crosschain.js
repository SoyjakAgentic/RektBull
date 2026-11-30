/**
 * Cross-chain swaps (trade/crosschain.js, docs/CROSSCHAIN.md). RektBull checks each quote and prepares the
 * transactions; the user's own wallet sends them. A new quote is refused while the service is paused; a swap
 * already sent is always followed to the end.
 */
const express = require('express');
const { requireAuth } = require('../middleware/auth');
const services = require('../admin/services');
const xc = require('../trade/crosschain');

const router = express.Router();

const handle = fn => async (req, res, next) => {
  try { await fn(req, res); } catch (err) {
    if (err.isTradeBlocked) return res.status(err.status || 422).json({ error: 'swap_refused', message: err.message });
    next(err);
  }
};

router.get('/v1/crosschain/config', (_req, res) => res.json(xc.config()));
router.post('/v1/crosschain/quotes', requireAuth, services.gate('crosschain'), handle(async (req, res) => res.status(201).json(await xc.quote(req.account, req.body || {}))));
router.post('/v1/crosschain/swaps/:id/submitted', requireAuth, handle(async (req, res) => res.json(await xc.submitted(req.account, req.params.id, req.body?.tx_hash))));
router.get('/v1/crosschain/swaps/:id', requireAuth, handle(async (req, res) => res.json(await xc.get(req.account, req.params.id))));
router.get('/v1/crosschain/swaps', requireAuth, handle(async (req, res) => res.json({ swaps: await xc.list(req.account) })));

module.exports = router;
