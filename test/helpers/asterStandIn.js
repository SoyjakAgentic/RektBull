/**
 * A stand-in Aster for automatic-trading tests (test/asterAutoResult.test.js, test/asterAudit2.test.js), against Postgres:
 * a fresh database, an account with a grant on its own key (test/helpers/asterKeys.js), and a stand-in Aster that
 * records what it's sent and answers as the test sets `s`:
 *   - answer: 'result' (Aster's final IOC status, as asked), 'ack' (Aster's default, before matching), 'lost' (it fills,
 *     but no answer comes back);
 *   - lostExit: the next stop-loss or take-profit is taken, its answer lost; exitDown: the next ones aren't taken and
 *     get no answer (exitDownFor: a Set of the order types that aren't); refuseExit: the next one is refused with that Aster error code (limitExit: rate-limited);
 *   - liq: { symbol: price }, the liquidation price Aster shows on that position; cancelDown: cancels get no answer;
 *   - trades, failTrades, failQuery, queryDown, partial, onPost, onQuery, onPositions: the account's trades and reads, as before.
 * The caller sets the environment (ASTER_BUILDER_ADDRESS = BUILDER, ASTER_AGENT_IP_WHITELIST = IPS) before requiring src.
 */
const { ethers } = require('ethers');
const { fakeKms } = require('./fakeKms');
const asterKeys = require('./asterKeys');

const BUILDER = '0x' + 'b1'.repeat(20);
const IPS = '203.0.113.7';

const form = s => Object.fromEntries(String(s || '').split('&').filter(Boolean).map(p => [p.slice(0, p.indexOf('=')), decodeURIComponent(p.slice(p.indexOf('=') + 1))]));
const hlPos = (coin, szi, entryPx) => ({ type: 'oneWay', position: { coin, szi: String(szi), entryPx: String(entryPx), positionValue: String(Math.abs(szi * entryPx)), unrealizedPnl: '0', liquidationPx: null, marginUsed: '1', leverage: { type: 'isolated', value: 3 }, maxLeverage: 40, cumFunding: { sinceOpen: '0' } } });

/** A fresh database, an account with a grant, and a stand-in Aster whose answers the test picks with `s.answer`. */
async function setup(t, limits) {
  const aster = require('../../src/providers/aster');
  const hl = require('../../src/providers/hyperliquid');
  const db = require('../../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../../src/config/migrate').migrate();
  require('../../src/admin/settings').reset();
  for (const v of ['aster', 'aster_auto']) await require('../../src/compliance/regions').set(v, [], { wallet: '0xtest', reason: 'tests run from no country' });
  await require('./hlSigner').freshLedger(t); // the signing service's own records
  require('../../src/signer/keystore').setClientForTests(fakeKms());
  t.after(() => require('../../src/signer/keystore').setClientForTests(null));
  const approved = {}; // the keys each account approved on the stand-in Aster
  const user = ethers.Wallet.createRandom();
  const wallet = user.address.toLowerCase();
  // answer: 'result' (Aster's final IOC status, as asked), 'ack' (Aster's default, before matching), 'lost' (it fills,
  // but no answer comes back)
  const s = { db, wallet, sent: [], positions: {}, orders: {}, answer: 'result', leader: ethers.Wallet.createRandom().address.toLowerCase() };
  aster._reset();
  aster.setTransport(async ({ method, path, query, body }) => {
    const ok = data => ({ status: 200, data });
    if (path === '/fapi/v3/exchangeInfo') {
      const sym = (symbol, base) => ({ symbol, baseAsset: base, quoteAsset: 'USDT', contractType: 'PERPETUAL', status: 'TRADING', filters: [{ filterType: 'LOT_SIZE', stepSize: '0.001', minQty: '0.001' }, { filterType: 'MARKET_LOT_SIZE', stepSize: '0.001' }, { filterType: 'PRICE_FILTER', tickSize: '0.1' }, { filterType: 'MIN_NOTIONAL', notional: '5' }] });
      return ok({ symbols: [sym('BTCUSDT', 'BTC'), sym('ETHUSDT', 'ETH')] });
    }
    if (path === '/fapi/v3/ticker/24hr') return ok([{ symbol: 'BTCUSDT', quoteVolume: '900000000' }, { symbol: 'ETHUSDT', quoteVolume: '500000000' }]);
    if (path === '/fapi/v3/premiumIndex') return ok([{ symbol: 'BTCUSDT', markPrice: '65000', indexPrice: '65000' }, { symbol: 'ETHUSDT', markPrice: '3000', indexPrice: '3000' }]);
    const p = form(query || body);
    s.sent.push({ method, path, p });
    const a = asterKeys.agents(approved, { method, path, p });
    if (a) return a;
    if (path === '/fapi/v3/builder') return ok([{ builderAddress: BUILDER, maxFeeRate: '0.001' }]);
    if (path === '/fapi/v3/positionRisk' && s.onPositions) { const said = await s.onPositions(p); if (said) return said; } // as positions are read (an answer it gives instead is sent)
    if (path === '/fapi/v3/positionRisk') return ok(Object.values(s.positions).filter(x => !p.symbol || x.symbol === p.symbol).map(x => ({ ...x, liquidationPrice: String(s.liq?.[x.symbol] ?? 0) })));
    if (path === '/fapi/v3/marginType') return { status: 400, data: { code: -4046, msg: 'No need to change margin type.' } };
    if (path === '/fapi/v3/userTrades') { // the account's trades: the user's own, as the test sets them
      if (s.failTrades) return { status: 504, data: 'Gateway Timeout' };
      return ok((s.trades || []).filter(x => x.symbol === p.symbol && x.time >= Number(p.startTime) && x.time <= Number(p.endTime)).slice(0, Number(p.limit) || 1000)); // oldest first, at most limit
    }
    if (path === '/fapi/v3/order' && method === 'GET') {
      if (s.failQuery && p.orderId === s.failQuery) return { status: 504, data: 'Gateway Timeout' };
      if (s.queryDown) return { status: 504, data: 'Gateway Timeout' };
      if (s.onQuery) await s.onQuery(p); // as an order is read (the test may change it between reads)
      const o = p.origClientOrderId ? s.orders[p.origClientOrderId] : Object.values(s.orders).find(x => String(x.orderId) === p.orderId);
      return o ? ok({ ...o }) : { status: 400, data: { code: -2013, msg: 'Order does not exist.' } }; // a copy, as over the wire
    }
    if (path === '/fapi/v3/order' && method === 'DELETE') {
      if (s.onCancel) { const f = s.onCancel; s.onCancel = null; await f(p); } // as the first cancel reaches Aster
      if (s.cancelDown) return { status: 504, data: 'Gateway Timeout' }; // no answer: not cancelled
      const o = p.origClientOrderId ? s.orders[p.origClientOrderId] : Object.values(s.orders).find(x => String(x.orderId) === p.orderId);
      if (!o || !['NEW', 'PARTIALLY_FILLED'].includes(o.status)) return { status: 400, data: { code: -2011, msg: 'Unknown order sent.' } };
      o.status = 'CANCELED';
      return ok(o);
    }
    if (path === '/fapi/v3/order' && method === 'POST') {
      if (s.onPost) { const f = s.onPost; s.onPost = null; await f(p); }
      const orderId = s.sent.length;
      if (p.type !== 'LIMIT') { // a stop-loss or take-profit: it waits
        if (s.exitDown || s.exitDownFor?.has(p.type)) return { status: 504, data: 'Gateway Timeout' }; // not taken, no answer
        if (s.limitExit) { s.limitExit = false; return { status: 429, data: { code: -1003, msg: 'Too many requests.' } }; } // rate-limited: not taken
        if (s.refuseExit) { const code = s.refuseExit; s.refuseExit = null; return { status: 400, data: { code, msg: 'Order would immediately trigger.' } }; }
        const o = { orderId, clientOrderId: p.newClientOrderId || `x${orderId}`, symbol: p.symbol, side: p.side, type: p.type, origType: p.type, status: 'NEW', executedQty: '0', avgPrice: '0', origQty: p.quantity || '0', price: '0', stopPrice: p.stopPrice || '0', time: Date.now() };
        s.orders[o.clientOrderId] = o;
        if (s.onExit) await s.onExit(o); // as an exit is placed (the test may fill it at once)
        if (s.lostExit) { s.lostExit = false; return { status: 504, data: 'Gateway Timeout' }; } // taken, its answer lost
        return ok(o);
      }
      let fillQty = p.quantity;
      if (s.partial && p.reduceOnly === 'true') { s.partial = false; fillQty = String(Math.round(Number(p.quantity) / 2 * 1000) / 1000); }
      const qty = Number(fillQty) * (p.side === 'BUY' ? 1 : -1);
      const amt = Math.round((Number(s.positions[p.symbol]?.positionAmt || 0) + qty) * 1000) / 1000;
      if (amt === 0) delete s.positions[p.symbol];
      else s.positions[p.symbol] = { symbol: p.symbol, positionAmt: String(amt), marginType: 'isolated', leverage: '3', unRealizedProfit: '1', entryPrice: p.price };
      const filled = { orderId, clientOrderId: p.newClientOrderId, symbol: p.symbol, side: p.side, type: p.type, status: 'FILLED', executedQty: fillQty, cumQuote: String(Number(fillQty) * Number(p.price)), avgPrice: p.price, origQty: p.quantity, price: p.price };
      s.orders[p.newClientOrderId] = filled;
      if (s.answer === 'lost') return { status: 504, data: 'Gateway Timeout' };
      if (s.answer === 'result' && p.newOrderRespType === 'RESULT') return ok(filled);
      return ok({ ...filled, status: 'NEW', executedQty: '0', cumQuote: '0', avgPrice: '0.00000' });
    }
    return ok({ code: 200, msg: 'success' });
  });
  hl._reset();
  s.held = { [s.leader]: [] };
  hl.setTransport(async (_p, b) => (b.type === 'clearinghouseState' ? { marginSummary: { accountValue: '1000' }, assetPositions: s.held[b.user] || [] } : null));
  const { rows: [acct] } = await db.query('INSERT INTO accounts (wallet) VALUES ($1) RETURNING id, wallet', [wallet]);
  s.acct = acct;
  s.grant = await asterKeys.grant(acct, user, { limits, ips: IPS });
  s.grantRow = (await db.query('SELECT * FROM aster_auto_grants WHERE id = $1', [s.grant.id])).rows[0];
  return s;
}
const limitOrders = s => s.sent.filter(x => x.path === '/fapi/v3/order' && x.method === 'POST' && x.p.type === 'LIMIT');
const stops = s => s.sent.filter(x => x.path === '/fapi/v3/order' && x.method === 'POST' && x.p.type === 'STOP_MARKET');

module.exports = { BUILDER, IPS, form, hlPos, setup, limitOrders, stops };
