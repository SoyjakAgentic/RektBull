/**
 * HL2-4: "a proposal is used once" holds only for requests one after another. POST /v1/hyperliquid/exchange checks the
 * proposal is live (protect.live: acted_at IS NULL), sends to Hyperliquid, and only then marks it acted (protect.acted),
 * with nothing claiming it in between, so two requests naming one proposal while the first is with Hyperliquid both carry
 * its 0.05% proposal fee (an entry proposal's exact orders twice: a doubled position, at the proposal fee).
 * Fails on c16e8b01: both are relayed.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');

const DB = process.env.TEST_DATABASE_URL;
Object.assign(process.env, { JWT_SECRET: 'test-secret', PUBLIC_URL: 'https://rektbull.test', HL_ENABLED: 'true', HL_NETWORK: 'testnet', DATABASE_URL: DB || '' });
const H = require('../public/hl-core.js');
const hl = require('../src/providers/hyperliquid');
const env = require('../src/config/env');

const BUILDER = '0x' + 'b1'.repeat(20);
const user = ethers.Wallet.createRandom();
const agent = ethers.Wallet.createRandom(); // the browser's own trading key
const wallet = user.address.toLowerCase();
const META = [
  { universe: [{ name: 'BTC', szDecimals: 5, maxLeverage: 40 }] },
  [{ markPx: '60000', oraclePx: '60000', midPx: '60000', prevDayPx: '60000', funding: '0.0000125', openInterest: '1000', dayNtlVlm: '1000000000' }],
];
// A BTC long with no stop-loss: RektBull proposes one.
const STATE = {
  marginSummary: { accountValue: '20000', totalMarginUsed: '5000', totalNtlPos: '60000' }, withdrawable: '14000', crossMaintenanceMarginUsed: '1000', time: Date.now(),
  assetPositions: [{ position: { coin: 'BTC', szi: '1.0', entryPx: '61000', positionValue: '60000', unrealizedPnl: '-1000', returnOnEquity: '-0.2', liquidationPx: '50000', marginUsed: '5000', leverage: { type: 'cross', value: 12 }, maxLeverage: 40, cumFunding: { sinceOpen: '0' } } }],
};
const candles = c => Array.from({ length: 24 }, (_, i) => ({ t: Date.now() - (24 - i) * 3600000, o: String(c), c: String(c), h: String(c * 1.0025), l: String(c * 0.9975), v: '1' }));

test('HL2-4: two requests naming one proposal at once: only one carries its fee', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  t.after(() => db.getPool().end());
  require('../src/admin/settings').reset();
  for (const v of ['hyperliquid', 'hyperliquid_auto']) await require('../src/compliance/regions').set(v, [], { wallet: '0xtest', reason: 'tests run from no country' });
  const saved = { address: env.hlBuilderAddress, fee: env.hlBuilderFeeTenthsBps };
  Object.assign(env, { hlBuilderAddress: BUILDER, hlBuilderFeeTenthsBps: 10 });
  t.after(() => Object.assign(env, saved));

  // Hyperliquid takes a moment to answer an order (as it does): long enough for a second request to arrive.
  const exchange = [];
  let arrived = null; const both = new Promise(r => { arrived = r; });
  let refuse = false; // Hyperliquid refuses the whole action, or ('429') rate-limits it
  hl._reset();
  hl.setTransport(async (p, body) => {
    if (p === '/exchange') {
      if (refuse === '429') { refuse = false; throw Object.assign(new Error('Request failed with status code 429'), { response: { status: 429, data: 'Too many requests' } }); }
      if (refuse) { refuse = false; return { status: 'err', response: 'Order price cannot be more than 80% away from the reference price' }; }
      exchange.push(body);
      if (exchange.length === 2) arrived();
      await Promise.race([both, new Promise(r => setTimeout(r, 1500))]);
      return { status: 'ok', response: { type: 'order', data: { statuses: [{ resting: { oid: 900 + exchange.length } }] } } };
    }
    if (body.type === 'metaAndAssetCtxs') return META;
    if (body.type === 'clearinghouseState') return STATE;
    if (body.type === 'frontendOpenOrders') return [];
    if (body.type === 'candleSnapshot') return candles(60000);
    if (body.type === 'extraAgents') return [];
    if (body.type === 'maxBuilderFee') return 50;
    throw new Error(`unexpected ${body.type}`);
  });

  const { issueToken } = require('../src/auth/siwe');
  const server = require('../src/app').createApp().listen(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const { rows: [acct] } = await db.query('INSERT INTO accounts (wallet) VALUES ($1) RETURNING id, wallet', [wallet]);
  const call = async (method, p, body) => {
    const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${issueToken(acct)}` }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  let n = 0;
  const signed = async (action, extra = {}) => {
    const nonce = Date.now() + (n++);
    const expiresAfter = nonce + 30000;
    return { ...extra, action, nonce, signature: await H.signL1(agent, action, { nonce, mainnet: hl.isMainnet(), expiresAfter }), expiresAfter };
  };

  const r = await call('GET', '/v1/hyperliquid/protect');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const stop = r.body.proposals.find(p => p.kind === 'no_stop');
  assert.ok(stop?.id, 'a stop-loss proposal');
  const at50 = H.orderAction(stop.action.orders, { builder: { b: BUILDER, f: 50 } });

  // Refused by Hyperliquid before anything was placed: the proposal is given back, so it can be acted on again.
  refuse = true;
  const no = await call('POST', '/v1/hyperliquid/exchange', await signed(at50, { proposal_id: stop.id }));
  assert.equal(no.status, 422, JSON.stringify(no.body));
  const { rows: [p] } = await db.query('SELECT acted_at FROM hl_proposals WHERE id = $1', [stop.id]);
  assert.equal(p.acted_at, null, 'a refused order leaves the proposal to use');

  // Nothing sent (#271 review): RektBull's own Hyperliquid budget spent just then, or Hyperliquid rate-limiting it.
  // The proposal is given back, so the same "Add a stop-loss" works once it has passed.
  const weight = env.hlWeightPerMinute;
  env.hlWeightPerMinute = 0;
  const busy = await call('POST', '/v1/hyperliquid/exchange', await signed(at50, { proposal_id: stop.id }));
  env.hlWeightPerMinute = weight;
  assert.equal(busy.status, 503, JSON.stringify(busy.body));
  assert.equal((await db.query('SELECT acted_at FROM hl_proposals WHERE id = $1', [stop.id])).rows[0].acted_at, null, 'not sent for RektBull\'s own budget: given back');
  refuse = '429';
  const limited = await call('POST', '/v1/hyperliquid/exchange', await signed(at50, { proposal_id: stop.id }));
  assert.equal(limited.status, 503, JSON.stringify(limited.body));
  assert.equal((await db.query('SELECT acted_at FROM hl_proposals WHERE id = $1', [stop.id])).rows[0].acted_at, null, 'rate-limited by Hyperliquid: given back');
  // Hyperliquid's exchange switched off in the admin panel (the provider gate refuses before anything is sent): given back.
  const settings = require('../src/admin/settings');
  await settings.set('provider:hyperliquid-exchange', { off: true }, { wallet: '0xtest', action: 'provider_off', reason: 'test' });
  const off = await call('POST', '/v1/hyperliquid/exchange', await signed(at50, { proposal_id: stop.id }));
  await settings.set('provider:hyperliquid-exchange', {}, { wallet: '0xtest', action: 'provider_on', reason: 'test' });
  assert.notEqual(off.status, 200, JSON.stringify(off.body));
  assert.equal((await db.query('SELECT acted_at FROM hl_proposals WHERE id = $1', [stop.id])).rows[0].acted_at, null, 'switched off in the admin panel: given back');
  assert.equal(exchange.length, 0, 'none of these placed anything');

  // A double tap on "Add a stop-loss": two requests, each signed, both naming the proposal.
  const [a, b] = await Promise.all([call('POST', '/v1/hyperliquid/exchange', await signed(at50, { proposal_id: stop.id })), call('POST', '/v1/hyperliquid/exchange', await signed(at50, { proposal_id: stop.id }))]);
  const withFee = exchange.filter(x => x.action.builder?.f === 50);
  assert.equal(withFee.length, 1, `a proposal's fee is carried once (answers ${a.status} and ${b.status})`);
  assert.deepEqual([a.status, b.status].sort(), [200, 409], 'the second request is refused as already used');
});
