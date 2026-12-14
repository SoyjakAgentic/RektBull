/**
 * The Telegram Mini App (telegram/webapp.js, routes/telegramApp.js): Telegram's launch data checked as its docs
 * say, a token that works on the Mini App's routes only, perps from the app within the same limits and region
 * lists, and its page shown inside Telegram's web clients. Postgres for the end-to-end part (TEST_DATABASE_URL).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { ethers } = require('ethers');

const DB = process.env.TEST_DATABASE_URL;
const BOT = '123456:TEST-bot-token';
const { fakeKms, grantRow, RING, WRAP_KEY } = require('./helpers/fakeKms');
const hlSigner = require('./helpers/hlSigner');
let agent = null; // the account's own agent key, once made
Object.assign(process.env, {
  JWT_SECRET: 'test-secret', NEW_WALLET_CHECK_CHAINS: '', PUBLIC_URL: 'https://rektbull.test', DATABASE_URL: DB || '',
  TELEGRAM_BOT_TOKEN: BOT, HL_ENABLED: 'true', HL_NETWORK: 'testnet', HL_AUTO_ENABLED: 'true', KMS_HL_AGENT_KEY_RING: RING, KMS_AGENT_WRAP_KEY: WRAP_KEY, HL_WEIGHT_PER_MINUTE: '100000',
  HL_BUILDER_ADDRESS: '0x' + 'b1'.repeat(20), HL_BUILDER_FEE_TENTHS_BPS: '10',
});
require('../src/providers/llama').protocols = async () => [];
const webapp = require('../src/telegram/webapp');

/** Launch data signed as Telegram signs it (core.telegram.org/bots/webapps). */
function initData(fields, bot = BOT) {
  const p = new URLSearchParams(fields);
  const check = [...p.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(bot).digest();
  p.set('hash', crypto.createHmac('sha256', secret).update(check).digest('hex'));
  return p.toString();
}
const now = () => String(Math.floor(Date.now() / 1000));
const USER = { id: 777000111, first_name: 'Ada', username: 'ada' };

test('launch data: Telegram\'s signature and age, checked as its docs say', () => {
  const good = initData({ auth_date: now(), query_id: 'AAE', user: JSON.stringify(USER) });
  assert.deepEqual(webapp.verifyInitData(good).user, USER);
  // Changed after Telegram signed it: refused.
  const tampered = good.replace(encodeURIComponent('"id":777000111'), encodeURIComponent('"id":777000112'));
  assert.notEqual(tampered, good);
  assert.throws(() => webapp.verifyInitData(tampered), /didn't check out/);
  // Signed with another bot's token: refused.
  assert.throws(() => webapp.verifyInitData(initData({ auth_date: now(), user: JSON.stringify(USER) }, '999:other'), /didn't check out/));
  // Older than an hour: refused.
  assert.throws(() => webapp.verifyInitData(initData({ auth_date: String(Math.floor(Date.now() / 1000) - 3700), user: JSON.stringify(USER) })), /too old/);
  // Nothing from Telegram, or no user.
  assert.throws(() => webapp.verifyInitData(''), /Open RektBull from Telegram/);
  assert.throws(() => webapp.verifyInitData(initData({ auth_date: now() })), /no user/);
  assert.throws(() => webapp.verifyInitData(good, { botToken: '' }), e => e.status === 503);
});

test('the Mini App: sessions from Telegram, its own routes only, perps within the limits and region lists', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  t.after(() => db.getPool().end());
  require('../src/admin/settings').reset();
  const regions = require('../src/compliance/regions');
  for (const v of ['hyperliquid', 'hyperliquid_auto']) await regions.set(v, [], { wallet: '0xtest', reason: 'tests run from no country' });
  const hl = require('../src/providers/hyperliquid');
  const fixture = name => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'hyperliquid', `${name}.json`), 'utf8'));
  const positions = [{ type: 'oneWay', position: { coin: 'BTC', szi: '0.001', entryPx: '65000', positionValue: '65', unrealizedPnl: '1', liquidationPx: null, marginUsed: '33', leverage: { type: 'isolated', value: 2 }, maxLeverage: 40, cumFunding: { sinceOpen: '0' } } }];
  hl._reset();
  hl.setTransport(async (p, body) => (p === '/exchange' ? { status: 'ok', response: { type: 'default' } } : {
    metaAndAssetCtxs: fixture('metaAndAssetCtxs'), frontendOpenOrders: [], extraAgents: [{ name: 'rektbull-auto', address: agent, validUntil: Date.now() + 86400000 }], maxBuilderFee: 10,
    userRole: body.user === agent ? { role: 'agent', data: { user: wallet } } : { role: 'missing' },
    clearinghouseState: { marginSummary: { accountValue: '1000', totalMarginUsed: '33', totalNtlPos: '65' }, withdrawable: '900', assetPositions: positions, time: Date.now() },
  }[body.type] ?? hlSigner.answer(body, fixture('metaAndAssetCtxs'))));
  await hlSigner.freshLedger(t); // the signing service's own records
  t.after(hlSigner.outsidePrices(() => fixture('metaAndAssetCtxs')));

  const server = require('../src/app').createApp().listen(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, p, body, token, headers = {}) => {
    const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => null), headers: r.headers };
  };
  const user = ethers.Wallet.createRandom();
  const wallet = user.address.toLowerCase();
  const { rows: [acct] } = await db.query('INSERT INTO accounts (wallet) VALUES ($1) RETURNING id, wallet', [wallet]);

  // Not linked yet: told how, no token.
  const launch = initData({ auth_date: now(), user: JSON.stringify(USER) });
  let s = await call('POST', '/v1/tg/session', { init_data: launch });
  assert.equal(s.status, 200);
  assert.deepEqual([s.body.linked, s.body.token, s.body.telegram], [false, undefined, '@ada']);
  assert.match(s.body.how, /Connect Telegram/);
  assert.equal((await call('POST', '/v1/tg/session', { init_data: launch.replace('ada', 'eve') })).status, 401, 'tampered launch data');

  // Linked for alerts (the private chat's id is the user's id): a Telegram token.
  await db.query(`INSERT INTO alert_channels (account_id, kind, target, label, verified_at) VALUES ($1, 'telegram', $2, '@ada', now())`, [acct.id, String(USER.id)]);
  s = await call('POST', '/v1/tg/session', { init_data: launch });
  assert.equal(s.body.linked, true);
  const tok = s.body.token;
  assert.equal(s.body.account.wallet, wallet);

  // That token works on the Mini App's routes and nowhere else.
  assert.equal((await call('GET', '/v1/me', null, tok)).status, 401);
  assert.equal((await call('GET', '/v1/hyperliquid/auto', null, tok)).status, 401);
  assert.equal((await call('POST', '/v1/hyperliquid/telegram', { enabled: true }, tok)).status, 404);
  assert.equal((await call('PUT', '/v1/hyperliquid/telegram', { enabled: true }, tok)).status, 401, 'it can\'t switch on its own trading');
  const site = require('../src/auth/siwe').issueToken(acct);
  assert.equal((await call('GET', '/v1/tg/home', null, site)).status, 403, 'a site session isn\'t a Telegram one');

  // Home: automatic trading off, the positions with their source, no alerts yet.
  let h = await call('GET', '/v1/tg/home', null, tok);
  assert.equal(h.status, 200, JSON.stringify(h.body));
  assert.equal(h.body.perps.grant, null);
  assert.equal(h.body.perps.positions[0].coin, 'BTC');
  assert.equal(h.body.perps.source, hl.SOURCE);
  assert.deepEqual(h.body.alerts, []);
  assert.match(h.body.perps.enforced_by_rektbull, /not onchain/);

  // Opening needs "Trade from Telegram", switched on from the site; then automatic trading's own checks.
  const LONG = { coin: 'BTC', side: 'long', size_usd: 50, leverage: 2, stop_loss_pct: 5 };
  assert.equal((await call('POST', '/v1/tg/perps/open', LONG, tok)).body.error, 'telegram_trading_off');
  require('../src/hyperliquid/agentKeys').setClientForTests(fakeKms());
  t.after(() => require('../src/hyperliquid/agentKeys').setClientForTests(null));
  agent = (await grantRow(db, { id: acct.id, wallet }, { user })).address;
  await require('../src/telegram/perps').setEnabled({ id: acct.id, wallet }, true);
  const opened = await call('POST', '/v1/tg/perps/open', LONG, tok);
  assert.equal(opened.status, 201, JSON.stringify(opened.body));
  assert.deepEqual([opened.body.intent.source, opened.body.intent.side, opened.body.intent.size_usd, opened.body.intent.leverage], ['user', 'long', 50, 2]);
  const { rows: [intent] } = await db.query('SELECT notify_chat, reason FROM hl_auto_intents WHERE id = $1', [opened.body.intent.id]);
  assert.deepEqual([intent.notify_chat, intent.reason], [String(USER.id), 'From the Telegram app'], 'the result goes to the chat');
  assert.equal((await call('POST', '/v1/tg/perps/open', { ...LONG, size_usd: 300 }, tok)).body.error, 'over_trade_limit', 'the same limits');
  assert.equal((await call('POST', '/v1/tg/perps/open', { ...LONG, side: 'close' }, tok)).status, 400);

  // A visit records where the user is; region lists apply from the user's own device.
  const env = require('../src/config/env');
  const hdr = env.geoCountryHeader;
  env.geoCountryHeader = 'X-Test-Country';
  t.after(() => { env.geoCountryHeader = hdr; });
  await regions.set('hyperliquid_auto', ['US'], { wallet: '0xadmin', reason: 'test' });
  h = await call('GET', '/v1/tg/home', null, tok, { 'x-test-country': 'DE' });
  assert.equal(h.body.perps.grant.country, 'DE');
  const us = await call('POST', '/v1/tg/perps/open', LONG, tok, { 'x-test-country': 'US' });
  assert.equal(us.status, 451); assert.match(us.body.message, /isn't offered in your country \(US\)/);
  const out = await call('POST', '/v1/tg/perps/close', { coin: 'BTC' }, tok, { 'x-test-country': 'US' });
  assert.equal(out.status, 201, 'closing is never held back'); assert.equal(out.body.intent.side, 'close');
  // The Telegram list (none by default) can block the Mini App itself.
  await regions.set('telegram', ['KP'], { wallet: '0xadmin', reason: 'test' });
  assert.equal((await call('POST', '/v1/tg/session', { init_data: launch }, null, { 'x-test-country': 'KP' })).status, 451);
  assert.equal((await call('POST', '/v1/tg/session', { init_data: launch }, null, { 'x-test-country': 'DE' })).status, 200);

  // Alerts, with a copy's link for the user's own wallet app.
  await db.query(`INSERT INTO monitor_alerts (account_id, wallet, kind, severity, title, detail, dedupe_key) VALUES ($1, $2, 'wallet_trade', 'medium', 'Smart money bought MEME on Base: copy it for $25?', $3, 'x1')`,
    [acct.id, wallet, JSON.stringify({ link: '/trade?chain=base&token=0xabc&side=buy&amount=25#trade-card', copy: { usd: 25, stop_pct: 30, take_pct: null, sell_with: true } })]);
  h = await call('GET', '/v1/tg/home', null, tok, { 'x-test-country': 'DE' });
  assert.deepEqual([h.body.alerts[0].copy.usd, h.body.alerts[0].link.startsWith('/trade?')], [25, true]);

  // Unlinking (or /stop in Telegram) ends the Mini App's token at once.
  await db.query(`UPDATE alert_channels SET disabled_at = now() WHERE account_id = $1`, [acct.id]);
  assert.equal((await call('GET', '/v1/tg/home', null, tok, { 'x-test-country': 'DE' })).body.error, 'unlinked');

  // The page: Telegram's script, and shown inside Telegram's web clients.
  const page = await fetch(base + '/tg');
  const csp = page.headers.get('content-security-policy');
  assert.match(csp, /script-src 'self' https:\/\/telegram\.org/);
  assert.match(csp, /frame-ancestors 'self' https:\/\/web\.telegram\.org/);
  assert.equal(page.headers.get('x-frame-options'), null);
  assert.match(await page.text(), /telegram-web-app\.js\?65/);
  assert.match((await fetch(base + '/trade')).headers.get('x-frame-options') || '', /SAMEORIGIN/i, 'other pages still can\'t be framed');
});
