/**
 * Web audit 2 (30 December 2026), against Postgres (TEST_DATABASE_URL). Each case failed before its fix.
 *
 *   WA-1: a copied (old) session linked the thief's own Telegram and switched on "Trade from Telegram", which outlived
 *         the session (the Mini App's fresh tokens, the bot's /long /short /close). Linking an alert channel and
 *         switching on Telegram trading now need a signature from the last 15 minutes; a new channel tells the owner;
 *         only the chats linked when trading was switched on trade.
 *   WA-2: a push subscription could name any https host. Only the browsers' push services now.
 *   WA-3: a confirmed claim could be confirmed again from other transactions, and marked failed.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { ethers } = require('ethers');

const DB = process.env.TEST_DATABASE_URL;
const BOT = '123456:TEST-bot-token';
const vapid = require('web-push').generateVAPIDKeys();
Object.assign(process.env, {
  VAPID_PUBLIC_KEY: vapid.publicKey, VAPID_PRIVATE_KEY: vapid.privateKey,
  JWT_SECRET: 'test-secret', PUBLIC_URL: 'https://rektbull.test', DATABASE_URL: DB || '',
  TELEGRAM_BOT_TOKEN: BOT, TELEGRAM_BOT_USERNAME: 'rektbull_test_bot', TELEGRAM_WEBHOOK_SECRET: 'hook-secret',
  HL_ENABLED: 'true', HL_NETWORK: 'testnet', HL_AUTO_ENABLED: 'true',
});

function initData(fields) {
  const p = new URLSearchParams(fields);
  const check = [...p.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(BOT).digest();
  p.set('hash', crypto.createHmac('sha256', secret).update(check).digest('hex'));
  return p.toString();
}

test('WA-2: a push subscription names only a browser\'s own push service', () => {
  const { pushService } = require('../src/alerts/channels');
  for (const ok of ['https://fcm.googleapis.com/fcm/send/abc', 'https://updates.push.services.mozilla.com/wpush/v2/x', 'https://web.push.apple.com/QX', 'https://wns2-par02p.notify.windows.com/w/?token=x']) assert.ok(pushService(ok), ok);
  for (const bad of ['https://attacker.example/hook', 'http://fcm.googleapis.com/fcm/send/abc', 'https://fcm.googleapis.com.attacker.example/x', 'https://evilnotify.windows.com/x',
    'https://notify.windows.com.attacker.example/x', 'https://user:pw@fcm.googleapis.com/x', 'https://fcm.googleapis.com:8443/x', 'not a url', '', null]) assert.equal(pushService(bad), false, String(bad));
});

test('web audit 2 against Postgres', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  t.after(() => db.getPool().end());
  require('../src/admin/settings').reset();
  const regions = require('../src/compliance/regions');
  for (const v of ['hyperliquid', 'hyperliquid_auto', 'telegram']) await regions.set(v, [], { wallet: '0xtest', reason: 'tests run from no country' });
  require('../src/alerts/transports').telegram.send = async () => {};
  require('../src/providers/telegramBot').send = async () => ({ message_id: 1 });
  const channels = require('../src/alerts/channels');
  const siwe = require('../src/auth/siwe');
  const tgPerps = require('../src/telegram/perps');

  const server = require('../src/app').createApp().listen(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, p, body, token) => {
    const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const hook = (chat, text) => channels.telegramUpdate({ 'x-telegram-bot-api-secret-token': 'hook-secret' },
    { message: { message_id: 1, chat: { id: chat, type: 'private' }, from: { id: chat, username: `u${chat}` }, text } });
  const link = async (token, chat) => {
    const r = await call('POST', '/v1/alerts/channels/telegram', null, token);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    await hook(chat, `/start ${new URL(r.body.link).searchParams.get('start')}`);
  };
  const miniApp = async chat => (await call('POST', '/v1/tg/session', { init_data: initData({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: chat, first_name: 'T' }) }) })).body;
  const alertsOf = async id => (await db.query(`SELECT kind, title, detail FROM monitor_alerts WHERE account_id = $1 ORDER BY id`, [id])).rows;

  // An EVM account with Hyperliquid automatic trading approved (its wallet signed that earlier).
  const wallet = ethers.Wallet.createRandom().address.toLowerCase();
  const { rows: [me] } = await db.query('INSERT INTO accounts (wallet) VALUES ($1) RETURNING *', [wallet]);
  await db.query(
    `INSERT INTO hl_auto_grants (id, account_id, wallet, agent_address, valid_until, max_trade_usd, max_day_usd, max_leverage)
     VALUES ($1, $2, $3, $4, now() + interval '20 days', 200, 500, 5)`, [crypto.randomUUID(), me.id, wallet, '0x' + 'a9'.repeat(20)]);
  const fresh = () => siwe.issueToken(me);
  const old = siwe.issueToken(me, { signedAt: Math.floor(Date.now() / 1000) - 2 * 86400 });

  await t.test('WA-1: an old session links no channel and switches on no Telegram trading', async () => {
    for (const [p, body] of [['/v1/alerts/channels/telegram', null], ['/v1/alerts/channels/email', { email: 'x@example.com' }],
      ['/v1/alerts/channels/push', { subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/a', keys: { p256dh: 'k', auth: 'a' } } }]]) {
      const r = await call('POST', p, body, old);
      assert.equal(r.status, 401, `${p}: ${JSON.stringify(r.body)}`);
      assert.equal(r.body.error, 'sign_in_again');
    }
    assert.equal((await db.query('SELECT count(*)::int AS n FROM alert_link_codes')).rows[0].n, 0);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM alert_channels')).rows[0].n, 0);
  });

  await t.test('WA-1: a chat linked with a fresh session tells the owner; switching on needs a fresh session, switching off never', async () => {
    await link(fresh(), 1111);
    const [a] = await alertsOf(me.id);
    assert.equal(a.kind, 'account_channels');
    assert.match(a.detail.reasons[0].text, /@u1111 \(chat 1111\) now gets your RektBull alerts/);
    assert.match(a.detail.reasons[0].text, /trades only once you switch on "Trade from Telegram" again/);

    const r = await call('PUT', '/v1/hyperliquid/telegram', { enabled: true }, old);
    assert.equal(r.status, 401);
    assert.equal(r.body.error, 'sign_in_again');
    const on = await call('PUT', '/v1/hyperliquid/telegram', { enabled: true }, fresh());
    assert.equal(on.status, 200, JSON.stringify(on.body));
    assert.equal(on.body.enabled, true);
    assert.deepEqual(on.body.chats, [{ label: '@u1111', trades: true }]);
    const off = await call('PUT', '/v1/hyperliquid/telegram', { enabled: false }, old);
    assert.equal(off.status, 200);
    assert.equal(off.body.enabled, false);
  });

  await t.test('WA-1: a chat linked after Telegram trading was switched on gets alerts, and trades only once it\'s switched on again', async () => {
    assert.equal((await call('PUT', '/v1/hyperliquid/telegram', { enabled: true }, fresh())).status, 200);
    await link(fresh(), 2222);
    assert.match((await alertsOf(me.id)).at(-1).detail.reasons[0].text, /@u2222 \(chat 2222\) now gets/, 'the second chat tells the owner too');

    const st = await tgPerps.status(me.id);
    assert.deepEqual(st.chats, [{ label: '@u1111', trades: true }, { label: '@u2222', trades: false }]);
    assert.equal((await tgPerps.status(me.id, '2222')).enabled, false);
    assert.equal((await tgPerps.status(me.id, '1111')).enabled, true);

    // The bot: the new chat's commands don't trade.
    const said = [];
    require('../src/providers/telegramBot').send = async (chat, text) => { said.push({ chat, text }); return { message_id: 1 }; };
    await hook(2222, '/perps');
    assert.match(said.at(-1).text, /Trading from Telegram is off for this chat/);
    // The Mini App: the new chat's token opens nothing.
    const s = await miniApp(2222);
    assert.ok(s.token, 'a linked chat still opens the Mini App (alerts, positions)');
    const open = await call('POST', '/v1/tg/perps/open', { coin: 'BTC', side: 'long', size_usd: 20, leverage: 2 }, s.token);
    assert.equal(open.status, 409);
    assert.equal(open.body.error, 'telegram_trading_off');
    assert.equal((await call('GET', '/v1/tg/home', null, s.token)).body?.trading?.enabled, false);

    // Switched on again (fresh): both trade.
    const again = await call('PUT', '/v1/hyperliquid/telegram', { enabled: true }, fresh());
    assert.deepEqual(again.body.chats, [{ label: '@u1111', trades: true }, { label: '@u2222', trades: true }]);
    assert.equal((await tgPerps.status(me.id, '2222')).enabled, true);
  });

  await t.test('WA-1: a chat removed or stopped, then linked again, trades only once it\'s switched on again', async () => {
    // Both chats trade (the test above). One is removed, the other turned off with /stop; both are linked again.
    const { rows: [c2] } = await db.query(`SELECT id FROM alert_channels WHERE account_id = $1 AND target = '2222'`, [me.id]);
    await channels.remove(me.id, c2.id);
    await hook(1111, '/stop');
    await link(fresh(), 2222);
    await link(fresh(), 1111);
    assert.deepEqual((await tgPerps.status(me.id)).chats, [{ label: '@u1111', trades: false }, { label: '@u2222', trades: false }]);
    for (const chat of ['1111', '2222']) assert.equal((await tgPerps.status(me.id, chat)).enabled, false, chat);
    const said = [];
    require('../src/providers/telegramBot').send = async (chat, text) => { said.push({ chat, text }); return { message_id: 1 }; };
    await hook(1111, '/perps');
    assert.match(said.at(-1).text, /Trading from Telegram is off for this chat/);
    const again = await call('PUT', '/v1/hyperliquid/telegram', { enabled: true }, fresh());
    assert.deepEqual(again.body.chats, [{ label: '@u1111', trades: true }, { label: '@u2222', trades: true }]);
  });

  await t.test('WA-1: a channel set to critical alerts only is told of a new channel too; ordinary alerts keep its setting', async () => {
    await db.query(`UPDATE alert_channels SET min_severity = 'critical' WHERE account_id = $1`, [me.id]);
    await db.query('DELETE FROM alert_deliveries');
    await link(fresh(), 3333);
    const { rows: [n] } = await db.query(`SELECT id FROM monitor_alerts WHERE account_id = $1 AND kind = 'account_channels' ORDER BY id DESC LIMIT 1`, [me.id]);
    const to = (await db.query(`SELECT c.target FROM alert_deliveries d JOIN alert_channels c ON c.id = d.channel_id WHERE d.alert_id = $1 ORDER BY c.target`, [n.id])).rows.map(r => r.target);
    assert.deepEqual(to, ['1111', '2222', '3333']);
    const { rows: [h] } = await db.query(
      `INSERT INTO monitor_alerts (account_id, wallet, kind, severity, title, dedupe_key) VALUES ($1, $2, 'test', 'high', 'High', 'wa1-high') RETURNING id`, [me.id, wallet]);
    assert.equal(await require('../src/alerts/dispatch').enqueue([h.id]), 1, 'a high alert goes only to the new chat, still at its default');
  });

  await t.test('WA-2: a fresh session adds only a browser push service, and the owner is told', async () => {
    const keys = { p256dh: 'k', auth: 'a' };
    const bad = await call('POST', '/v1/alerts/channels/push', { subscription: { endpoint: 'https://attacker.example/hook', keys } }, fresh());
    assert.equal(bad.status, 400);
    const ok = await call('POST', '/v1/alerts/channels/push', { subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/z', keys }, label: 'This browser' }, fresh());
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const told = (await alertsOf(me.id)).at(-1);
    assert.equal(told.kind, 'account_channels');
    assert.match(told.title, /An alert channel was added/);
    assert.match(told.detail.reasons[0].text, /^Browser notifications \(This browser\) now gets your RektBull alerts/);
  });

  await t.test('WA-3: a confirmed claim isn\'t read again from other transactions', async () => {
    const rpc = require('../src/providers/rpc');
    const real = rpc.evmRpc;
    t.after(() => { rpc.evmRpc = real; });
    const token = '0x' + '11'.repeat(20); const distributor = '0x' + '22'.repeat(20); const claimer = '0x' + '33'.repeat(20);
    const id = crypto.randomUUID();
    await db.query(`INSERT INTO claims (id, wallet, chain, chain_id, items, fee_bps) VALUES ($1, $2, 'base', 8453, $3, 300)`,
      [id, claimer, JSON.stringify([{ token, contract: distributor }])]);
    const pad = a => '0x' + a.slice(2).padStart(64, '0');
    const T = ethers.id('Transfer(address,address,uint256)');
    const good = '0x' + 'aa'.repeat(32); const other = '0x' + 'bb'.repeat(32);
    rpc.evmRpc = async (_c, _m, [h]) => (h === good
      ? { status: '0x1', logs: [{ address: token, topics: [T, pad(distributor), pad(claimer)], data: '0x' + (5n).toString(16).padStart(64, '0') }] }
      : { status: '0x1', logs: [] });
    const first = await call('POST', `/v1/claims/${id}/confirm`, { tx_hashes: [good] });
    assert.equal(first.body.status, 'confirmed', JSON.stringify(first.body));
    const again = await call('POST', `/v1/claims/${id}/confirm`, { tx_hashes: [other] });
    assert.equal(again.body.status, 'confirmed', JSON.stringify(again.body));
    const { rows: [c] } = await db.query('SELECT status, tx_hashes FROM claims WHERE id = $1', [id]);
    assert.deepEqual([c.status, c.tx_hashes], ['confirmed', [good]]);
  });
});
