/**
 * The Perps page's API: the relay's rules (hyperliquid/relay.js) on requests
 * signed with keys made at run time, and the routes through the app.
 * Hyperliquid is a stand-in that records what it's sent; the market data is a
 * real answer recorded from its info API (test/fixtures/hyperliquid). The
 * signed-in routes run against Postgres when TEST_DATABASE_URL is set.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { ethers } = require('ethers');

const DB = process.env.TEST_DATABASE_URL;
const BUILDER = '0x' + 'b1'.repeat(20);
Object.assign(process.env, { JWT_SECRET: 'test-secret', NEW_WALLET_CHECK_CHAINS: '', PUBLIC_URL: 'https://rektbull.test', HL_ENABLED: 'true', HL_NETWORK: 'testnet', DATABASE_URL: DB || '' });
require('../src/providers/llama').protocols = async () => [];
const H = require('../public/hl-core.js');
const hl = require('../src/providers/hyperliquid');
const relay = require('../src/hyperliquid/relay');
const env = require('../src/config/env');

const fixture = name => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'hyperliquid', `${name}.json`), 'utf8'));
const user = ethers.Wallet.createRandom();
const agent = ethers.Wallet.createRandom();
const wallet = user.address.toLowerCase();

/** A request the page would send: an L1 action signed by the browser's agent key. */
async function l1(action, over = {}) {
  const nonce = over.nonce ?? Date.now();
  const expiresAfter = nonce + 30000;
  return { action, nonce, signature: await H.signL1(agent, action, { nonce, mainnet: false, expiresAfter }), expiresAfter, ...over };
}
/** An approval signed by a wallet. */
async function approval(action, signer = user) {
  const t = H.userTypedData(action);
  return { action, nonce: action.nonce, signature: H.wireSignature(await signer.signTypedData(t.domain, t.types, t.message)) };
}
const order = (o = {}) => H.orderWire({ asset: 0, isBuy: true, px: '65000', sz: '0.001', tif: 'Ioc', ...o });
const refused = (fn, code, why) => assert.throws(fn, err => err instanceof relay.RelayRefused && (!code || err.code === code) && (!why || why.test(err.message)), String(why || code));

test('the relay: what it carries and what it refuses', async () => {
  const ctx = { wallet };
  const open = relay.check(await l1(H.orderAction([order()])), ctx);
  assert.deepEqual([open.type, open.opens, open.approves], ['order', true, false]);
  assert.deepEqual(Object.keys(open.payload), ['action', 'nonce', 'signature', 'expiresAfter'], 'only what Hyperliquid needs is passed on');
  assert.equal(relay.check(await l1(H.orderAction([order({ reduceOnly: true })])), ctx).opens, false, 'a reduce-only order can only close');
  const tpsl = H.orderAction([order({ isBuy: false, reduceOnly: true, tif: undefined, trigger: { triggerPx: '70000', isMarket: true, tpsl: 'tp' } })]);
  assert.equal(relay.check(await l1(tpsl), ctx).opens, false);
  refused(() => relay.check({ action: H.orderAction([order({ tif: undefined, trigger: { triggerPx: '70000', isMarket: true, tpsl: 'tp' } })]), nonce: Date.now(), signature: { r: '0x1', s: '0x2', v: 27 } }, ctx), 'not_reduce_only', /must be reduce-only/);
  for (const a of [H.cancelAction([{ asset: 0, oid: 77738308 }]), { type: 'cancelByCloid', cancels: [{ asset: 0, cloid: H.cloid() }] }, H.updateLeverageAction({ asset: 0, isCross: true, leverage: 5 }), { type: 'updateIsolatedMargin', asset: 0, isBuy: true, ntli: 1000000 }]) {
    const c = relay.check(await l1(a), ctx);
    assert.deepEqual([c.type, c.opens, c.approves], [a.type, false, false]);
  }

  // Whatever is signed, nothing that moves money to anyone else is carried. (sendAsset, the user's own USDC between their
  // own margin accounts, has its own test below.)
  for (const type of ['withdraw3', 'usdSend', 'spotSend', 'usdClassTransfer', 'vaultTransfer', 'subAccountTransfer', 'createSubAccount', 'twapOrder', 'setReferrer']) {
    refused(() => relay.check({ action: { type, destination: wallet, amount: '100', time: Date.now() }, nonce: Date.now(), signature: { r: '0x1', s: '0x2', v: 27 } }, ctx), 'action_not_relayed', /never relays/);
  }
  const base = await l1(H.orderAction([order()]));
  refused(() => relay.check({ ...base, vaultAddress: '0x' + '11'.repeat(20) }, ctx), null, /vaults or subaccounts/);
  refused(() => relay.check({ ...base, nonce: Date.now() - 3 * 86400000 }, ctx), null, /too far from the current time/);
  refused(() => relay.check({ ...base, signature: { r: '0x1', s: '0x2', v: 1 } }, ctx), null, /signature/);
  refused(() => relay.check({ ...base, action: { ...base.action, extra: 1 } }, ctx), null, /doesn't relay: extra/);
  refused(() => relay.check({ ...base, action: H.orderAction([{ ...order(), a: 10000 }]) }, ctx), null, /perp market/);
  refused(() => relay.check({ ...base, action: H.orderAction([{ ...order(), p: '-5' }]) }, ctx), null, /positive numbers/);
  refused(() => relay.check({ ...base, action: H.orderAction(Array.from({ length: 21 }, () => order())) }, ctx), null, /1 to 20/);
  refused(() => relay.check({ ...base, action: H.updateLeverageAction({ asset: 0, isCross: true, leverage: 0 }) }, ctx), null, /leverage/);

  // Approvals: only when the signed-in wallet signed them, and only for this network.
  const approve = H.approveAgentAction({ mainnet: false, signatureChainId: 42161, agentAddress: agent.address, name: 'rektbull-web', validUntilMs: Date.now() + 30 * 86400000, nonce: Date.now() });
  const ok = relay.check(await approval(approve), ctx);
  assert.deepEqual([ok.type, ok.opens, ok.approves], ['approveAgent', false, true]);
  refused(() => relay.check({ ...ok.payload }, { wallet: '0x' + '22'.repeat(20) }), 'wrong_signer', /isn't signed by the wallet you're signed in with/);
  const forged = await approval(approve, ethers.Wallet.createRandom());
  refused(() => relay.check(forged, ctx), 'wrong_signer');
  const mainnetOne = H.approveAgentAction({ mainnet: true, signatureChainId: 42161, agentAddress: agent.address, name: 'rektbull-web', nonce: Date.now() });
  refused(() => relay.check({ action: mainnetOne, nonce: mainnetOne.nonce, signature: { r: '0x1', s: '0x2', v: 27 } }, ctx), null, /signed for Mainnet/);
  const tooLong = H.approveAgentAction({ mainnet: false, signatureChainId: 1, agentAddress: agent.address, name: 'rektbull-web', validUntilMs: Date.now() + 181 * 86400000, nonce: Date.now() });
  refused(() => relay.check({ action: tooLong, nonce: tooLong.nonce, signature: { r: '0x1', s: '0x2', v: 27 } }, ctx), null, /at most 180 days/);

  assert.deepEqual(relay.summarize({ status: 'ok', response: { type: 'order', data: { statuses: [{ filled: { totalSz: '0.02', avgPx: '1891.4', oid: 77747314 } }, { resting: { oid: 77738308 } }, { error: 'Order must have minimum value of $10.' }] } } }),
    [{ filled: true, size: 0.02, avg_px: 1891.4, oid: 77747314 }, { resting: true, oid: 77738308 }, { error: 'Order must have minimum value of $10.' }]);
});

test('the fee: only RektBull\'s builder address, at RektBull\'s rate, and nothing when no address is set', async () => {
  const ctx = { wallet };
  const withFee = f => H.orderAction([order()], { builder: { b: BUILDER, f } });
  const feeApproval = async (builder, tenthsBps) => approval(H.approveBuilderFeeAction({ mainnet: false, signatureChainId: 8453, builder, tenthsBps, nonce: Date.now() }));

  // No builder address set: orders go with no builder field, and none is accepted.
  assert.equal(relay.builder(), null);
  assert.equal(relay.check(await l1(H.orderAction([order()])), ctx).payload.action.builder, undefined);
  refused(() => relay.check({ action: withFee(10), nonce: Date.now(), signature: { r: '0x1', s: '0x2', v: 27 } }, ctx), 'wrong_builder');
  const none = await feeApproval(BUILDER, 10);
  refused(() => relay.check(none, ctx), 'no_builder', /no fee to approve/);
  assert.equal(require('../src/routes/hyperliquid').config().builder.address, null);
  assert.match(require('../src/routes/hyperliquid').config().builder.note, /no builder field and RektBull takes no fee/);

  env.hlBuilderAddress = BUILDER; env.hlBuilderFeeTenthsBps = 10;
  try {
    assert.deepEqual(relay.builder(), { b: BUILDER, f: 10 });
    const cfg = require('../src/routes/hyperliquid').config().builder;
    assert.deepEqual([cfg.address, cfg.fee_tenths_bps, cfg.fee_pct, cfg.max_fee_rate, cfg.builder_min_account_usd], [BUILDER, 10, 0.01, '0.01%', 100]);
    assert.match(cfg.note, /0\.01% of each fill, taken by Hyperliquid when an order fills and never otherwise/);

    assert.deepEqual(relay.check(await l1(withFee(10)), ctx).payload.action.builder, { b: BUILDER, f: 10 });
    refused(() => relay.check({ action: H.orderAction([order()]), nonce: Date.now(), signature: { r: '0x1', s: '0x2', v: 27 } }, ctx), 'builder_fee_missing', /carry its 0\.01% fee/);
    refused(() => relay.check({ action: withFee(100), nonce: Date.now(), signature: { r: '0x1', s: '0x2', v: 27 } }, ctx), 'wrong_fee', /0\.1%.*isn't RektBull's \(0\.01%\)/);
    refused(() => relay.check({ action: H.orderAction([order()], { builder: { b: '0x' + 'ee'.repeat(20), f: 10 } }), nonce: Date.now(), signature: { r: '0x1', s: '0x2', v: 27 } }, ctx), 'wrong_builder', /isn't RektBull's/);
    // A position can always be closed, fee approved or not.
    assert.equal(relay.check(await l1(H.orderAction([order({ isBuy: false, reduceOnly: true })])), ctx).opens, false);
    assert.equal(relay.check(await l1(H.cancelAction([{ asset: 0, oid: 1 }])), ctx).type, 'cancel');

    assert.equal(relay.check(await feeApproval(BUILDER, 10), ctx).type, 'approveBuilderFee');
    assert.equal(relay.check(await feeApproval(BUILDER, 0), ctx).approves, true, 'lowering it to 0% takes the approval away');
    const more = await feeApproval(BUILDER, 110);
    refused(() => relay.check(more, ctx), 'fee_too_high', /won't relay an approval for more \(0\.11%\)/);
    assert.equal(relay.check(await feeApproval(BUILDER, 100), ctx).type, 'approveBuilderFee', 'up to 0.10%, the fee on a close at a profit of a trade RektBull decided');
    const elsewhere = await feeApproval('0x' + 'ee'.repeat(20), 10);
    refused(() => relay.check(elsewhere, ctx), 'wrong_builder', /its own builder address/);

    // The proposal fee (0.05% by default): approvable, and carried only by a live proposal's reduce-only orders in its market.
    assert.equal(env.hlProposalFeeTenthsBps, 50);
    assert.deepEqual([cfg.proposal_fee_tenths_bps, cfg.proposal_fee_rate], [50, '0.05%']);
    assert.equal(relay.check(await feeApproval(BUILDER, 50), ctx).type, 'approveBuilderFee', 'up to the proposal fee may be approved');
    refused(() => relay.check(more, ctx), 'fee_too_high', /0\.01% \(up to 0\.1% on its proposals' orders and the trades it decides\): it won't relay an approval for more \(0\.11%\)/);
    const proposal = { id: 'p1', asset: 0, fee_tenths_bps: 50 };
    const closeAt50 = H.orderAction([order({ isBuy: false, reduceOnly: true })], { builder: { b: BUILDER, f: 50 } });
    refused(() => relay.check({ action: closeAt50, nonce: Date.now(), signature: { r: '0x1', s: '0x2', v: 27 } }, ctx), 'wrong_fee', /isn't RektBull's \(0\.01%\)\.$/, 'without a proposal, 0.05% is refused');
    assert.deepEqual(relay.check(await l1(closeAt50), { ...ctx, proposal }).payload.action.builder, { b: BUILDER, f: 50 }, 'a proposal\'s reduce-only order carries its fee');
    // The automatic-order fee (0.05% by default): only on the trade service's own orders ({ auto: true }), never from the page.
    assert.equal(env.hlAutoFeeTenthsBps, 50);
    const openAt50 = H.orderAction([order({ isBuy: true, reduceOnly: false })], { builder: { b: BUILDER, f: 50 } });
    refused(() => relay.check({ action: openAt50, nonce: Date.now(), signature: { r: '0x1', s: '0x2', v: 27 } }, ctx), 'wrong_fee', /isn't RektBull's \(0\.01%\)\.$/, 'from the page, an opening order at 0.05% is refused');
    assert.deepEqual(relay.check(await l1(openAt50), { ...ctx, auto: true }).payload.action.builder, { b: BUILDER, f: 50 }, 'the trade service\'s automatic order carries it');
    const openAt70 = H.orderAction([order({ isBuy: true, reduceOnly: false })], { builder: { b: BUILDER, f: 70 } });
    refused(() => relay.check({ action: openAt70, nonce: Date.now(), signature: { r: '0x1', s: '0x2', v: 27 } }, { ...ctx, auto: true }), 'wrong_fee', /isn't RektBull's/, 'even automatic orders carry exactly one of RektBull\'s rates');
    // The 0.10% on a close at a profit: only on reduce-only orders, and only from the trade service.
    const openAt100 = H.orderAction([order({ isBuy: true, reduceOnly: false })], { builder: { b: BUILDER, f: 100 } });
    refused(() => relay.check({ action: openAt100, nonce: Date.now(), signature: { r: '0x1', s: '0x2', v: 27 } }, { ...ctx, auto: true }), 'wrong_fee', /isn't RektBull's/, 'never on an order that can open');
    const closeAt100 = H.orderAction([order({ isBuy: false, reduceOnly: true })], { builder: { b: BUILDER, f: 100 } });
    refused(() => relay.check({ action: closeAt100, nonce: Date.now(), signature: { r: '0x1', s: '0x2', v: 27 } }, ctx), 'wrong_fee', /isn't RektBull's/, 'never from the page');
    assert.deepEqual(relay.check(await l1(closeAt100), { ...ctx, auto: true }).payload.action.builder, { b: BUILDER, f: 100 }, 'a close from the trade service');
    const opensAt50 = H.orderAction([order()], { builder: { b: BUILDER, f: 50 } });
    refused(() => relay.check({ action: opensAt50, nonce: Date.now(), signature: { r: '0x1', s: '0x2', v: 27 } }, { ...ctx, proposal }), 'wrong_fee', /only for its own reduce-only orders, in its market/, 'never on an order that opens');
    const otherMarket = H.orderAction([order({ asset: 3, isBuy: false, reduceOnly: true })], { builder: { b: BUILDER, f: 50 } });
    refused(() => relay.check({ action: otherMarket, nonce: Date.now(), signature: { r: '0x1', s: '0x2', v: 27 } }, { ...ctx, proposal }), 'wrong_fee', /in its market/, 'nor in another market');
    assert.equal(relay.check(await l1(withFee(10)), { ...ctx, proposal }).payload.action.builder.f, 10, 'the user\'s own fee is still fine alongside a proposal');
  } finally { env.hlBuilderAddress = ''; }
});

test('sending: Hyperliquid\'s answer comes back, and its refusal says why', async () => {
  const sent = [];
  let answer = { status: 'ok', response: { type: 'order', data: { statuses: [{ filled: { totalSz: '0.001', avgPx: '64990', oid: 9 } }] } } };
  hl._reset();
  hl.setTransport(async (p, body) => { sent.push([p, body]); return answer; });
  const req = await l1(H.orderAction([order()]));
  const out = await relay.send(req, { wallet });
  assert.deepEqual(out.results, [{ filled: true, size: 0.001, avg_px: 64990, oid: 9 }]);
  assert.equal(out.source, 'Hyperliquid\'s exchange API');
  assert.equal(sent[0][0], '/exchange');
  assert.deepEqual(sent[0][1], { action: req.action, nonce: req.nonce, signature: req.signature, expiresAfter: req.expiresAfter });
  assert.equal(H.recoverL1(sent[0][1].action, sent[0][1].signature, { nonce: req.nonce, mainnet: false, expiresAfter: req.expiresAfter }), agent.address.toLowerCase(), 'what reaches Hyperliquid is what the browser\'s key signed');
  answer = { status: 'err', response: 'User or API Wallet 0xabc does not exist.' };
  await assert.rejects(relay.send(await l1(H.orderAction([order()])), { wallet }), err => err.code === 'hyperliquid_refused' && /Hyperliquid refused it: User or API Wallet/.test(err.message));
  env.hlEnabled = false;
  const before = sent.length;
  await assert.rejects(relay.send(req, { wallet }), err => err.status === 503 && /switched off/.test(err.message));
  assert.equal(sent.length, before, 'nothing is sent while perps are off');
  env.hlEnabled = true;
});

test('the page and the open routes', async t => {
  hl._reset();
  hl.setTransport(async (_p, body) => { if (body.type === 'metaAndAssetCtxs') return fixture('metaAndAssetCtxs'); throw new Error('ECONNRESET'); });
  const server = require('../src/app').createApp().listen(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async p => { const r = await fetch(base + p); return { status: r.status, body: await r.json().catch(() => null) }; };

  const html = await (await fetch(`${base}/perps`)).text();
  for (const s of ['<title>Hyperliquid Perps From Your Own Account | RektBull</title>', '/hl-core.js', '/perps.js', 'never picks a market or a side', 'It can\'t withdraw or transfer', 'never sent to RektBull']) assert.ok(html.includes(s), s);
  assert.match(html, /<a href="\/trade" aria-current="page">/, 'Perps sits under Trade in the menu');
  // Scripts are served under the build's name (src/pages/site.js), the one the page names.
  assert.match(await (await fetch(base + html.match(/src="(\/b\/[a-z0-9]+\/hl-core\.js)"/)[1])).text(), /HLCore/);
  assert.match(await (await fetch(`${base}/trade`)).text(), /href="\/perps"/);

  const cfg = await get('/v1/hyperliquid/config');
  assert.equal(cfg.status, 200);
  assert.deepEqual([cfg.body.enabled, cfg.body.network, cfg.body.agent.name, cfg.body.agent.days, cfg.body.order.min_usd], [true, 'testnet', 'rektbull-web', 30, 10]);
  assert.equal(cfg.body.deposit_url, 'https://app.hyperliquid-testnet.xyz/trade');

  const m = await get('/v1/hyperliquid/markets');
  assert.equal(m.status, 200);
  assert.equal(m.body.source, 'Hyperliquid\'s info API');
  assert.deepEqual(m.body.markets.map(x => x.coin), ['BTC', 'ETH', 'ATOM', 'DYDX', 'SOL', 'AVAX', 'BNB'], 'delisted markets aren\'t offered');
  assert.equal(m.body.markets.find(x => x.coin === 'ETH').asset, 1, 'asset ids stay Hyperliquid\'s own indexes');

  // Signed out: nothing about an account, and nothing is relayed.
  assert.equal((await get('/v1/hyperliquid/account')).status, 401);
  assert.equal((await fetch(`${base}/v1/hyperliquid/exchange`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 401);

  // Hyperliquid down: the answer says why.
  hl._reset();
  hl.setTransport(async () => { throw new Error('ECONNRESET'); });
  const down = await get('/v1/hyperliquid/markets');
  assert.equal(down.status, 502);
  assert.match(down.body.message, /Hyperliquid's info API didn't answer \(ECONNRESET\)/);
});

test('signed in: the account, approvals and the relay through the app', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  t.after(() => db.getPool().end());
  require('../src/admin/settings').reset();
  // These requests carry no country, so the venues' own region lists would refuse them: clear Hyperliquid's here.
  await require('../src/compliance/regions').set('hyperliquid', [], { wallet: '0xtest', reason: 'tests run from no country' });
  await require('../src/compliance/regions').set('hyperliquid_auto', [], { wallet: '0xtest', reason: 'tests run from no country' });
  const { issueToken } = require('../src/auth/siwe');
  const server = require('../src/app').createApp().listen(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const { rows: [acct] } = await db.query('INSERT INTO accounts (wallet) VALUES ($1) RETURNING id, wallet', [wallet]);
  const { rows: [sol] } = await db.query('INSERT INTO accounts (solana_wallet) VALUES ($1) RETURNING id, wallet, solana_wallet', ['GmaDrppBC7P5ARKV8g3djiwP89vz1jLK23V2GBjuAEGB']);
  const call = async (method, p, body, token = issueToken(acct)) => {
    const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const sent = [];
  const asked = [];
  hl._reset();
  hl.setTransport(async (p, body) => {
    if (p === '/exchange') { sent.push(body); return body.action.type === 'order' ? { status: 'ok', response: { type: 'order', data: { statuses: [{ resting: { oid: 123 } }] } } } : { status: 'ok', response: { type: 'default' } }; }
    asked.push(body);
    return { clearinghouseState: fixture('clearinghouseState'), frontendOpenOrders: fixture('frontendOpenOrders'), extraAgents: [{ name: 'rektbull-web', address: agent.address, validUntil: Date.now() + 86400000 }], maxBuilderFee: 0 }[body.type];
  });

  const a = await call('GET', '/v1/hyperliquid/account');
  assert.equal(a.status, 200);
  assert.equal(a.body.user, wallet, 'always the signed-in wallet\'s own account');
  // Every account read names the signed-in wallet; the one read without a user is the public list of HIP-3 dexes.
  assert.ok(asked.every(q => q.user === wallet || (q.type === 'perpDexs' && !('user' in q))), JSON.stringify(asked));
  assert.equal(a.body.positions.length, 3); assert.equal(a.body.open_orders.length, 3);
  const ap = await call('GET', '/v1/hyperliquid/approvals');
  assert.equal(ap.body.agents[0].address, agent.address.toLowerCase());
  assert.equal((await call('GET', '/v1/hyperliquid/account', null, issueToken(sol))).body.error, 'evm_wallet_required');

  const approve = H.approveAgentAction({ mainnet: false, signatureChainId: 42161, agentAddress: agent.address, name: 'rektbull-web', validUntilMs: Date.now() + 30 * 86400000, nonce: Date.now() });
  assert.equal((await call('POST', '/v1/hyperliquid/exchange', await approval(approve))).status, 200);
  assert.equal(sent[0].action.type, 'approveAgent');
  const placed = await call('POST', '/v1/hyperliquid/exchange', await l1(H.orderAction([order({ tif: 'Gtc' })])));
  assert.equal(placed.status, 200);
  assert.deepEqual(placed.body.results, [{ resting: true, oid: 123 }]);
  const w = await call('POST', '/v1/hyperliquid/exchange', { action: { type: 'withdraw3', hyperliquidChain: 'Testnet', signatureChainId: '0xa4b1', amount: '100', time: Date.now(), destination: wallet }, nonce: Date.now(), signature: { r: '0x1', s: '0x2', v: 27 } });
  assert.equal(w.status, 422); assert.equal(w.body.error, 'action_not_relayed');
  assert.equal(sent.length, 2, 'the withdrawal never reached Hyperliquid');
  const other = await call('POST', '/v1/hyperliquid/exchange', await approval(approve, ethers.Wallet.createRandom()));
  assert.equal(other.status, 403); assert.equal(other.body.error, 'wrong_signer');

  // Region blocks, set as an admin would: opening is refused, getting out isn't.
  const regions = require('../src/compliance/regions');
  const headerBefore = env.geoCountryHeader;
  env.geoCountryHeader = 'X-Test-Country';
  t.after(() => { env.geoCountryHeader = headerBefore; });
  await regions.set('hyperliquid', ['us'], { wallet: '0xadmin', reason: 'test' });
  const from = async (country, body) => {
    const r = await fetch(`${base}/v1/hyperliquid/exchange`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${issueToken(acct)}`, ...(country ? { 'x-test-country': country } : {}) }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  const sentBefore = sent.length;
  const blocked = await from('US', await l1(H.orderAction([order({ tif: 'Gtc' })])));
  assert.equal(blocked.status, 451); assert.equal(blocked.body.error, 'region_blocked');
  assert.equal((await from(null, await l1(H.orderAction([order({ tif: 'Gtc' })])))).status, 451, 'no country known: blocked');
  assert.equal(sent.length, sentBefore, 'nothing blocked reached Hyperliquid');
  assert.equal((await from('US', await l1(H.orderAction([order({ reduceOnly: true })])))).status, 200, 'closing still works');
  assert.equal((await from('US', await l1(H.cancelAction([{ asset: 0, oid: 1 }])))).status, 200, 'cancelling still works');
  assert.equal((await from('DE', await l1(H.orderAction([order({ tif: 'Gtc' })])))).status, 200, 'another country');
  const cfg = await (await fetch(`${base}/v1/hyperliquid/config`, { headers: { 'x-test-country': 'US' } })).json();
  assert.equal(cfg.region.blocked, true); assert.match(cfg.region.message, /\(US\)/);
  const { rows: logged } = await db.query("SELECT action, after FROM admin_log WHERE key = 'regions:hyperliquid' ORDER BY id");
  assert.deepEqual([logged.at(-1).action, logged.at(-1).after], ['regions', { countries: ['US'] }], 'the change is logged');
  await regions.set('hyperliquid', [], { wallet: '0xadmin', reason: 'test' });
  assert.deepEqual(regions.countries('hyperliquid'), []);
});

test('HIP-3 markets: orders only on a dex RektBull lists, automatic only on a reviewed one; USDC moved only to the user\'s own address, between their own margin accounts', async () => {
  const hip3 = new Map([[1, 'xyz']]); // xyz is perp dex 1
  const ctx = { wallet, hip3 };
  const tsla = H.hip3Asset(1, 1); // xyz:TSLA
  assert.equal(tsla, 110001);
  // An order, a cancel and a leverage change on a listed HIP-3 market: carried for the page.
  const o = relay.check(await l1(H.orderAction([order({ asset: tsla })])), ctx);
  assert.deepEqual([o.type, o.opens], ['order', true]);
  relay.check(await l1(H.cancelAction([{ asset: tsla, oid: 5 }])), ctx);
  relay.check(await l1(H.updateLeverageAction({ asset: tsla, isCross: false, leverage: 3 })), ctx);
  // A dex RektBull doesn't list, a spot pair, or no list at all: refused.
  refused(() => relay.check({ action: H.orderAction([order({ asset: H.hip3Asset(2, 0) })]), nonce: Date.now(), signature: { r: '0x1', s: '0x2', v: 27 } }, ctx), 'market_not_relayed', /HIP-3 dexes RektBull doesn't list/);
  refused(() => relay.check({ action: H.orderAction([order({ asset: 10001 })]), nonce: Date.now(), signature: { r: '0x1', s: '0x2', v: 27 } }, ctx), 'market_not_relayed');
  refused(() => relay.check({ action: H.orderAction([order({ asset: tsla })]), nonce: Date.now(), signature: { r: '0x1', s: '0x2', v: 27 } }, { wallet }), 'market_not_relayed');
  // RektBull's own trade service trades a HIP-3 market only on a dex reviewed for it (HL_AUTO_HIP3_DEXES, xyz here).
  assert.equal(relay.check({ action: H.orderAction([order({ asset: tsla })]), nonce: Date.now(), signature: { r: '0x1', s: '0x2', v: 27 } }, { ...ctx, auto: true }).type, 'order');
  const env = require('../src/config/env');
  const reviewed = env.hlAutoHip3Dexes;
  env.hlAutoHip3Dexes = [];
  try {
    refused(() => relay.check({ action: H.orderAction([order({ asset: tsla })]), nonce: Date.now(), signature: { r: '0x1', s: '0x2', v: 27 } }, { ...ctx, auto: true }), 'hip3_not_automatic', /only on Hyperliquid's own perps and the HIP-3 dexes it reviewed for it \(none\)/);
  } finally { env.hlAutoHip3Dexes = reviewed; }

  // Moving USDC: signed by the user's own wallet, to their own address, between Hyperliquid's perps ("") and xyz.
  const usdc = require('../src/hyperliquid/markets').USDC_SEND.testnet;
  const move = over => H.sendAssetAction({ mainnet: false, signatureChainId: 42161, user: wallet, sourceDex: '', destinationDex: 'xyz', token: usdc, amount: '25', nonce: Date.now(), ...over });
  const ok = relay.check(await approval(move()), ctx);
  assert.deepEqual([ok.type, ok.opens, ok.approves, ok.moves], ['sendAsset', false, false, true]);
  assert.equal(relay.check(await approval(move({ sourceDex: 'xyz', destinationDex: '' })), ctx).type, 'sendAsset', 'and back');
  const t = H.userTypedData(move());
  assert.equal(t.primaryType, 'HyperliquidTransaction:SendAsset');
  assert.deepEqual(t.types[t.primaryType].map(f => `${f.type} ${f.name}`), ['string hyperliquidChain', 'string destination', 'string sourceDex', 'string destinationDex', 'string token', 'string amount', 'string fromSubAccount', 'uint64 nonce'], 'Hyperliquid\'s own SEND_ASSET_SIGN_TYPES');
  // To anyone else, to or from spot, a dex RektBull doesn't list, another token, a subaccount, or signed by someone else: refused.
  const other = '0x' + '77'.repeat(20);
  const signedMove = async over => approval({ ...move(), ...over });
  refused(() => relay.check({ ...ok.payload, action: { ...ok.payload.action, destination: other } }, ctx), 'not_to_self', /to your own address/);
  refused(() => relay.check({ ...ok.payload, action: { ...ok.payload.action, destinationDex: 'spot' } }, ctx), 'not_between_perp_dexes', /never to or from spot/);
  refused(() => relay.check({ ...ok.payload, action: { ...ok.payload.action, destinationDex: 'flx' } }, ctx), 'not_between_perp_dexes');
  refused(() => relay.check({ ...ok.payload, action: { ...ok.payload.action, sourceDex: 'xyz' } }, ctx), 'not_between_perp_dexes', /RektBull only relays moving USDC between/);
  refused(() => relay.check({ ...ok.payload, action: { ...ok.payload.action, token: 'PURR:0xc4bf3f870c0e9465323c0b6ed28096c2' } }, ctx), 'not_usdc');
  refused(() => relay.check({ ...ok.payload, action: { ...ok.payload.action, fromSubAccount: other } }, ctx), null, /subaccounts/);
  const mine = await signedMove({ amount: '25' });
  refused(() => relay.check(mine, { wallet: other, hip3 }), 'not_to_self', /to your own address/); // the user's move, sent by another signed-in account
  const forged = await approval(move(), ethers.Wallet.createRandom());
  refused(() => relay.check(forged, ctx), 'wrong_signer', /isn't signed by the wallet you're signed in with/);
  refused(() => relay.check(ok.payload, { ...ctx, auto: true }), null, /never moves money/);
});

