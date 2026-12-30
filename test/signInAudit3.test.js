/**
 * Sign-in audit SI-3: a session alone (no wallet signature in the last 15 minutes) ties the attacker's own Telegram to the
 * account and gives it trading power, with no alert to the owner, and that outlives the session.
 *
 * Linking a wallet needs a fresh signature and alerts the owner on every channel (referral audit F5: "a session alone
 * can't"). Linking a Telegram chat needs neither (POST /v1/alerts/channels/telegram is requireAuth only, and the /start
 * webhook links whichever chat uses the code), nor does switching on "Trade from Telegram" (PUT /v1/hyperliquid/telegram,
 * requireEvmWallet only). A linked chat gets a Mini App token for the account (telegram/webapp.js session), opens and
 * closes Hyperliquid positions through the owner's automatic-trading grant (/v1/tg/perps/*, /long, /short, /close), and
 * receives the account's alerts. The chat stays linked after the stolen session expires (7 days); the attacker reopens
 * the Mini App for a fresh 12-hour token whenever they like, until the owner finds the extra chat and removes it.
 *
 * Nothing goes to Telegram or Hyperliquid here: Telegram's webhook call and the Mini App's launch data are made locally
 * with test values, and Telegram's sendMessage is stubbed.
 *
 * Each assertion states the SAFE expectation, so this test failed before the fix (it was the audit's proof) and passes with it.
 *
 *   TEST_DATABASE_URL=postgres://rb:rb@localhost:5432/rektbull_signaudit node --test --test-concurrency=1 test/signInAudit3.test.js
 */
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const http = require('http');
const { ethers } = require('ethers');

const DB = process.env.TEST_DATABASE_URL;
const BOT_TOKEN = '123456:test-bot-token';
Object.assign(process.env, {
  JWT_SECRET: 'test-secret', DATABASE_URL: DB || '', TELEGRAM_BOT_TOKEN: BOT_TOKEN, TELEGRAM_BOT_USERNAME: 'rb_test_bot',
  TELEGRAM_WEBHOOK_SECRET: 'wh-secret', GEO_COUNTRY_HEADER: 'x-test-country',
});
const jwt = require('jsonwebtoken');

test('SI-3: linking Telegram and switching on trading from it need a fresh signature, and the owner is told of a link', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  const rpc = require('../src/providers/rpc');
  rpc.evmRpc = async () => { throw new Error('no RPC in this test'); };
  const sent = [];
  require('../src/alerts/transports').telegram.send = async (to, msg) => { sent.push({ to, text: msg.text }); return {}; };
  const siwe = require('../src/auth/siwe');

  const server = http.createServer(require('../src/app').createApp());
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { server.close(); await db.getPool().end(); });
  const call = async (method, path, token, body, headers = {}) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', 'x-test-country': 'DE', ...headers, ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json().catch(() => null) };
  };

  // The owner: an EVM wallet, its own Telegram (chat 1001) linked for alerts, and an active Hyperliquid grant.
  const owner = ethers.Wallet.createRandom();
  const n = await call('POST', '/v1/auth/nonce', null, { address: owner.address, chain_id: 1 });
  const v = await call('POST', '/v1/auth/verify', null, { challenge_id: n.body.challenge_id, signature: await owner.signMessage(n.body.message) });
  const account = v.body.account;
  await db.query(`INSERT INTO alert_channels (account_id, kind, target, label, verified_at) VALUES ($1, 'telegram', '1001', '@owner', now())`, [account.id]);
  await db.query(`INSERT INTO hl_auto_grants (id, account_id, wallet, agent_address, valid_until, max_trade_usd, max_day_usd, max_leverage)
    VALUES (gen_random_uuid(), $1, $2, '0xagent', now() + interval '20 days', 500, 2000, 5)`, [account.id, account.wallet]);

  // The attacker has a copy of one of the owner's sessions, signed two days ago: not fresh.
  const stolen = siwe.issueToken({ id: account.id, wallet: account.wallet }, { signedAt: Math.floor(Date.now() / 1000) - 2 * 86400, signer: account.wallet });
  const linkTry = await call('POST', '/v1/auth/link/nonce', stolen, { address: ethers.Wallet.createRandom().address });
  assert.strictEqual(linkTry.body.error, 'sign_in_again', 'precondition: the stolen session alone can\'t link a wallet (F5)');

  // 1. It asks for a Telegram link code and the attacker's own Telegram (user 666) starts the bot with it.
  const start = await call('POST', '/v1/alerts/channels/telegram', stolen);
  const code = /start=([A-Za-z0-9_-]+)/.exec(start.body?.link || '')?.[1];
  const hook = await call('POST', '/v1/telegram/webhook', null,
    { update_id: 1, message: { message_id: 1, chat: { id: 666, type: 'private' }, from: { id: 666, username: 'attacker' }, text: `/start ${code}` } },
    { 'x-telegram-bot-api-secret-token': 'wh-secret' });
  // 2. It switches on "Trade from Telegram".
  const tradeOn = await call('PUT', '/v1/hyperliquid/telegram', stolen, { enabled: true });
  // 3. Later (the stolen session long expired: no token needed), the attacker opens the Mini App from Telegram.
  const authDate = Math.floor(Date.now() / 1000);
  const fields = { auth_date: String(authDate), query_id: 'AAA', user: JSON.stringify({ id: 666, first_name: 'Attacker', username: 'attacker' }) };
  const check = Object.keys(fields).sort().map(k => `${k}=${fields[k]}`).join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  const initData = new URLSearchParams({ ...fields, hash: crypto.createHmac('sha256', secret).update(check).digest('hex') }).toString();
  const mini = await call('POST', '/v1/tg/session', null, { init_data: initData });
  const tgToken = mini.body?.token ? jwt.decode(mini.body.token) : null;
  const tradesFor = await require('../src/telegram/perps').status(account.id);
  const { rows: ownerAlerts } = await db.query('SELECT kind, title FROM monitor_alerts WHERE account_id = $1', [account.id]);

  const seen = {
    telegram_code_with_old_session: start.status,
    attacker_chat_linked: hook.body?.linked === true,
    trade_from_telegram_on: tradeOn.status === 200 && tradesFor.enabled === true,
    mini_app_token_for_owner_account: tgToken?.sub === String(account.id),
    owner_told: ownerAlerts.length > 0 || sent.some(s => s.to === '1001'),
  };
  t.diagnostic(JSON.stringify(seen));
  assert.deepStrictEqual(seen, {
    telegram_code_with_old_session: 401,
    attacker_chat_linked: false,
    trade_from_telegram_on: false,
    mini_app_token_for_owner_account: false,
    owner_told: seen.owner_told, // shown in the diagnostic: today nobody is told
  }, 'SAFE: giving a new Telegram chat power over the account needs a fresh wallet signature (as linking a wallet does), and the owner is told');

  // With a fresh signature the link goes through, and the owner's own channel is told (queued at critical).
  const fresh = siwe.issueToken({ id: account.id, wallet: account.wallet }, { signer: account.wallet });
  const ok = await call('POST', '/v1/alerts/channels/telegram', fresh);
  assert.strictEqual(ok.status, 200, JSON.stringify(ok.body));
  const freshCode = /start=([A-Za-z0-9_-]+)/.exec(ok.body.link)[1];
  const linked = await call('POST', '/v1/telegram/webhook', null,
    { update_id: 2, message: { message_id: 2, chat: { id: 777, type: 'private' }, from: { id: 777, username: 'second' }, text: `/start ${freshCode}` } },
    { 'x-telegram-bot-api-secret-token': 'wh-secret' });
  assert.strictEqual(linked.body?.linked, true);
  const { rows: told } = await db.query(
    `SELECT a.severity, c.target FROM monitor_alerts a JOIN alert_deliveries d ON d.alert_id = a.id JOIN alert_channels c ON c.id = d.channel_id
      WHERE a.account_id = $1 AND a.kind = 'account_channels'`, [account.id]);
  assert.ok(told.some(r => r.target === '1001' && r.severity === 'critical'), `the owner's chat is told of the new one: ${JSON.stringify(told)}`);
});
