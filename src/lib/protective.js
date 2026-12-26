/**
 * Which API requests protect money already in a position: a sale, a close, a stop-loss, a cancel, stopping automatic
 * trading or a copy, withdrawing from a hold, revoking a permission, and the browser's report of what a venue answered.
 * These are never to be crowded out by reads (#217 review): the per-IP request limit gives them a bucket of their own
 * (src/app.js), and the provider calls they make are protective (providers/usage.protective), so a provider's daily
 * allowance never refuses them.
 *
 * Read by path and, where one route both opens and closes, by its body. Admin routes are never protective.
 */

// Paths that only ever end, reduce or report: by their last segment.
const ENDS = new Set(['stop', 'cancel', 'cancel-all', 'cancelled', 'revoke', 'result', 'withdraw', 'exits', 'close', 'submitted']);

/** Hyperliquid's relay: a cancel, or orders that are all reduce-only (a close, a stop-loss, a take-profit). */
function hlProtective(body) {
  const a = body?.action || {};
  if (a.type === 'cancel' || a.type === 'cancelByCloid' || a.type === 'scheduleCancel') return true;
  if (a.type === 'order') return Array.isArray(a.orders) && a.orders.length > 0 && a.orders.every(o => o?.r === true);
  return false;
}

function isProtective(req) {
  const path = req.path || '';
  if (!path.startsWith('/v1/') || path.startsWith('/v1/admin/')) return false;
  const method = req.method;
  if (method === 'DELETE') return true; // every DELETE in the API ends something (an order, an automatic order)
  if (method !== 'POST' && method !== 'PUT') return false;
  const last = path.split('/').filter(Boolean).pop();
  if (ENDS.has(last)) return true;
  const body = req.body || {};
  if (path === '/v1/polymarket/orders') return String(body.side || '').toUpperCase() === 'SELL';
  // A one-tap copy of a trader's sale names how many shares to sell; a copied buy names dollars.
  if (/^\/v1\/polymarket\/copy\/signals\/[^/]+\/order$/.test(path)) return body.size !== undefined && body.amount_usd === undefined;
  if (path === '/v1/gmx/orders') return ['close', 'stop_loss', 'take_profit', 'cancel'].includes(String(body.action || ''));
  if (path === '/v1/hyperliquid/exchange') return hlProtective(body);
  if (path === '/v1/aster/relay') return String(body.action || '') === 'cancel';
  if (path === '/v1/trading/trades') return String(body.side || '') === 'sell';
  // A sale's preview, unless it's the page's own background refresh of one (public/trade.js keepFresh), which the user
  // didn't ask for and mustn't take the capacity kept for exits (#249 review).
  if (path === '/v1/trading/preview') return String(body.side || '') === 'sell' && body.refresh !== true;
  return false;
}

module.exports = { isProtective };
