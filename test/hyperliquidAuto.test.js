/**
 * Automatic perps trading (hyperliquid/auto.js), against Postgres
 * (TEST_DATABASE_URL) and a stand-in Hyperliquid that records what it's sent.
 * Market data is the real answer recorded in test/fixtures/hyperliquid.
 * The account's agent key is made in a stand-in for Google Cloud KMS (test/helpers/fakeKms.js).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { giveAiCredits } = require('./helpers/aiCredits');
const fs = require('fs');
const path = require('path');
const { ethers } = require('ethers');

const DB = process.env.TEST_DATABASE_URL;
const { fakeKms, RING, WRAP_KEY } = require('./helpers/fakeKms');
Object.assign(process.env, {
  JWT_SECRET: 'test-secret', NEW_WALLET_CHECK_CHAINS: '', PUBLIC_URL: 'https://rektbull.test', DATABASE_URL: DB || '',
  HL_ENABLED: 'true', HL_NETWORK: 'testnet', HL_AUTO_ENABLED: 'true', KMS_HL_AGENT_KEY_RING: RING, KMS_AGENT_WRAP_KEY: WRAP_KEY, HL_WEIGHT_PER_MINUTE: '100000', // a stand-in Hyperliquid: no real weight limit
  HL_BUILDER_ADDRESS: '0x' + 'b1'.repeat(20), HL_BUILDER_FEE_TENTHS_BPS: '10',
});
require('../src/providers/llama').protocols = async () => [];
const H = require('../public/hl-core.js');
const hl = require('../src/providers/hyperliquid');
const env = require('../src/config/env');
const auto = require('../src/hyperliquid/auto');
const agentKeys = require('../src/hyperliquid/agentKeys');
const hlSigner = require('./helpers/hlSigner');

const fixture = name => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'hyperliquid', `${name}.json`), 'utf8'));
const user = ethers.Wallet.createRandom();
const wallet = user.address.toLowerCase();
const DAY = 86400000;
let agent = '0x' + '11'.repeat(20); // the account's agent key, once made

async function approval(action, signer = user) {
  const t = H.userTypedData(action);
  return { action, nonce: action.nonce, signature: H.wireSignature(await signer.signTypedData(t.domain, t.types, t.message)) };
}
const grantApproval = (days = 30, agentAddress = agent, name = auto.AGENT_NAME, validUntilMs = Date.now() + days * DAY) => approval(H.approveAgentAction({ mainnet: false, signatureChainId: 42161, agentAddress, name, validUntilMs, nonce: Date.now() }));
const LIMITS = { max_trade_usd: 500, max_day_usd: 800, max_leverage: 5, markets: null };

test('the settings a user may choose, and the approval RektBull accepts', () => {
  assert.deepEqual(auto.checkLimits(LIMITS), LIMITS);
  assert.throws(() => auto.checkLimits({ ...LIMITS, max_trade_usd: 5 }), /max_trade_usd/);
  assert.throws(() => auto.checkLimits({ ...LIMITS, max_day_usd: 100 }), /at least max_trade_usd/);
  assert.throws(() => auto.checkLimits({ ...LIMITS, max_leverage: env.hlAutoMaxLeverage + 1 }), /max_leverage/);
  assert.throws(() => auto.checkLimits({ ...LIMITS, markets: ['BTC', 'not a coin!'] }), /markets/);
  const a = days => H.approveAgentAction({ mainnet: false, signatureChainId: 1, agentAddress: agent, name: auto.AGENT_NAME, validUntilMs: Date.now() + days * DAY, nonce: 1 });
  assert.ok(auto.grantValidUntil(a(30)) > Date.now());
  assert.throws(() => auto.grantValidUntil(a(31)), /an hour to 30 days/);
  assert.throws(() => auto.grantValidUntil({ ...a(30), agentAddress: 'nobody' }), /names no agent address/);
  assert.throws(() => auto.grantValidUntil({ ...a(30), agentName: 'rektbull-auto' }), /with an expiry/);
  const s = auto.status();
  assert.equal(s.enabled, true);
  assert.match(s.enforced_by_rektbull, /not onchain/);
  assert.match(s.enforced_by_hyperliquid, /never withdraw or transfer/);
  assert.match(s.most_you_can_lose, /margin in your Hyperliquid account/);
});

test('granting, queueing, sending and revoking', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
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
  await giveAiCredits(db, acct.id); // the agent-key fee (hyperliquid/keyFee.js)
  const call = async (method, p, body, headers = {}) => {
    const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${issueToken(acct)}`, ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) };
  };

  // The stand-in Hyperliquid.
  const sent = [];
  let positions = [];
  let builderApproved = 10; // the user's own rate, approved
  let agentListed = true; // RektBull's agent, on the account's own list (extraAgents)
  let meta = fixture('metaAndAssetCtxs');
  let fill = { totalSz: '0.00764', avgPx: '65400' };
  hl._reset();
  await hlSigner.freshLedger(t); // the signing service's own records
  t.after(hlSigner.outsidePrices(() => meta));
  hl.setTransport(async (p, body) => {
    if (p === '/exchange') {
      sent.push(body);
      if (body.action.type === 'order') {
        return { status: 'ok', response: { type: 'order', data: { statuses: body.action.orders.map(o => (o.t.trigger ? { resting: { oid: 2 } } : fill ? { filled: { ...fill, oid: 1 } } : { error: 'Order could not immediately match against any resting orders.' })) } } };
      }
      return { status: 'ok', response: { type: 'default' } };
    }
    const v = {
      metaAndAssetCtxs: meta,
      clearinghouseState: { marginSummary: { accountValue: '1000', totalMarginUsed: '0', totalNtlPos: '0' }, withdrawable: '1000', assetPositions: positions, time: Date.now() },
      frontendOpenOrders: [], extraAgents: agentListed ? [{ name: 'rektbull-auto', address: agent, validUntil: Date.now() + DAY }] : [], maxBuilderFee: builderApproved,
      userRole: agentListed && body.user === agent ? { role: 'agent', data: { user: wallet } } : { role: 'missing' },
    }[body.type];
    return v !== undefined ? v : hlSigner.answer(body, meta);
  });
  const kms = fakeKms();
  agentKeys.setClientForTests(kms);
  t.after(() => agentKeys.setClientForTests(null));

  // Before a grant, nothing can be queued.
  const none = await call('POST', '/v1/hyperliquid/auto/intents', { coin: 'BTC', side: 'long', size_usd: 100, leverage: 2 });
  assert.equal(none.status, 409); assert.equal(none.body.error, 'no_grant');

  // The account's own agent key: asked for by the page, made in KMS by the trade service, offered again until approved.
  const asked = await call('POST', '/v1/hyperliquid/auto/agent-key', {});
  assert.equal(asked.status, 201, JSON.stringify(asked.body)); assert.equal(asked.body.status, 'requested'); assert.equal(asked.body.agent_address, null);
  await agentKeys.provision();
  const ready = (await call('GET', '/v1/hyperliquid/auto/agent-key')).body.key;
  assert.equal(ready.status, 'ready'); assert.match(ready.agent_address, /^0x[0-9a-f]{40}$/);
  agent = ready.agent_address;
  assert.equal((await call('POST', '/v1/hyperliquid/auto/agent-key', {})).body.agent_address, agent, 'the open key is offered again');
  assert.equal(kms.wrap.encrypts, 1, 'made and sealed once, though asked twice');
  assert.equal(kms.calls.filter(c => c[0] === 'createCryptoKey').length, 0, 'no HSM key: envelope storage is the default');

  // RektBull's agent can't be approved through the plain relay: only with limits.
  const plain = await call('POST', '/v1/hyperliquid/exchange', await grantApproval());
  assert.equal(plain.status, 422); assert.equal(plain.body.error, 'use_auto_grant');
  const renamed = await call('POST', '/v1/hyperliquid/exchange', await grantApproval(30, agent, 'my-bot'));
  assert.equal(renamed.status, 422, 'not under another name either'); assert.equal(renamed.body.error, 'use_auto_grant');
  // An approval naming an address that isn't this account's open key: refused before anything is relayed.
  const other = await call('POST', '/v1/hyperliquid/auto/grant', { approval: await grantApproval(30, ethers.Wallet.createRandom().address), limits: LIMITS, key_fee_usd: 3 });
  assert.equal(other.status, 422); assert.equal(other.body.error, 'wrong_agent');
  // Signed by someone else's wallet: refused, nothing recorded.
  const forged = await call('POST', '/v1/hyperliquid/auto/grant', { approval: await approval((await grantApproval(30, agent, auto.AGENT_NAME, Date.now() + 30 * DAY)).action, ethers.Wallet.createRandom()), terms: await hlSigner.signedTerms(user, { agent, validUntil: Date.now() + 30 * DAY, limits: LIMITS }), key_fee_usd: 3 });
  assert.equal(forged.status, 403);
  assert.equal(sent.length, 0);

  // The terms the user's wallet signs with the approval: the limits and opt-ins the signing service enforces.
  const until = Date.now() + 30 * DAY;
  const terms = (extra = {}) => hlSigner.signedTerms(user, { agent, validUntil: until, limits: LIMITS, ...extra });
  const noTerms = await call('POST', '/v1/hyperliquid/auto/grant', { approval: await grantApproval(30, agent, auto.AGENT_NAME, until), key_fee_usd: 3 });
  assert.equal(noTerms.status, 400); assert.equal(noTerms.body.error, 'no_terms');
  const otherWallet = await hlSigner.signedTerms(ethers.Wallet.createRandom(), { agent, validUntil: until, limits: LIMITS });
  assert.equal((await call('POST', '/v1/hyperliquid/auto/grant', { approval: await grantApproval(30, agent, auto.AGENT_NAME, until), terms: otherWallet, key_fee_usd: 3 })).status, 403, 'terms another wallet signed');
  const longer = await terms({ validUntil: until + 2 * DAY });
  assert.equal((await call('POST', '/v1/hyperliquid/auto/grant', { approval: await grantApproval(30, agent, auto.AGENT_NAME, until), terms: longer, key_fee_usd: 3 })).body.error, 'bad_terms', 'terms past the approval');
  assert.equal(sent.length, 0);

  const g = await call('POST', '/v1/hyperliquid/auto/grant', { approval: await grantApproval(30, agent, auto.AGENT_NAME, until), terms: await terms(), key_fee_usd: 3 });
  assert.equal(g.status, 201, JSON.stringify(g.body));
  assert.equal(g.body.max_trade_usd, 500); assert.equal(g.body.agent_address, agent);
  assert.equal(g.body.terms_delivered, true); assert.deepEqual(g.body.opt_ins, { thin: false, exchange_priced: false, off_hours: false });
  assert.equal(sent.at(-1).action.type, 'approveAgent');

  // The limits, checked when queued.
  const q = body => call('POST', '/v1/hyperliquid/auto/intents', body);
  assert.equal((await q({ coin: 'BTC', side: 'long', size_usd: 600, leverage: 2 })).body.error, 'over_trade_limit');
  assert.equal((await q({ coin: 'BTC', side: 'long', size_usd: 100, leverage: 6 })).body.error, 'over_leverage');
  assert.equal((await q({ coin: 'ATOM', side: 'long', size_usd: 100, leverage: 2 })).body.error, 'needs_opt_in', 'thin markets: only for users who opt in');
  assert.equal((await q({ coin: 'MATIC', side: 'long', size_usd: 100, leverage: 2 })).body.error, 'market_not_deep', 'a delisted market: for no one');
  // Opting in: new terms, signed by the user's wallet, replace the old ones; the thin market can then be queued.
  const optIn = await call('POST', '/v1/hyperliquid/auto/terms', await terms({ optIns: { thin: true }, issuedAt: Date.now() + 1 }));
  assert.equal(optIn.status, 200, JSON.stringify(optIn.body)); assert.equal(optIn.body.opt_ins.thin, true); assert.equal(optIn.body.terms_delivered, true);
  const atom = await q({ coin: 'ATOM', side: 'long', size_usd: 100, leverage: 2 });
  assert.equal(atom.status, 201, JSON.stringify(atom.body));
  await call('DELETE', `/v1/hyperliquid/auto/intents/${atom.body.id}`);
  // An older signing never replaces a newer one at the signing service.
  const stale = await terms({ issuedAt: Date.now() - 60000 });
  await assert.rejects(require('../src/signer/client').sendTerms(stale), err => err.code === 'older_terms');
  assert.equal((await call('POST', '/v1/hyperliquid/auto/terms', await terms({ issuedAt: Date.now() + 2 }))).body.opt_ins.thin, false, 'opting out again');
  assert.equal((await q({ coin: 'BTC', side: 'long', size_usd: 100, leverage: 2, stop_loss_pct: 60 })).status, 400, 'a stop past liquidation');

  // A long with a stop: leverage set to isolated, an IOC within the band, carrying RektBull's fee, then the stop.
  const long = await q({ coin: 'BTC', side: 'long', size_usd: 500, leverage: 2, stop_loss_pct: 5 });
  assert.equal(long.status, 201, JSON.stringify(long.body));
  const before = sent.length;
  await auto.tick();
  const [lev, entry, exits] = sent.slice(before);
  assert.deepEqual(lev.action, { type: 'updateLeverage', asset: 0, isCross: false, leverage: 2 });
  assert.equal(entry.action.orders[0].t.limit.tif, 'Ioc');
  assert.equal(entry.action.orders[0].r, false);
  const px = Number(entry.action.orders[0].p);
  assert.ok(px > 65365 && px <= 65365 * 1.005 + 1, `within 0.5% of the mark: ${px}`);
  assert.deepEqual(entry.action.builder, { b: env.hlBuilderAddress, f: 10 }, 'an order the user queued carries their own 0.01%: they decided it, RektBull only sends it');
  assert.equal(exits.action.orders[0].r, true, 'the stop is reduce-only');
  assert.equal(exits.action.orders[0].t.trigger.tpsl, 'sl');
  assert.ok(Number(exits.action.orders[0].t.trigger.triggerPx) < 65400);
  for (const s of sent.slice(before)) {
    assert.equal(H.recoverL1(s.action, s.signature, { nonce: s.nonce, mainnet: false, expiresAfter: s.expiresAfter }), agent, 'signed by the account\'s own agent key');
  }
  const { rows: sigs } = await db.query('SELECT purpose FROM key_signatures ORDER BY id');
  assert.deepEqual(sigs.map(s => s.purpose.split(':')[2]), ['updateLeverage', 'order', 'order'], 'each signature logged first');
  let ov = (await call('GET', '/v1/hyperliquid/auto')).body;
  assert.equal(ov.intents[0].status, 'done');
  assert.equal(ov.intents[0].filled_usd, Math.round(0.00764 * 65400 * 100) / 100);

  // The 24-hour amount counts what was opened.
  assert.equal((await q({ coin: 'ETH', side: 'long', size_usd: 500, leverage: 2 })).body.error, 'over_day_limit');

  // The price band: a mark far from the oracle means nothing is sent.
  meta = JSON.parse(JSON.stringify(meta));
  meta[1][5].markPx = String(Number(meta[1][5].oraclePx) * 1.02);
  const sol = await q({ coin: 'SOL', side: 'short', size_usd: 100, leverage: 1 });
  const n0 = sent.length;
  await auto.tick();
  assert.equal(sent.length, n0, 'nothing sent');
  ov = (await call('GET', '/v1/hyperliquid/auto')).body;
  assert.match(ov.intents.find(i => i.id === sol.body.id).error, /more than 0.5% apart/);
  meta = fixture('metaAndAssetCtxs');

  // The fee must be approved before an automatic open.
  builderApproved = 0;
  await q({ coin: 'ETH', side: 'long', size_usd: 100, leverage: 1 });
  await auto.tick();
  ov = (await call('GET', '/v1/hyperliquid/auto')).body;
  assert.match(ov.intents[0].error, /RektBull's 0\.01% fee isn't approved on this account/);
  assert.deepEqual([ov.fee.own_orders_rate, ov.fee.decided.open_rate, ov.fee.decided.profit_close_rate, ov.fee.decided.loss_close_rate], ['0.01%', '0.05%', '0.1%', '0%'], 'the page is told every rate');
  builderApproved = 10;

  // A cross-margin position already open: not touched.
  positions = [{ type: 'oneWay', position: { coin: 'ETH', szi: '0.1', entryPx: '1800', positionValue: '183', unrealizedPnl: '3', liquidationPx: null, marginUsed: '183', leverage: { type: 'cross', value: 1 }, maxLeverage: 25, cumFunding: { sinceOpen: '0' } } }];
  await q({ coin: 'ETH', side: 'long', size_usd: 100, leverage: 1 });
  await auto.tick();
  ov = (await call('GET', '/v1/hyperliquid/auto')).body;
  assert.match(ov.intents[0].error, /isolated margin/);

  // Closing: reduce-only, the whole position.
  const n1 = sent.length;
  await q({ coin: 'ETH', side: 'close' });
  await auto.tick();
  const close = sent[n1];
  assert.equal(close.action.orders[0].r, true); assert.equal(close.action.orders[0].b, false); assert.equal(close.action.orders[0].s, '0.1');
  assert.deepEqual(close.action.builder, { b: env.hlBuilderAddress, f: 10 }, 'a close the user queued: their own rate');
  positions = [];

  // Trades RektBull decides (the AI's, copy trading's: source 'agent'), the owner's call of 26 November 2026:
  // 0.05% to open, 0.10% to close at a profit, nothing at a loss.
  const agentQ = input => auto.queue({ id: acct.id, wallet }, input, { source: 'agent', reason: 'test' });
  const BRACKET = { coin: 'BTC', side: 'long', size_usd: 100, leverage: 2, stop_loss_pct: 5, take_profit_pct: 10 };
  // The whole schedule must be approved first: the user's own 0.01% isn't enough.
  await agentQ(BRACKET);
  await auto.tick();
  ov = (await call('GET', '/v1/hyperliquid/auto')).body;
  assert.match(ov.intents[0].error, /RektBull's fees on the trades it decides \(0\.05% to open, 0\.1% to close at a profit\) aren't approved/);
  builderApproved = 100;
  fill = { totalSz: '0.0015', avgPx: '65400' }; // about $98, within the day's limit
  const n3 = sent.length;
  await agentQ(BRACKET);
  await auto.tick();
  const [, open2, sl2, tp2] = sent.slice(n3);
  assert.deepEqual(open2.action.builder, { b: env.hlBuilderAddress, f: 50 }, 'opening: 0.05%');
  assert.equal(sl2.action.orders[0].t.trigger.tpsl, 'sl');
  assert.equal(sl2.action.builder, undefined, 'its stop-loss closes at a loss: nothing');
  assert.equal(tp2.action.orders[0].t.trigger.tpsl, 'tp');
  assert.deepEqual(tp2.action.builder, { b: env.hlBuilderAddress, f: 100 }, 'its take-profit closes at a profit: 0.10%');
  const { rows: [rebate] } = await db.query(`SELECT fee_usd::float AS fee FROM reward_points WHERE source = 'perps_auto' ORDER BY id DESC LIMIT 1`);
  assert.equal(Math.round(rebate.fee * 1e6), Math.round(0.0015 * 65400 * 0.0005 * 1e6), 'Points at the rate charged');
  // Closing a trade RektBull decided: by Hyperliquid's own unrealized profit and loss when the close is sent.
  const btc = pnl => [{ type: 'oneWay', position: { coin: 'BTC', szi: '0.0015', entryPx: '65000', positionValue: '98', unrealizedPnl: pnl, liquidationPx: null, marginUsed: '49', leverage: { type: 'isolated', value: 2 }, maxLeverage: 40, cumFunding: { sinceOpen: '0' } } }];
  positions = btc('12');
  await agentQ({ coin: 'BTC', side: 'close' });
  await auto.tick();
  assert.deepEqual(sent.at(-1).action.builder, { b: env.hlBuilderAddress, f: 100 }, 'at a profit: 0.10%');
  positions = btc('-4');
  await agentQ({ coin: 'BTC', side: 'close' });
  await auto.tick();
  assert.equal(sent.at(-1).action.orders[0].r, true);
  assert.equal(sent.at(-1).action.builder, undefined, 'at a loss: nothing');
  positions = btc('12');
  builderApproved = 50;
  await agentQ({ coin: 'BTC', side: 'close' });
  await auto.tick();
  assert.deepEqual(sent.at(-1).action.builder, { b: env.hlBuilderAddress, f: 50 }, 'never more than the account has approved');
  positions = []; builderApproved = 10; fill = { totalSz: '0.00764', avgPx: '65400' };

  // Region blocks stop opening, never closing.
  const regions = require('../src/compliance/regions');
  const hdr = env.geoCountryHeader;
  env.geoCountryHeader = 'X-Test-Country';
  t.after(() => { env.geoCountryHeader = hdr; });
  await regions.set('hyperliquid', ['US'], { wallet: '0xadmin', reason: 'test' });
  assert.equal((await call('POST', '/v1/hyperliquid/auto/intents', { coin: 'BTC', side: 'long', size_usd: 20, leverage: 1 }, { 'x-test-country': 'US' })).status, 451);
  assert.equal((await call('POST', '/v1/hyperliquid/auto/intents', { coin: 'BTC', side: 'close' }, { 'x-test-country': 'US' })).status, 201);
  await regions.set('hyperliquid', [], { wallet: '0xadmin', reason: 'test' });

  // Automatic trading has its own list too (the venue's own by default), and RektBull's servers send its orders:
  // where the user was last seen is checked before each automatic open. Closing always works.
  await regions.set('hyperliquid_auto', ['GB'], { wallet: '0xadmin', reason: 'test' });
  const gb = await call('POST', '/v1/hyperliquid/auto/intents', { coin: 'BTC', side: 'long', size_usd: 20, leverage: 1 }, { 'x-test-country': 'GB' });
  assert.equal(gb.status, 451); assert.match(gb.body.message, /Automatic Hyperliquid trading \(RektBull trading for you\) isn't offered in your country \(GB\)/);
  assert.equal((await call('GET', '/v1/hyperliquid/auto', null, { 'x-test-country': 'GB' })).body.grant.country, 'GB', 'a visit records where the user is');
  const agentOpen = await auto.queue({ id: acct.id, wallet }, { coin: 'BTC', side: 'long', size_usd: 20, leverage: 1 }, { source: 'agent', reason: 'test' });
  const nGB = sent.length;
  await auto.tick();
  assert.equal(sent.length, nGB, 'nothing sent');
  assert.match((await db.query('SELECT error FROM hl_auto_intents WHERE id = $1', [agentOpen.id])).rows[0].error, /^Not opened: Automatic Hyperliquid trading \(RektBull trading for you\) isn't offered in GB\. Nothing was sent; closing positions still works\./);
  await call('GET', '/v1/hyperliquid/auto', null, { 'x-test-country': 'DE' });
  await regions.set('hyperliquid_auto', [], { wallet: '0xadmin', reason: 'test' });

  // The emergency stop: what's queued is cancelled, nothing is sent.
  const stops = require('../src/admin/stops');
  await q({ coin: 'BTC', side: 'long', size_usd: 20, leverage: 1 });
  await stops.set('auto_trading', true, { wallet: '0xadmin', reason: 'test' });
  const n2 = sent.length;
  await auto.tick();
  assert.equal(sent.length, n2);
  ov = (await call('GET', '/v1/hyperliquid/auto')).body;
  assert.equal(ov.intents[0].status, 'cancelled');
  assert.equal((await q({ coin: 'BTC', side: 'long', size_usd: 20, leverage: 1 })).body.error, 'stopped');
  await stops.set('auto_trading', false, { wallet: '0xadmin', reason: 'test' });

  // Revoking: RektBull stops at once; the replacement ends the agent on Hyperliquid.
  await q({ coin: 'BTC', side: 'long', size_usd: 20, leverage: 1 });
  const dead = ethers.Wallet.createRandom().address;
  const r = await call('POST', '/v1/hyperliquid/auto/revoke', { approval: await grantApproval(1, dead) });
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.revoked, true);
  assert.equal(sent.at(-1).action.agentAddress, dead.toLowerCase());
  ov = (await call('GET', '/v1/hyperliquid/auto')).body;
  assert.equal(ov.grant.status, 'revoked');
  assert.equal(ov.intents[0].status, 'cancelled');
  assert.equal((await q({ coin: 'BTC', side: 'long', size_usd: 20, leverage: 1 })).body.error, 'no_grant');
  // A replacement can't name one of RektBull's own keys; the ended grant's key is shredded on the next pass, never reused.
  assert.equal((await call('POST', '/v1/hyperliquid/auto/revoke', { approval: await grantApproval(1, agent) })).status, 400);
  await auto.tick();
  assert.ok(await kms.ended(agent));
  await assert.rejects(require('../src/hyperliquid/agentKeys').claim(db, acct, agent, require('crypto').randomUUID()), err => err.code === 'wrong_agent');

  // Nothing RektBull's agent signed was ever a transfer or withdrawal.
  assert.ok(sent.every(s => ['approveAgent', 'order', 'updateLeverage'].includes(s.action.type)));
});
