/**
 * Regression tests from the second audit of the signing service (SG2-n). Each asserts the behaviour the policy in
 * CLAUDE.md ("Automatic trading uses session keys only") and the docs ask for; on main at 8c80479 each one FAILS, which
 * is the finding. Same harnesses as test/hlSignerPolicy.test.js, test/asterAgentKeys.test.js,
 * test/gmxSignerPolicy.test.js and test/hlAgentKeyEnvelope.test.js, against Postgres (TEST_DATABASE_URL).
 *
 *   SG2-1  Aster: closes that fill at market (stop/take-profit with any trigger, closePosition, CONTRACT_PRICE) or rest
 *          (GTC) are signed and sent with no trigger or time-in-force check.
 *   SG2-2  Aster: a LIMIT order with closePosition=true and no reduceOnly counts as a "close", so none of an open's
 *          checks (terms, per-trade, 24 hours, markets, margin) run on it.
 *   SG2-3  Hyperliquid: any cancel is signed, the user's own stop-loss included.
 *   SG2-4  The daily KMS check reads only tables every other service's database user writes: rows added there hide
 *          Decrypts nobody signed with, or skip the day.
 *   SG2-5  Tightening a signing-service setting (a leverage cap, a reviewed HIP-3 dex) blocks closes, stops, cancels
 *          and GMX sweeps for terms already signed.
 *   SG2-6  GMX: a signed open goes back to the trade service, which can hold it and send it after the user's terms
 *          changed or ended.
 *   SG2-7  Hyperliquid HSM keys: the owner's one-account stop (disabling the key version) is undone by the trade
 *          service's own KMS role; the signing service signs again.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { ethers } = require('ethers');

const DB = process.env.TEST_DATABASE_URL;
const { fakeKms, agentKeyFor, RING, WRAP_KEY } = require('./helpers/fakeKms');
const IPS = '203.0.113.7';
const AUTO_FEE = '0x' + 'a5'.repeat(20);
const OWNER = ethers.Wallet.createRandom().address.toLowerCase();
Object.assign(process.env, {
  HL_WEIGHT_PER_MINUTE: '100000', JWT_SECRET: 'test-secret', NEW_WALLET_CHECK_CHAINS: '', PUBLIC_URL: 'https://rektbull.test', DATABASE_URL: DB || '',
  HL_ENABLED: 'true', HL_NETWORK: 'testnet', HL_AUTO_ENABLED: 'true', KMS_HL_AGENT_KEY_RING: RING, KMS_AGENT_WRAP_KEY: WRAP_KEY,
  ASTER_ENABLED: 'true', ASTER_AUTO_ENABLED: 'true', ASTER_AGENT_IP_WHITELIST: IPS,
  GMX_ENABLED: 'true', GMX_AUTO_ENABLED: 'true', GMX_AUTO_UI_FEE_RECEIVER: AUTO_FEE,
  HL_AGENT_KEYS_PER_ACCOUNT_DAY: '5', ADMIN_WALLETS: OWNER,
});
require('../src/providers/llama').protocols = async () => [];
const env = require('../src/config/env');
const H = require('../public/hl-core.js');
const hl = require('../src/providers/hyperliquid');
const agentKeys = require('../src/hyperliquid/agentKeys');
const policy = require('../src/signer/policy');
const hlSigner = require('./helpers/hlSigner');
const asterKeys = require('./helpers/asterKeys');

const skip = !DB && 'set TEST_DATABASE_URL to run';
const DAY = 86400000;
const withEnv = (t, values) => { const saved = Object.fromEntries(Object.keys(values).map(k => [k, env[k]])); Object.assign(env, values); t.after(() => Object.assign(env, saved)); };
test.after(() => DB && require('../src/config/db').getPool().end());

/* ── Hyperliquid (as test/hlSignerPolicy.test.js) ── */

const META = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'hyperliquid', 'metaAndAssetCtxs.json'), 'utf8'));
const BTC = META[0].universe.findIndex(u => u.name === 'BTC');
const MARK = Number(META[1][BTC].markPx);
const HL_LIMITS = { max_trade_usd: 500, max_day_usd: 800, max_leverage: 5, markets: null };
// A HIP-3 dex RektBull lists and reviewed for automatic trading (HL_HIP3_DEXES and HL_AUTO_HIP3_DEXES default to xyz).
const XYZ_META = [{ universe: [{ name: 'xyz:TSLA', szDecimals: 3, maxLeverage: 10 }], collateralToken: 0 }, [{ markPx: '250', oraclePx: '250', midPx: '250', prevDayPx: '250', dayNtlVlm: '90000000', openInterest: '1000' }]];
const XYZ_TSLA = 100000 + 1 * 10000 + 0;

async function hlSetup(t, { hsm = false } = {}) {
  if (hsm) withEnv(t, { hlAgentKeyStorage: 'hsm' }); // the HSM option: built, idle until the owner moves onto it
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  const ledger = await hlSigner.freshLedger(t);
  await ledger.migrate();
  t.after(hlSigner.outsidePrices(() => META));
  const user = ethers.Wallet.createRandom();
  const wallet = user.address.toLowerCase();
  const { rows: [acct] } = await db.query('INSERT INTO accounts (wallet) VALUES ($1) RETURNING id, wallet', [wallet]);
  const s = { db, ledger, user, wallet, openOrders: [], statusOf: () => null };
  hl._reset();
  hl.setTransport(async (p, body) => {
    if (p === '/exchange') throw new Error('the signing service never sends anything');
    if (body.type === 'metaAndAssetCtxs') return body.dex === 'xyz' ? XYZ_META : META;
    const v = {
      frontendOpenOrders: s.openOrders, openOrders: s.openOrders, maxBuilderFee: 100,
      perpDexs: [null, { name: 'xyz', fullName: 'XYZ', deployer: '0x' + '77'.repeat(20) }],
      extraAgents: [{ name: 'rektbull-auto', address: s.agent, validUntil: Date.now() + DAY }],
      userRole: body.user === s.agent ? { role: 'agent', data: { user: wallet } } : { role: 'missing' },
      orderStatus: s.statusOf(body.oid) || { status: 'unknownOid' },
    }[body.type];
    return v !== undefined ? v : hlSigner.answer(body, META, { leverage: { type: 'isolated', value: 2 } });
  });
  s.kms = fakeKms();
  agentKeys.setClientForTests(s.kms);
  t.after(() => agentKeys.setClientForTests(null));
  s.agent = await agentKeyFor(acct);
  s.key = (await db.query('SELECT key_id, key_version, storage FROM hl_agent_keys WHERE address = $1', [s.agent])).rows[0];
  assert.equal(s.key.storage, hsm ? 'hsm' : 'envelope');
  const b = await hlSigner.signedTerms(user, { agent: s.agent, validUntil: Date.now() + 20 * DAY, limits: HL_LIMITS });
  s.termsAt = (await policy.receiveTerms(b)).terms.issued_at;
  s.sign = action => {
    const nonce = Date.now();
    const key = s.key.storage === 'hsm' ? { key_version: s.key.key_version } : { key_id: s.key.key_id };
    return policy.sign({ account: wallet, agent: s.agent, ...key, action, nonce, expires_after: nonce + 30000, purpose: 'audit', terms_issued_at: s.termsAt });
  };
  return s;
}
// Every automatic order carries a client order id (the trade service's do): what a later cancel is checked against.
const hlClose = (o = {}) => H.orderWire({ asset: BTC, isBuy: false, px: String(Math.round(MARK * 0.997)), sz: '0.004', reduceOnly: true, tif: 'Ioc', cloid: H.cloid(), ...o });
// Hyperliquid's orderStatus for a resting order with this id and client id.
const resting = (oid, cloid) => ({ status: 'order', order: { order: { coin: 'BTC', oid, cloid, side: 'A', limitPx: String(MARK * 0.9), sz: '0.004', origSz: '0.004' }, status: 'open' } });

test('SG2-3: Hyperliquid: a cancel of the user\'s own order (not one this service signed) is never signed', { skip }, async t => {
  const s = await hlSetup(t);
  // The user's own stop-loss, placed from the Perps page with their own wallet: no automatic order ever had this id.
  const USERS_STOP = 9001;
  const USERS_CLOID = '0x' + 'ee'.repeat(16);
  s.statusOf = oid => (oid === USERS_STOP ? resting(USERS_STOP, USERS_CLOID) : null);
  s.openOrders = [{ coin: 'BTC', oid: USERS_STOP, cloid: USERS_CLOID, side: 'A', limitPx: String(MARK * 0.9), sz: '0.5', origSz: '0.5', isTrigger: true, triggerPx: String(MARK * 0.92), orderType: 'Stop Market', reduceOnly: true, timestamp: Date.now() - DAY }];
  const signed = [];
  for (const [name, action] of [
    ['cancel by oid', H.cancelAction([{ asset: BTC, oid: USERS_STOP }])],
    ['cancelByCloid', { type: 'cancelByCloid', cancels: [{ asset: BTC, cloid: USERS_CLOID }] }],
  ]) {
    try { if ((await s.sign(action)).payload?.signature) signed.push(name); } catch { /* refused: as it should be */ }
  }
  // Aster's and GMX's signers refuse this ("never the user's own (their stop-losses above all)"); Hyperliquid's signs both.
  assert.deepEqual(signed, [], `signed a cancel of the user's own stop-loss: ${signed.join(', ')}`);
});

test('SG2-5a: Hyperliquid: lowering HL_AUTO_MAX_LEVERAGE never blocks a close for terms already signed', { skip }, async t => {
  const s = await hlSetup(t);
  assert.ok((await s.sign(H.orderAction([hlClose()]))).payload.signature, 'a close is signed');
  // A stop-loss automatic trading placed (signed here), resting on Hyperliquid as order 1.
  const STOP_CLOID = H.cloid();
  const stopPx = String(Math.round(MARK * 0.95));
  assert.ok((await s.sign(H.orderAction([H.orderWire({ asset: BTC, isBuy: false, px: String(Math.round(MARK * 0.9)), sz: '0.004', reduceOnly: true, trigger: { triggerPx: stopPx, isMarket: true, tpsl: 'sl' }, cloid: STOP_CLOID })]))).payload.signature, 'its stop-loss is signed');
  s.statusOf = oid => (oid === 1 ? resting(1, STOP_CLOID) : null);
  // The owner lowers the signing service's cap (10x to 3x) below the 5x these terms were signed with.
  withEnv(t, { hlAutoMaxLeverage: 3 });
  const r = await s.sign(H.orderAction([hlClose()])).catch(err => err);
  assert.ok(r?.payload?.signature, `a close was refused after the cap was lowered: ${r?.code}: ${r?.message}`);
  const c = await s.sign(H.cancelAction([{ asset: BTC, oid: 1 }])).catch(err => err);
  assert.ok(c?.payload?.signature, `a cancel was refused after the cap was lowered: ${c?.code}: ${c?.message}`);
});

test('SG2-5b: Hyperliquid: taking a HIP-3 dex off HL_AUTO_HIP3_DEXES never blocks closing a position on it', { skip }, async t => {
  const s = await hlSetup(t);
  const close = () => s.sign(H.orderAction([H.orderWire({ asset: XYZ_TSLA, isBuy: false, px: '249', sz: '1', reduceOnly: true, tif: 'Ioc', cloid: H.cloid() })]));
  assert.ok((await close()).payload.signature, 'a close on xyz is signed while xyz is reviewed for automatic trading');
  // The owner takes xyz off the reviewed list (say, its review found a problem): exactly when its positions must close.
  withEnv(t, { hlAutoHip3Dexes: [] });
  const r = await close().catch(err => err);
  assert.ok(r?.payload?.signature, `a close on xyz was refused once xyz left the list: ${r?.code}: ${r?.message}`);
});

test('SG2-7: Hyperliquid (HSM keys): a key version the owner disabled to stop one account never signs again', { skip }, async t => {
  const s = await hlSetup(t, { hsm: true });
  const open = () => s.sign(H.orderAction([H.orderWire({ asset: BTC, isBuy: true, px: String(Math.round(MARK * 1.003)), sz: '0.004', tif: 'Ioc', cloid: H.cloid() })]));
  assert.ok((await open()).payload.signature, 'an open under the terms');
  // docs/HYPERLIQUID.md, "If a key may be misused": "To stop one account, ... disable its HSM key version in KMS".
  await s.kms.updateCryptoKeyVersion({ cryptoKeyVersion: { name: s.key.key_version, state: 'DISABLED' } });
  await assert.rejects(open(), err => err.code === 'agent_key_disabled');
  // The trade service's own role on the ring (rektbullHlAgentKeys) holds cryptoKeyVersions.update (docs/DEPLOY.md):
  // taken over, it enables the version again. The signing service keeps no record of the stop, the user's terms are
  // still in force and Hyperliquid still lists the agent, so the open is signed.
  await s.kms.updateCryptoKeyVersion({ cryptoKeyVersion: { name: s.key.key_version, state: 'ENABLED' } });
  const r = await open().catch(err => err);
  assert.ok(!r?.payload?.signature, 'signed again after the trade service re-enabled the key the owner disabled');
});

/* ── Aster (as test/asterAgentKeys.test.js) ── */

const form = s => Object.fromEntries(String(s || '').split('&').filter(Boolean).map(p => [p.slice(0, p.indexOf('=')), decodeURIComponent(p.slice(p.indexOf('=') + 1))]));

async function asterSetup(t) {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  require('../src/admin/settings').reset();
  const ledger = await hlSigner.freshLedger(t);
  const kms = fakeKms();
  const keystore = require('../src/signer/keystore');
  keystore.setClientForTests(kms);
  t.after(() => keystore.setClientForTests(null));
  const s = { db, ledger, kms, sent: [], approved: {}, mark: 65000 };
  const aster = require('../src/providers/aster');
  aster._reset();
  aster.setTransport(async ({ method, path: p, query, body }) => {
    const ok = data => ({ status: 200, data });
    const sym = (symbol, base) => ({ symbol, baseAsset: base, quoteAsset: 'USDT', contractType: 'PERPETUAL', status: 'TRADING', filters: [{ filterType: 'LOT_SIZE', stepSize: '0.001', minQty: '0.001' }, { filterType: 'MARKET_LOT_SIZE', stepSize: '0.001' }, { filterType: 'PRICE_FILTER', tickSize: '0.1' }, { filterType: 'MIN_NOTIONAL', notional: '5' }] });
    if (p === '/fapi/v3/exchangeInfo') return ok({ symbols: [sym('BTCUSDT', 'BTC'), sym('THINUSDT', 'THIN')] });
    if (p === '/fapi/v3/ticker/24hr') return ok([{ symbol: 'BTCUSDT', quoteVolume: '900000000' }, { symbol: 'THINUSDT', quoteVolume: '1000' }]);
    if (p === '/fapi/v3/premiumIndex') return ok([{ symbol: 'BTCUSDT', markPrice: String(s.mark), indexPrice: String(s.mark) }, { symbol: 'THINUSDT', markPrice: '1', indexPrice: '1' }]);
    const q = form(query || body);
    s.sent.push({ method, path: p, p: q });
    const a = asterKeys.agents(s.approved, { method, path: p, p: q });
    if (a) return a;
    if (p === '/fapi/v3/positionRisk') return ok([]);
    if (p === '/fapi/v3/order' && method === 'POST') {
      const resting = /STOP|TAKE_PROFIT/.test(q.type) || q.timeInForce === 'GTC';
      return ok({ orderId: s.sent.length, clientOrderId: q.newClientOrderId, symbol: q.symbol, side: q.side, type: q.type, origQty: q.quantity, price: q.price || '0', stopPrice: q.stopPrice || '0', time: Date.now(), status: resting ? 'NEW' : 'FILLED', executedQty: resting ? '0' : (q.quantity || '0'), avgPrice: resting ? '0' : (q.price || '0') });
    }
    return ok({ code: 200, msg: 'success' });
  });
  const user = ethers.Wallet.createRandom();
  const { rows: [acct] } = await db.query('INSERT INTO accounts (wallet) VALUES ($1) RETURNING id, wallet', [user.address.toLowerCase()]);
  const made = await keystore.make({ key_id: `aster-agent-${crypto.randomBytes(16).toString('hex')}`, account_id: String(acct.id), venue: 'aster' });
  const agent = made.address.toLowerCase();
  const until = Date.now() + 10 * DAY;
  const signer = require('../src/signer/aster');
  const terms = await asterKeys.signedTerms(user, { agent, limits: { max_trade_usd: 200, max_day_usd: 300, max_leverage: 5, markets: null }, validUntil: until });
  await signer.receiveTerms(terms);
  s.approved[acct.wallet] = new Map([[agent, { agentAddress: agent, agentName: 'rektbull-auto', ipWhitelist: IPS, expired: until, canSpotTrade: false, canPerpTrade: true, canWithdraw: false }]]);
  s.req = (action, params) => signer.send({ action, params, account: acct.wallet, agent, key_id: made.key_id, terms_issued_at: terms.terms.issuedAt, purpose: 'audit' });
  s.orderPosts = () => s.sent.filter(x => x.method === 'POST' && x.path === '/fapi/v3/order');
  return s;
}
const cid = () => `a${crypto.randomBytes(5).toString('hex')}`;

test('SG2-1: Aster: no automatic close fills at market, at a trigger the trade service picks, or rests on the book', { skip }, async t => {
  const s = await asterSetup(t);
  // Each is reduce-only (or closes the whole position), so the signing service takes it for a close and checks nothing
  // more than its type: no trigger against the mark, no band, no time in force. CLAUDE.md: "Every automatic order is a
  // limit order, immediate-or-cancel within ASTER_AUTO_PRICE_BAND_BPS of the mark (never a market order)".
  const cases = [
    // A thin market (the user's long in it): a stop 0.01% under the last trade, triggered by the last trade price,
    // closing the whole position at market. One small print under it by an accomplice fires it into their own bids.
    ['STOP_MARKET a hair under the price, CONTRACT_PRICE, closePosition', { symbol: 'THINUSDT', side: 'SELL', type: 'STOP_MARKET', stopPrice: '0.9999', closePosition: 'true', workingType: 'CONTRACT_PRICE', newClientOrderId: cid() }],
    ['TAKE_PROFIT_MARKET a hair over the price, CONTRACT_PRICE, closePosition', { symbol: 'THINUSDT', side: 'SELL', type: 'TAKE_PROFIT_MARKET', stopPrice: '1.0001', closePosition: 'true', workingType: 'CONTRACT_PRICE', newClientOrderId: cid() }],
    // A "stop-loss" on the winning side of a deep market: a take-profit in all but name, at market.
    ['STOP_MARKET reduce-only 0.01% under the mark', { symbol: 'BTCUSDT', side: 'SELL', type: 'STOP_MARKET', stopPrice: '64993.5', quantity: '0.002', reduceOnly: 'true', newClientOrderId: cid() }],
    // A limit close that rests on the book (GTC), not immediate-or-cancel.
    ['LIMIT GTC reduce-only', { symbol: 'BTCUSDT', side: 'SELL', type: 'LIMIT', price: '65000', quantity: '0.002', timeInForce: 'GTC', reduceOnly: 'true', newClientOrderId: cid() }],
  ];
  const signed = [];
  for (const [name, params] of cases) {
    const before = s.orderPosts().length;
    try { await s.req('order', params); } catch { /* refused: as it should be */ }
    if (s.orderPosts().length > before) signed.push(name);
  }
  assert.deepEqual(signed, [], `signed and sent to Aster: ${signed.join('; ')}`);
});

test('SG2-2: Aster: a LIMIT order that is not reduce-only gets every open check, whatever closePosition says', { skip }, async t => {
  const s = await asterSetup(t);
  // 5 BTC (about $325,000) against terms of $200 a trade and $300 a day, GTC, no builder fee, no margin set: none of an
  // open's checks run, because closePosition=true makes it a "close" here. closePosition is Aster's flag for stop and
  // take-profit orders only (Binance's API, which Aster's copies: "used with STOP_MARKET or TAKE_PROFIT_MARKET"); a
  // LIMIT order carrying it is only a close if Aster refuses or honours the flag on it, which nothing here checks.
  const before = s.orderPosts().length;
  const r = await s.req('order', { symbol: 'BTCUSDT', side: 'BUY', type: 'LIMIT', price: '65000', quantity: '5', timeInForce: 'GTC', closePosition: 'true', newClientOrderId: cid() }).catch(err => err);
  const sent = s.orderPosts().slice(before);
  assert.equal(sent.length, 0, `signed and sent to Aster as a close: ${JSON.stringify(sent[0]?.p)} (answer: ${r?.code || r?.answer?.status})`);
});

test('SG2-5c: Aster: lowering ASTER_AUTO_MAX_LEVERAGE never blocks a close or a cancel for terms already signed', { skip }, async t => {
  const s = await asterSetup(t);
  const stop = () => s.req('order', { symbol: 'BTCUSDT', side: 'SELL', type: 'STOP_MARKET', stopPrice: '61750', quantity: '0.002', reduceOnly: 'true', workingType: 'MARK_PRICE', newClientOrderId: cid() });
  await stop();
  withEnv(t, { asterAutoMaxLeverage: 3 }); // under the 5x the user signed
  const r = await stop().catch(err => err);
  assert.ok(r?.answer, `a stop-loss was refused after the cap was lowered: ${r?.code}: ${r?.message}`);
});

/* ── GMX (as test/gmxSignerPolicy.test.js) ── */

const G = require('../public/gmx-auto-core.js');
const C = require('../src/gmx/constants');
const S = require('../src/gmx/subaccount');
const chain = require('../src/gmx/chain');
const gmxMarkets = require('../src/gmx/markets');
const rpc = require('../src/providers/rpc');
const ETH = '0x70d95587d40a2caf56bd97485ab3eec10bee6336';
const PX = 1500n * 10n ** 12n;
const USD = n => BigInt(Math.round(n * 1e6)) * 10n ** 24n;
const USDC = n => BigInt(Math.round(n * 1e6));
const FEE = 300000000000000n;
const GAS = { nonce: 0, max_fee_per_gas: '100000000', max_priority_fee_per_gas: '0', gas_limit: 4000000 };

async function gmxSetup(t) {
  const real = { status: S.status, market: gmxMarkets.market, settings: chain.settings, positions: chain.positions, orders: chain.orders, evmRpc: rpc.evmRpc };
  t.after(() => { S.status = real.status; gmxMarkets.market = real.market; Object.assign(chain, { settings: real.settings, positions: real.positions, orders: real.orders }); rpc.evmRpc = real.evmRpc; });
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  const ledger = require('../src/signer/ledger');
  await ledger.resetForTests();
  await ledger.migrate();
  t.after(() => ledger.end());
  const keystore = require('../src/signer/keystore');
  keystore.setClientForTests(fakeKms());
  t.after(() => keystore.setClientForTests(null));
  const user = ethers.Wallet.createRandom();
  const s = { user, account: user.address.toLowerCase(), positions: [{ market: ETH, is_long: true, collateral_token: C.ADDRESSES.usdc, size_usd: USD(250), increased_at: 1764000000 }], balance: 10n ** 16n, nonce: 0, sent: [] };
  S.status = async () => ({ listed: true, expires_at: Math.floor(Date.now() / 1000) + 20 * 86400, max_count: 100, count: 3, top_up: 0n, disabled: false });
  gmxMarkets.market = async a => (String(a).toLowerCase() === ETH ? { market: ETH, symbol: 'ETH', min_price: PX, max_price: PX + PX / 10000n, price_at: Date.now() - 1000, liquidity_long_usd: 30e6, liquidity_short_usd: 30e6 } : null);
  chain.settings = async () => ({ UI_FEE_FACTOR: 5n * 10n ** 26n, MAX_UI_FEE_FACTOR: 10n ** 27n });
  chain.positions = async () => s.positions;
  chain.orders = async () => [];
  rpc.evmRpc = async (_c, method, params) => {
    if (method === 'eth_getBalance') return '0x' + s.balance.toString(16);
    if (method === 'eth_getTransactionCount') return '0x' + s.nonce.toString(16);
    if (method === 'eth_estimateGas') return '0x7a120'; // Arbitrum's transfer, L1 data included
    if (method === 'eth_sendRawTransaction') { s.sent.push(params[0]); return ethers.keccak256(params[0]); }
    throw new Error(`unexpected ${method}`);
  };
  s.keyId = `gmx-sub-${crypto.randomBytes(16).toString('hex')}`;
  s.sub = (await keystore.make({ venue: 'gmx', key_id: s.keyId, account_id: '41' })).address;
  s.gmx = require('../src/signer/gmx');
  s.sendTerms = async (o = {}) => {
    const terms = { venue: G.VENUE, account: user.address, subaccount: s.sub, validUntil: o.validUntil ?? Date.now() + 20 * DAY, maxTradeUsd: o.maxTradeUsd ?? 500, maxDayUsd: o.maxDayUsd ?? 800, maxLeverage: o.maxLeverage ?? 5, markets: [], thinMarkets: false, issuedAt: o.issuedAt ?? Date.now() };
    const d = G.typedData(terms, 42161);
    const r = await s.gmx.receiveTerms({ terms, chain_id: 42161, signature: await user.signTypedData(d.domain, d.types, d.message) });
    s.termsAt = r.terms.issued_at;
  };
  let intents = 0;
  s.base = (kind, body, gas = {}) => ({ kind, account: s.account, subaccount: s.sub, key_id: s.keyId, terms_issued_at: s.termsAt, gas: { ...GAS, nonce: s.nonce, ...gas }, purpose: 'audit', intent: `audit:${++intents}`, requested_at: new Date().toISOString(), [kind]: body });
  return s;
}

test('SG2-5d: GMX: lowering GMX_AUTO_MAX_LEVERAGE never blocks a close or the sweep of the user\'s own ETH back to them', { skip }, async t => {
  const s = await gmxSetup(t);
  await s.sendTerms({ maxLeverage: 5 });
  const close = () => s.gmx.sign(s.base('close', { market: ETH, is_long: true, size_usd: '250', acceptable_price: String((PX * 9970n) / 10000n), execution_fee: String(FEE), position_increased_at: 1764000000 }));
  const sweep = () => s.gmx.sign(s.base('sweep', { value: String(s.balance - 21000n * 100000000n) }, { gas_limit: 21000 }));
  assert.ok((await close()).tx_hash);
  withEnv(t, { gmxAutoMaxLeverage: 3 }); // under the 5x the user signed
  const refusedNow = [];
  for (const [name, fn] of [['close', close], ['sweep', sweep]]) {
    const r = await fn().catch(err => err);
    if (!r?.tx_hash) refusedNow.push(`${name}: ${r?.code}: ${r?.message}`);
  }
  assert.deepEqual(refusedNow, [], 'stopping (and returning the user\'s gas float) was blocked by a lower setting');
});

test('SG2-6: GMX: a signed open never goes back to the trade service to be held and sent once the terms are no longer in force', { skip }, async t => {
  const s = await gmxSetup(t);
  await s.sendTerms({ maxTradeUsd: 500 });
  const r = await s.gmx.sign(s.base('open', { market: ETH, is_long: true, size_usd: '400', collateral_usdc: String(USDC(100)), acceptable_price: String((PX * 10030n) / 10000n), execution_fee: String(FEE) }));
  // The signing service sent it itself: the trade service gets its hash, never the signed transaction to hold.
  assert.equal(r.raw, undefined, 'the signed transaction went back to the trade service');
  assert.equal(s.sent.length, 1);
  assert.equal(ethers.keccak256(s.sent[0]), r.tx_hash);
  const tx = ethers.Transaction.from(s.sent[0]);
  const order = S.ROUTER.parseTransaction({ data: S.ROUTER.parseTransaction({ data: tx.data }).args[0][1] }).args[1];
  assert.equal(order.numbers.sizeDeltaUsd, USD(400));
  // Not mined (the key's nonce is still 0). The user then tightens the terms to $10 a trade, a minute later.
  await s.sendTerms({ maxTradeUsd: 10, maxDayUsd: 10, issuedAt: Date.now() + 60000 });
  // The open is replaced at its nonce by a transfer of nothing to the account, at a higher fee: it can't land now.
  const rep = ethers.Transaction.from(s.sent.at(-1));
  const replaced = s.sent.length === 2 && rep.nonce === tx.nonce && rep.from.toLowerCase() === s.sub && rep.to.toLowerCase() === s.account
    && rep.value === 0n && rep.data === '0x' && rep.maxFeePerGas > tx.maxFeePerGas && rep.maxPriorityFeePerGas > tx.maxPriorityFeePerGas;
  assert.ok(replaced, 'the $400 open signed under the old terms can still land under the $10 terms');
  // Nor is it sent again from the signing service.
  await assert.rejects(s.gmx.rebroadcast({ subaccount: s.sub, tx_hash: r.tx_hash }), err => err.code === 'stale_open');
});

/* ── The daily KMS check (as test/hlAgentKeyEnvelope.test.js) ── */

async function auditSetup(t) {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  const kms = fakeKms();
  agentKeys.setClientForTests(kms);
  t.after(() => agentKeys.setClientForTests(null));
  const ledger = await hlSigner.freshLedger(t);
  await ledger.migrate();
  await db.query('INSERT INTO accounts (wallet) VALUES ($1)', [OWNER]);
  const { rows: [a] } = await db.query('INSERT INTO accounts (wallet) VALUES ($1) RETURNING id, wallet', [ethers.Wallet.createRandom().address.toLowerCase()]);
  const agent = await agentKeyFor(a);
  const audit = require('../src/hyperliquid/agentKeyAudit');
  const now = new Date(new Date().setUTCHours(12, 0, 0, 0));
  const d1 = audit.dayBefore(now);
  const day = new Date(d1.from.getTime() - DAY); // the day before yesterday
  const iso = d => d.toISOString().slice(0, 10);
  await db.query('UPDATE hl_agent_keys SET created_at = $2 WHERE address = $1', [agent, new Date(day.getTime() + 60000)]);
  const decrypts = [];
  audit.setTransportForTests(async req => {
    if (req.url.includes('metadata.google.internal')) return { access_token: 'token' };
    const f = req.data.filter;
    const from = /timestamp>="([^"]+)"/.exec(f)[1].slice(0, 10);
    if (/methodName="Decrypt"/.test(f)) return { entries: decrypts.filter(d => d === from).map(() => ({ protoPayload: { resourceName: WRAP_KEY } })) };
    return { entries: [] }; // no AsymmetricSign on the ring, no import
  });
  t.after(() => audit.setTransportForTests(null));
  t.after(() => audit.end());
  // That day: the signing service signed once with the account's sealed key (its own record, and the public log, as it
  // does: one Decrypt), and someone else with the wrap key's Decrypt opened sealed keys twice more: three Decrypts in
  // KMS's log.
  const at = new Date(day.getTime() + 3600000);
  await ledger.query(`INSERT INTO signer.hl_signatures (agent, account, digest, kind, action, signed_at) VALUES ($1, $2, '0x01', 'open', '{}', $3)`, [agent, a.wallet, at]);
  await db.query(`INSERT INTO key_signatures (signer, digest, purpose, created_at) VALUES ($1, '0x01', 'hl:open:order', $2)`, [agent, at]);
  decrypts.push(iso(day), iso(day), iso(day));
  // The check itself, as the worker runs it for that day (check() writes nothing): without anyone's help it sees the
  // two extra Decrypts. Each test below shows a write another service can make that takes that alarm away.
  const control = await audit.check(audit.dayBefore(new Date(day.getTime() + DAY + 3600000)));
  assert.ok(control.unmatched.some(u => u.excess === 2), `control: the check flags the day on its own (${JSON.stringify(control.unmatched)})`);
  return { db, ledger, audit, now, day: iso(day), at };
}

test('SG2-4a: the KMS check: rows another service adds to key_signatures never hide Decrypts nobody signed with', { skip }, async t => {
  const s = await auditSetup(t);
  // The trade service, the API or the worker (all one database user, DATABASE_URL) adds two rows. Any signer works:
  // every 'gmx:%' row's signer is counted as a sealed key's (agentKeyAudit.js), so each row is credit for one Decrypt.
  const fake = ethers.Wallet.createRandom().address.toLowerCase();
  for (const d of ['0xf1', '0xf2']) await s.db.query(`INSERT INTO key_signatures (signer, digest, purpose, created_at) VALUES ($1, $2, 'gmx:pad', $3)`, [fake, d, s.at]);
  const out = await s.audit.tick({ now: s.now });
  const r = out.find(x => x.day === s.day);
  assert.ok(r && !r.error, `the day was checked: ${JSON.stringify(r)}`);
  assert.ok(r.unmatched.some(u => u.excess >= 2), `three Decrypts, one signature by the signing service: no alarm (${JSON.stringify(r.unmatched)})`);
});

test('SG2-4b: the KMS check: a row another service writes in kms_audit_runs never stops a day from being checked', { skip }, async t => {
  const s = await auditSetup(t);
  // The database users as in production (deploy/db-grants.sql): the app's (the trade service, the API, the worker's
  // other jobs) and the signing service's can't write the check's results, so neither can mark the day checked.
  const roles = await require('./helpers/dbRoles').withRoles(t, s.db);
  for (const role of ['app', 'signer', 'checks']) {
    await assert.rejects(roles.query(role, `INSERT INTO kms_audit.runs (day, kms_count, logged_count, kms_by_key, unmatched) VALUES ($1, 1, 1, '{}', '[]')`, [s.day]),
      err => err.code === '42501', `${role} wrote the check's results`);
    // Nor add to the signing service's record the check counts (only the signing service writes it).
    if (role !== 'signer') await assert.rejects(roles.query(role, `INSERT INTO signer.hl_signatures (agent, account, digest, kind, action) VALUES ('0x', '0x', '0x', 'open', '{}')`), err => err.code === '42501', `${role} wrote the signing service's record`);
  }
  const out = await s.audit.tick({ now: s.now });
  const r = out.find(x => x.day === s.day);
  assert.ok(r?.unmatched?.some(u => u.excess >= 2), `the day with two Decrypts nobody signed with was never checked (${JSON.stringify(out)})`);
});
