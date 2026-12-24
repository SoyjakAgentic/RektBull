/**
 * The perps pages' charts (docs/CHARTS.md): GET /v1/charts/:venue/candles?market=&size=, for hyperliquid, aster and
 * gmx. Free and open to everyone, as the venues' own market data is; each answer names its source.
 */
const express = require('express');
const charts = require('../charts/candles');

const router = express.Router();

router.get('/v1/charts/:venue/candles', async (req, res) => {
  try {
    const out = await charts.candles({ venue: String(req.params.venue), market: req.query.market, size: req.query.size });
    res.set('cache-control', `public, max-age=${Math.min(10, charts.CACHE_SECONDS[out.size])}`);
    res.json(out);
  } catch (err) {
    if (err instanceof charts.ChartRefused) return res.status(err.status).json({ error: 'refused', message: err.message });
    if (err.isHyperliquid || err.isAster || err.isGmx || err.isProviderLimit) return res.status(err.status || 503).json({ error: 'unavailable', message: err.message });
    throw err;
  }
});

module.exports = router;
