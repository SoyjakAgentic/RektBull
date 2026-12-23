/**
 * Aster perps (docs/ASTER.md): the signing formats (as Aster's own demo builds them), the relay's rules (what it
 * carries and what it refuses whatever is signed), how a signed request is sent on, the market list, and the routes
 * (with a database, when TEST_DATABASE_URL is set).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');

const BUILDER = '0x' + 'b1'.repeat(20);
Object.assign(process.env, { ASTER_ENABLED: 'true', ASTER_BUILDER_ADDRESS: BUILDER, ASTER_BUILDER_FEE_RATE: '0.0001', JWT_SECRET: 'test-secret', NEW_WALLET_CHECK_CHAINS: '' });
if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
for (const k of Object.keys(require.cache)) if (k.includes('/src/')) delete require.cache[k];
const A = require('../public/aster-core.js');
const relay = require('../src/aster/relay');
const aster = require('../src/providers/aster');

const user = ethers.Wallet.createRandom();
const key = ethers.Wallet.createRandom();
const U = user.address.toLowerCase();
const MARKETS = new Set(['BTCUSDT', 'ETHUSDT']);
const ctx = { wallet: U, markets: MARKETS };

async function userSigned(primary, params, { by = user, at } = {}) {
  const r = A.userRequest(primary, params, { user: U, at });
  const sig = await by.signTypedData(r.typed.domain, r.typed.types, r.typed.message);
  return A.userBody(r.params, sig);
}
const agentSigned = (params, o = {}) => A.signAgent(o.by || key, params, { user: o.user || U });

test('signing: the formats Aster\'s demo builds', async () => {
  // An account change: fields in the order sent, first letter upper-cased, typed from the values; chain id 56.
  const r = A.userRequest('ApproveAgent', A.approveAgentParams({ agentAddress: key.address, expired: 1967945395040 }), { user: U, at: 1764000000000000 });
  assert.deepEqual(r.typed.domain, { name: 'AsterSignTransaction', version: '1', chainId: 56, verifyingContract: A.ZERO });
  assert.deepEqual(r.typed.types.ApproveAgent, [
    { name: 'AgentName', type: 'string' }, { name: 'AgentAddress', type: 'string' }, { name: 'IpWhitelist', type: 'string' }, { name: 'Expired', type: 'uint256' },
    { name: 'CanSpotTrade', type: 'bool' }, { name: 'CanPerpTrade', type: 'bool' }, { name: 'CanWithdraw', type: 'bool' },
    { name: 'AsterChain', type: 'string' }, { name: 'User', type: 'string' }, { name: 'Nonce', type: 'uint256' },
  ]);
  assert.deepEqual(Object.keys(r.params), ['agentName', 'agentAddress', 'ipWhitelist', 'expired', 'canSpotTrade', 'canPerpTrade', 'canWithdraw', 'asterChain', 'user', 'nonce']);
  assert.deepEqual([r.params.canWithdraw, r.params.canSpotTrade, r.params.canPerpTrade, r.params.asterChain], [false, false, true, 'Mainnet'], 'perps only, never withdrawals');
  const body = await userSigned('ApproveAgent', A.approveAgentParams({ agentAddress: key.address, expired: Date.now() + 86400000 }));
  assert.match(body, /&signature=0x[0-9a-f]{130}&signatureChainId=56$/, 'signature, then signatureChainId, last');
  assert.equal(A.recoverUser('ApproveAgent', relay.parse(body)), U, 'the server reads back who signed');
  assert.deepEqual(A.userRequest('ApproveBuilder', A.approveBuilderParams({ builder: BUILDER, maxFeeRate: '0.0001' }), { user: U }).typed.types.ApproveBuilder.map(f => `${f.name}:${f.type}`),
    ['Builder:string', 'MaxFeeRate:string', 'BuilderName:string', 'AsterChain:string', 'User:string', 'Nonce:uint256'], 'the rate is signed as text, as in the demo');

  // A trading key's request: key=value&… in order, asterChain, user, signer, nonce, signed as Message on chain id 1666.
  const signed = await A.signAgent(key, { symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: '0.001' }, { user: U, at: 1764000000000001 });
  const msg = `symbol=BTCUSDT&side=BUY&type=MARKET&quantity=0.001&asterChain=Mainnet&user=${U}&signer=${key.address.toLowerCase()}&nonce=1764000000000001`;
  assert.ok(signed.startsWith(`${msg}&signature=0x`));
  const t = A.agentTypedData(msg);
  assert.deepEqual([t.domain.chainId, t.primaryType], [1666, 'Message']);
  assert.equal(ethers.verifyTypedData(t.domain, t.types, t.message, signed.split('&signature=')[1]), key.address);
  assert.equal(A.agentTypedData(msg, 'testnet').domain.chainId, 714);
  assert.throws(() => A.query({ symbol: 'BTC USDT' }), /can't be sent as they are/);

  // Nonces: microseconds, never repeated.
  const n1 = A.nonce(1000); const n2 = A.nonce(1000);
  assert.ok(n2 > n1);
  // Sizes and prices rounded down to Aster's steps, never in exponent form.
  assert.deepEqual([A.toStep(0.0123456, '0.001'), A.toStep(65432.17, '0.10'), A.toStep(5, '1'), A.toStep(0.00000123, '0.00000001')], ['0.012', '65432.1', '5', '0.00000123']);
});

test('the relay: what it carries', async () => {
  const order = await agentSigned({ symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: '0.001', builder: BUILDER, feeRate: '0.0001' });
  assert.deepEqual(relay.check('order', order, ctx), { action: 'order', method: 'POST', path: '/fapi/v3/order', kind: 'agent', opens: true });
  const limit = await agentSigned({ symbol: 'ETHUSDT', side: 'SELL', type: 'LIMIT', quantity: '0.1', price: '4000', timeInForce: 'GTC', builder: BUILDER, feeRate: '0.0001' });
  assert.equal(relay.check('order', limit, ctx).opens, true);
  // Closing never needs the fee, and doesn't count as opening (so a region block or a pause can't stop it).
  const close = await agentSigned({ symbol: 'BTCUSDT', side: 'SELL', type: 'MARKET', quantity: '0.001', reduceOnly: 'true' });
  assert.equal(relay.check('order', close, ctx).opens, false);
  const stop = await agentSigned({ symbol: 'BTCUSDT', side: 'SELL', type: 'STOP_MARKET', stopPrice: '60000', closePosition: 'true' });
  assert.equal(relay.check('order', stop, ctx).opens, false);
  assert.equal(relay.check('cancel', await agentSigned({ symbol: 'BTCUSDT', orderId: '123' }), ctx).opens, false);
  assert.equal(relay.check('leverage', await agentSigned({ symbol: 'BTCUSDT', leverage: '5' }), ctx).opens, true, 'leverage adds risk');
  for (const read of ['balance', 'positions', 'openOrders', 'agents', 'builders']) assert.equal(relay.check(read, await agentSigned({}), ctx).kind, 'read');
  // The account's own trades (a copy's close counts the user's own closes first): one market, at most 7 days, 1000 trades.
  const t0 = Date.now() - 86400000;
  assert.deepEqual(relay.check('userTrades', await agentSigned({ symbol: 'BTCUSDT', startTime: String(t0), endTime: String(t0 + 7 * 86400000), limit: '1000' }), ctx), { action: 'userTrades', method: 'GET', path: '/fapi/v3/userTrades', kind: 'read', opens: false });
  for (const bad of [{ startTime: String(t0), endTime: String(t0 + 7 * 86400000 + 1), limit: '1000' }, { startTime: String(t0), endTime: String(t0), limit: '10' }, { startTime: String(t0), endTime: String(t0 + 1000), limit: '1001' }, { endTime: String(t0), limit: '10' }]) {
    await assert.rejects(async () => relay.check('userTrades', await agentSigned({ symbol: 'BTCUSDT', ...bad }), ctx), /A trades read names the market, a start and an end at most 7 days apart/);
  }
  // The user's own wallet: a perps-only key, the fee at RektBull's rate, and revoking either.
  const approve = await userSigned('ApproveAgent', A.approveAgentParams({ agentAddress: key.address, expired: Date.now() + 30 * 86400000 }));
  assert.deepEqual(relay.check('approveAgent', approve, ctx), { action: 'approveAgent', method: 'POST', path: '/fapi/v3/approveAgent', kind: 'user', opens: true });
  assert.equal(relay.check('approveBuilder', await userSigned('ApproveBuilder', A.approveBuilderParams({ builder: BUILDER, maxFeeRate: '0.0001' })), ctx).kind, 'user');
  assert.equal(relay.check('delAgent', await userSigned('DelAgent', A.delAgentParams({ agentAddress: key.address })), ctx).opens, false, 'revoking is never blocked');
  assert.equal(relay.check('delBuilder', await userSigned('DelBuilder', A.delBuilderParams({ builder: BUILDER })), ctx).opens, false);
});

test('the relay: what it refuses, whatever is signed', async () => {
  const refuses = async (action, signed, re, c = ctx) => assert.throws(() => relay.check(action, signed, c), re);
  // Withdrawals, transfers and anything not named.
  for (const a of ['withdraw', 'transfer', 'subAccountTransfer', 'asset/wallet/transfer', 'updateAgent', '']) await refuses(a, await agentSigned({}), /Withdrawals and transfers are made on Aster itself/);
  // A key that could do more than trade perps, or for too long, or with an IP list.
  const agent = over => userSigned('ApproveAgent', { ...A.approveAgentParams({ agentAddress: key.address, expired: Date.now() + 86400000 }), ...over });
  await refuses('approveAgent', await agent({ canWithdraw: true }), /never spot, never withdrawals/);
  await refuses('approveAgent', await agent({ canSpotTrade: true }), /never spot, never withdrawals/);
  await refuses('approveAgent', await agent({ expired: Date.now() + 200 * 86400000 }), /at most 180 days/);
  await refuses('approveAgent', await agent({ ipWhitelist: '1.2.3.4' }), /No IP list/);
  // Signed by someone else, or for another wallet.
  const other = ethers.Wallet.createRandom();
  await refuses('approveAgent', await userSigned('ApproveAgent', A.approveAgentParams({ agentAddress: key.address, expired: Date.now() + 86400000 }), { by: other }), /isn't from the wallet the request names/);
  await refuses('order', await agentSigned({ symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: '1', builder: BUILDER, feeRate: '0.0001' }, { user: other.address.toLowerCase() }), /different wallet/);
  // Another builder, another rate, or none on an opening order.
  await refuses('approveBuilder', await userSigned('ApproveBuilder', A.approveBuilderParams({ builder: other.address, maxFeeRate: '0.0001' })), /only for RektBull's builder/);
  await refuses('approveBuilder', await userSigned('ApproveBuilder', A.approveBuilderParams({ builder: BUILDER, maxFeeRate: '0.0005' })), /only for RektBull's builder/);
  await refuses('order', await agentSigned({ symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: '1' }), /carry its builder fee/);
  await refuses('order', await agentSigned({ symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: '1', builder: other.address.toLowerCase(), feeRate: '0.0001' }), /only RektBull's builder/);
  await refuses('order', await agentSigned({ symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: '1', builder: BUILDER, feeRate: '0.001' }), /only RektBull's builder/);
  // Stops that could open; unlisted markets; fields RektBull doesn't relay; tampering after signing.
  await refuses('order', await agentSigned({ symbol: 'BTCUSDT', side: 'BUY', type: 'STOP_MARKET', quantity: '1', stopPrice: '70000', builder: BUILDER, feeRate: '0.0001' }), /never open one/);
  await refuses('order', await agentSigned({ symbol: 'DOGEUSDT', side: 'BUY', type: 'MARKET', quantity: '1', builder: BUILDER, feeRate: '0.0001' }), /isn't an Aster perp RektBull lists/);
  await refuses('order', await agentSigned({ symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: '1', positionSide: 'LONG', builder: BUILDER, feeRate: '0.0001' }), /positionSide: RektBull doesn't relay that/);
  const good = await agentSigned({ symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: '1', builder: BUILDER, feeRate: '0.0001' });
  await refuses('order', `${good}&recvWindow=5000`, /ends with asterChain, user, signer, nonce, signature/);
  await refuses('order', good.replace('symbol=BTCUSDT', 'symbol=BTCUSDT&symbol=ETHUSDT'), /appears twice/);
  await refuses('order', good.replace('quantity=1', 'quantity=1%20'), /characters RektBull doesn't relay/);
  // A name every object has: once ignored by the shape check, so it reached Aster unchecked.
  await refuses('order', good.replace('symbol=BTCUSDT', 'symbol=BTCUSDT&__proto__=1'), /__proto__: RektBull doesn't relay that/);
});

test('sending on: a user request in the body, a trading key\'s in the query string, signature last', async () => {
  const sent = [];
  aster.setTransport(async req => { sent.push(req); return { status: 200, data: { code: 200, msg: 'success' } }; });
  const approve = await userSigned('DelAgent', A.delAgentParams({ agentAddress: key.address }));
  await relay.relay('delAgent', approve, ctx);
  assert.deepEqual(sent[0], { method: 'DELETE', path: '/fapi/v3/agent', body: approve });
  const order = await agentSigned({ symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: '1', builder: BUILDER, feeRate: '0.0001' });
  await relay.relay('order', order, ctx);
  assert.deepEqual([sent[1].method, sent[1].path, sent[1].query], ['POST', '/fapi/v3/order', order]);
  assert.equal(sent[1].body, order.split('&signature=')[0], 'the same parameters as the form body, without the signature (as Aster\'s demo sends it)');
  await relay.relay('positions', await agentSigned({}), ctx);
  assert.equal(sent[2].body, undefined, 'a read has no body');
  // What opens is held to the region and the switch; closing isn't.
  let asked = 0;
  const blocked = { ...ctx, refuseIfBlocked: async () => { asked++; throw Object.assign(new Error('blocked here'), { status: 451 }); } };
  await assert.rejects(relay.relay('order', await agentSigned({ symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: '1', builder: BUILDER, feeRate: '0.0001' }), blocked), /blocked here/);
  await relay.relay('order', await agentSigned({ symbol: 'BTCUSDT', side: 'SELL', type: 'MARKET', quantity: '1', reduceOnly: 'true' }), blocked);
  assert.equal(asked, 1, 'a close isn\'t held to the region');
  // Aster's own errors, in plain words.
  aster.setTransport(async () => ({ status: 400, data: { code: -5050, msg: 'This function can only be used after deposit' } }));
  await assert.rejects(relay.relay('balance', await agentSigned({}), ctx), /needs a deposit in this account first/);
  aster.setTransport(async () => ({ status: 400, data: { code: -2019, msg: 'Margin is insufficient.' } }));
  await assert.rejects(relay.relay('balance', await agentSigned({}), ctx), /Aster: Margin is insufficient\./);
  aster.setTransport(async () => ({ status: 429, data: {} }));
  await assert.rejects(relay.relay('balance', await agentSigned({}), ctx), /rate-limiting RektBull/);
});

test('markets: perpetuals trading now, with their steps, mark price and funding', async () => {
  aster._reset();
  aster.setTransport(async ({ path }) => ({ status: 200, data: {
    '/fapi/v3/exchangeInfo': { symbols: [
      { symbol: 'BTCUSDT', baseAsset: 'BTC', quoteAsset: 'USDT', marginAsset: 'USDT', contractType: 'PERPETUAL', status: 'TRADING', orderTypes: ['LIMIT', 'MARKET'],
        filters: [{ filterType: 'LOT_SIZE', stepSize: '0.001', minQty: '0.001' }, { filterType: 'MARKET_LOT_SIZE', stepSize: '0.001', maxQty: '120' }, { filterType: 'PRICE_FILTER', tickSize: '0.10' }, { filterType: 'MIN_NOTIONAL', notional: '5' }] },
      { symbol: 'OLDUSDT', baseAsset: 'OLD', contractType: 'PERPETUAL', status: 'SETTLING', filters: [] },
      { symbol: 'BTCUSDT_261225', baseAsset: 'BTC', contractType: 'CURRENT_QUARTER', status: 'TRADING', filters: [] },
    ] },
    '/fapi/v3/ticker/24hr': [{ symbol: 'BTCUSDT', lastPrice: '65000', priceChangePercent: '1.5', quoteVolume: '900000000' }],
    '/fapi/v3/premiumIndex': [{ symbol: 'BTCUSDT', markPrice: '65010', indexPrice: '65005', lastFundingRate: '0.0001', nextFundingTime: 1764000000000 }],
  }[path] }));
  const { list, symbols } = require('../src/aster/markets');
  const out = await list();
  assert.equal(out.markets.length, 1, 'only perpetuals trading now');
  assert.deepEqual(out.markets[0], { symbol: 'BTCUSDT', base: 'BTC', quote: 'USDT', margin_asset: 'USDT', step: '0.001', market_step: '0.001', min_qty: 0.001, max_market_qty: 120, tick: '0.10', min_notional: 5, mark: 65010, index: 65005, funding: 0.0001, next_funding: 1764000000000, last: 65000, change_pct: 1.5, volume_usd: 900000000, order_types: ['LIMIT', 'MARKET'] });
  assert.equal(out.source, 'Aster\'s futures API (v3)');
  assert.deepEqual([...await symbols()], ['BTCUSDT']);
});

test('the routes: config, markets, and the relay for the signed-in wallet', { skip: !process.env.TEST_DATABASE_URL && 'set TEST_DATABASE_URL to run' }, async t => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  t.after(() => db.getPool().end());
  aster._reset();
  const sent = [];
  aster.setTransport(async req => {
    if (req.path === '/fapi/v3/exchangeInfo') return { status: 200, data: { symbols: [{ symbol: 'BTCUSDT', baseAsset: 'BTC', contractType: 'PERPETUAL', status: 'TRADING', filters: [] }] } };
    if (req.method === 'GET' && !req.query) return { status: 200, data: [] };
    sent.push(req);
    return { status: 200, data: { orderId: 1, status: 'NEW' } };
  });
  const server = require('../src/app').createApp().listen(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const { rows: [acct] } = await db.query('INSERT INTO accounts (wallet) VALUES ($1) RETURNING id, wallet', [U]);
  const token = require('../src/auth/siwe').issueToken(acct);
  const post = (body, tk = token) => fetch(base + '/v1/aster/relay', { method: 'POST', headers: { 'content-type': 'application/json', ...(tk ? { authorization: `Bearer ${tk}` } : {}) }, body: JSON.stringify(body) });

  const cfg = await (await fetch(base + '/v1/aster/config')).json();
  assert.deepEqual([cfg.enabled, cfg.builder.address, cfg.builder.fee_rate, cfg.builder.fee_pct, cfg.agent.max_days, cfg.user_chain_id], [true, BUILDER, '0.0001', 0.01, 180, 56]);
  assert.equal(cfg.region.blocked, true, 'a request with no country is blocked by Aster\'s own list');
  assert.equal((await (await fetch(base + '/v1/aster/markets')).json()).markets.length, 1);

  // No country (tests run from none), so Aster's own list blocks opening: an open is refused, a close goes through.
  const open = await post({ action: 'order', signed: await agentSigned({ symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: '1', builder: BUILDER, feeRate: '0.0001' }) });
  assert.equal(open.status, 451);
  const close = await post({ action: 'order', signed: await agentSigned({ symbol: 'BTCUSDT', side: 'SELL', type: 'MARKET', quantity: '1', reduceOnly: 'true' }) });
  assert.equal(close.status, 200);
  assert.equal(sent.length, 1);
  // With the list cleared, opening works; paused, it doesn't (and closing still does).
  await require('../src/compliance/regions').set('aster', [], { wallet: '0xtest', reason: 'tests run from no country' });
  assert.equal((await post({ action: 'order', signed: await agentSigned({ symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: '1', builder: BUILDER, feeRate: '0.0001' }) })).status, 200);
  await require('../src/admin/services').set('aster', 'paused', { wallet: '0xtest', reason: 'test' });
  const paused = await post({ action: 'order', signed: await agentSigned({ symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: '1', builder: BUILDER, feeRate: '0.0001' }) });
  assert.equal(paused.status, 503);
  assert.match((await paused.json()).message, /Aster perps is paused/);
  assert.equal((await post({ action: 'cancel', signed: await agentSigned({ symbol: 'BTCUSDT', orderId: '1' }) })).status, 200);
  // Another wallet's request, or nobody signed in.
  const other = ethers.Wallet.createRandom();
  assert.equal((await post({ action: 'balance', signed: await agentSigned({}, { user: other.address.toLowerCase() }) })).status, 403);
  assert.equal((await post({ action: 'balance', signed: await agentSigned({}) }, null)).status, 401);
});
