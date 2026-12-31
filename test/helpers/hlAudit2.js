/**
 * The harness for the second Hyperliquid audit's proof tests (test/hlAudit2-*.test.js): the same stand-in Hyperliquid
 * as test/hlAutoLimits.test.js (a fresh database, an account with a grant and its own agent key, the signing service in
 * this process), with a few more hooks:
 *   - s.onRead(body): runs before any info read (throw from it to make that read fail);
 *   - s.onAccountRead: runs once, the next time an account's positions are read (as in hlAutoLimits);
 *   - s.openOrders: the account's resting orders, as Hyperliquid's frontendOpenOrders lists them.
 * Set the environment before requiring this file (its first require loads src/config/env).
 */
const fs = require('fs');
const path = require('path');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');

const DB = process.env.TEST_DATABASE_URL;
const { fakeKms, agentKeyFor, RING, WRAP_KEY } = require('./fakeKms');
Object.assign(process.env, {
  HL_WEIGHT_PER_MINUTE: '100000',
  JWT_SECRET: 'test-secret', PUBLIC_URL: 'https://rektbull.test', DATABASE_URL: DB || '',
  HL_ENABLED: 'true', HL_NETWORK: 'testnet', HL_AUTO_ENABLED: 'true', KMS_HL_AGENT_KEY_RING: RING, KMS_AGENT_WRAP_KEY: WRAP_KEY, HL_COPY_ENABLED: 'true',
  HL_BUILDER_ADDRESS: '0x' + 'b1'.repeat(20), HL_BUILDER_FEE_TENTHS_BPS: '10',
  ...(process.env.HL_AUDIT2_ENV ? JSON.parse(process.env.HL_AUDIT2_ENV) : {}),
});
const H = require('../../public/hl-core.js');
const hl = require('../../src/providers/hyperliquid');
const auto = require('../../src/hyperliquid/auto');
const agentKeys = require('../../src/hyperliquid/agentKeys');
const hlSigner = require('./hlSigner');

const fixture = name => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'hyperliquid', `${name}.json`), 'utf8'));
const DAY = 86400000;
const LIMITS = { max_trade_usd: 500, max_day_usd: 800, max_leverage: 5, markets: null };
const pos = (coin, szi, entryPx, pnl = '50') => ({ type: 'oneWay', position: { coin, szi: String(szi), entryPx: String(entryPx), positionValue: String(Math.abs(szi * entryPx)), unrealizedPnl: pnl, liquidationPx: null, marginUsed: '1', leverage: { type: 'isolated', value: 2 }, maxLeverage: 40, cumFunding: { sinceOpen: '0' } } });

async function setup(t, { limits = LIMITS, optIns = {} } = {}) {
  const db = require('../../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../../src/config/migrate').migrate();
  require('../../src/admin/settings').reset();
  for (const v of ['hyperliquid', 'hyperliquid_auto']) await require('../../src/compliance/regions').set(v, [], { wallet: '0xtest', reason: 'tests run from no country' });
  const user = ethers.Wallet.createRandom();
  const wallet = user.address.toLowerCase();
  const { rows: [acct] } = await db.query('INSERT INTO accounts (wallet) VALUES ($1) RETURNING id, wallet', [wallet]);
  const s = {
    db, acct, wallet, user, sent: [], held: { [wallet]: [] }, agentListed: true, orderStatus: () => ({ status: 'unknownOid' }), fills: [],
    onOrder: o => ({ filled: { totalSz: o.s, avgPx: o.p, oid: 1 } }), onRead: null, onAccountRead: null, builderApproved: 100,
    cloids: new Map(),
  };
  hl._reset();
  auto._resetNonce();
  await hlSigner.freshLedger(t);
  t.after(hlSigner.outsidePrices(() => fixture('metaAndAssetCtxs')));
  hl.setTransport(async (p, body) => {
    if (p === '/exchange') {
      s.sent.push(body);
      if (body.action.type === 'order') {
        const statuses = body.action.orders.map(o => s.onOrder(o));
        statuses.forEach((st, i) => { const oid = st?.resting?.oid ?? st?.filled?.oid; if (oid !== undefined && body.action.orders[i].c) s.cloids.set(oid, body.action.orders[i].c); });
        return { status: 'ok', response: { type: 'order', data: { statuses } } };
      }
      if (body.action.type === 'cancel') return { status: 'ok', response: { type: 'cancel', data: { statuses: body.action.cancels.map(() => 'success') } } };
      return { status: 'ok', response: { type: 'default' } };
    }
    if (s.onRead) await s.onRead(body);
    if (body.type === 'orderStatus') {
      const r = s.orderStatus(body);
      const c = typeof body.oid === 'number' ? s.cloids.get(body.oid) : body.oid;
      return r?.order?.order && !('cloid' in r.order.order) && c ? { ...r, order: { ...r.order, order: { ...r.order.order, cloid: c } } } : r;
    }
    if (body.type === 'userFills' || body.type === 'userFillsByTime') return typeof s.fills === 'function' ? s.fills() : s.fills;
    if (body.type === 'clearinghouseState' && s.onAccountRead && body.user === wallet) {
      const f = s.onAccountRead;
      s.onAccountRead = null;
      await f();
    }
    if (body.type === 'clearinghouseState') return { marginSummary: { accountValue: '100000', totalMarginUsed: '0', totalNtlPos: '0' }, withdrawable: '100000', assetPositions: (s.held[body.user] || []).filter(p => (String(p.position.coin).split(':')[1] === undefined ? !body.dex : String(p.position.coin).split(':')[0] === body.dex)), time: Date.now() };
    const v = {
      metaAndAssetCtxs: fixture('metaAndAssetCtxs'), frontendOpenOrders: s.openOrders || [], maxBuilderFee: s.builderApproved,
      extraAgents: s.agentListed ? [{ name: auto.AGENT_NAME, address: s.agent, validUntil: Date.now() + DAY }] : [],
      userRole: s.agentListed && body.user === s.agent ? { role: 'agent', data: { user: wallet } } : { role: 'missing' },
    }[body.type];
    return v !== undefined ? v : hlSigner.answer(body, fixture('metaAndAssetCtxs'), { bookUsd: s.bookUsd });
  });
  s.kms = fakeKms();
  agentKeys.setClientForTests(s.kms);
  t.after(() => agentKeys.setClientForTests(null));
  s.agent = await agentKeyFor(acct);
  const until = Date.now() + 20 * DAY;
  const action = H.approveAgentAction({ mainnet: false, signatureChainId: 42161, agentAddress: s.agent, name: auto.AGENT_NAME, validUntilMs: until, nonce: Date.now() });
  const td = H.userTypedData(action);
  const terms = await hlSigner.signedTerms(user, { agent: s.agent, validUntil: until, limits, optIns });
  s.grant = await auto.grant(acct, { approval: { action, nonce: action.nonce, signature: H.wireSignature(await user.signTypedData(td.domain, td.types, td.message)) }, terms });
  assert.equal(s.grant.terms_delivered, true, s.grant.terms_error);
  return s;
}
const orders = s => s.sent.filter(b => b.action.type === 'order');
const opensSent = s => orders(s).filter(b => b.action.orders.some(o => !o.r));
const row = async (s, id) => (await s.db.query('SELECT * FROM hl_auto_intents WHERE id = $1', [id])).rows[0];

module.exports = { DB, setup, orders, opensSent, row, pos, fixture, LIMITS, DAY };
