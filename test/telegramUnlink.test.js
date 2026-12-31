/**
 * Sign-in audit follow-up (security review of #269): a Telegram chat linked from a session, and "Trade from Telegram"
 * switched on from one, outlived an unlink of the wallet that signed that session in. Unlinking a wallet ends the
 * sessions it signed in (SI-1), but a chat its session linked kept the account's alerts, its Mini App and, with the
 * switch on, Hyperliquid trading through the owner's grant.
 *
 * Now the chat is recorded as linked by the session's wallet (alert_link_codes.signer, alert_channels.linked_by), and
 * the switch as switched on by it (telegram_trading.switched_on_by). Unlinking that wallet, either kind, names them
 * first (409 ends_automatic) and then turns them off in the unlink's transaction; what the other wallet set up stays.
 *
 * Nothing goes to Telegram or Hyperliquid here: Telegram's webhook call and the Mini App's launch data are made locally
 * with test values, and Telegram's sendMessage is stubbed.
 *
 *   TEST_DATABASE_URL=postgres://rb:rb@localhost:5432/rektbull_signaudit node --test --test-concurrency=1 test/telegramUnlink.test.js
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

test('unlinking a wallet turns off the Telegram chats and "Trade from Telegram" its sessions set up', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  require('../src/providers/rpc').evmRpc = async () => { throw new Error('no RPC in this test'); };
  require('../src/alerts/transports').telegram.send = async () => ({});
  const siwe = require('../src/auth/siwe');

  const server = http.createServer(require('../src/app').createApp());
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { server.close(); await db.getPool().end(); });
  const call = async (method, path, token, body, headers = {}) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', 'x-test-country': 'DE', ...headers, ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const linkChat = async (token, chatId, username) => {
    const start = await call('POST', '/v1/alerts/channels/telegram', token);
    assert.strictEqual(start.status, 200, JSON.stringify(start.body));
    const code = /start=([A-Za-z0-9_-]+)/.exec(start.body.link)[1];
    const hook = await call('POST', '/v1/telegram/webhook', null,
      { update_id: chatId, message: { message_id: 1, chat: { id: chatId, type: 'private' }, from: { id: chatId, username }, text: `/start ${code}` } },
      { 'x-telegram-bot-api-secret-token': 'wh-secret' });
    assert.strictEqual(hook.body?.linked, true, JSON.stringify(hook.body));
  };
  const miniApp = async userId => {
    const fields = { auth_date: String(Math.floor(Date.now() / 1000)), query_id: 'AAA', user: JSON.stringify({ id: userId, first_name: 'T' }) };
    const check = Object.keys(fields).sort().map(k => `${k}=${fields[k]}`).join('\n');
    const secret = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
    return (await call('POST', '/v1/tg/session', null, { init_data: new URLSearchParams({ ...fields, hash: crypto.createHmac('sha256', secret).update(check).digest('hex') }).toString() })).body;
  };
  const chat = async target => (await db.query(`SELECT linked_by, disabled_at, disabled_reason FROM alert_channels WHERE kind = 'telegram' AND target = $1`, [target])).rows[0];
  const trading = async id => (await db.query('SELECT enabled, switched_on_by FROM telegram_trading WHERE account_id = $1', [id])).rows[0];

  // The owner: an EVM wallet, and a Solana wallet whose key leaked. Both sessions are fresh (signed in just now).
  const owner = ethers.Wallet.createRandom();
  const SOL = 'Leak' + '1'.repeat(40);
  const { rows: [a] } = await db.query('INSERT INTO accounts (wallet, solana_wallet) VALUES ($1, $2) RETURNING id, wallet, solana_wallet', [owner.address.toLowerCase(), SOL]);
  await db.query(`INSERT INTO hl_auto_grants (id, account_id, wallet, agent_address, valid_until, max_trade_usd, max_day_usd, max_leverage)
    VALUES (gen_random_uuid(), $1, $2, '0xagent', now() + interval '20 days', 500, 2000, 5)`, [a.id, a.wallet]);
  const evmSession = siwe.issueToken(a, { signer: owner.address }); // as signed: checksummed
  const leaked = siwe.issueToken(a, { signer: SOL });

  // The owner links their own chat (1001) from the EVM wallet's session; the leaked key's session links the attacker's
  // chat (666) and switches on "Trade from Telegram".
  await linkChat(evmSession, 1001, 'owner');
  await linkChat(leaked, 666, 'attacker');
  // And keeps a code in reserve, to link a chat after the unlink (#276 review).
  const spare = await call('POST', '/v1/alerts/channels/telegram', leaked);
  assert.strictEqual(spare.status, 200, JSON.stringify(spare.body));
  const spareCode = /start=([A-Za-z0-9_-]+)/.exec(spare.body.link)[1];
  const on = await call('PUT', '/v1/hyperliquid/telegram', leaked, { enabled: true });
  assert.strictEqual(on.status, 200, JSON.stringify(on.body));
  assert.deepStrictEqual([(await chat('1001')).linked_by, (await chat('666')).linked_by, (await trading(a.id)).switched_on_by], [owner.address, SOL, SOL], 'each is recorded with the wallet whose session did it');
  assert.strictEqual((await miniApp(666)).linked, true, 'precondition: the attacker\'s chat opens the Mini App');

  // The owner unlinks the leaked wallet from the EVM wallet's session: asked first, naming the chat and the switch.
  const asked = await call('POST', '/v1/auth/unlink', evmSession, { kind: 'solana' });
  assert.strictEqual(asked.status, 409, JSON.stringify(asked.body));
  assert.strictEqual(asked.body.code, 'ends_automatic');
  assert.deepStrictEqual(asked.body.ends, ['alerts and the Mini App in the Telegram chat it linked (@attacker)', '"Trade from Telegram", which it switched on']);
  assert.doesNotMatch(asked.body.message, /stop each one on its page/, 'no venue keys to remove for these');
  assert.strictEqual((await db.query('SELECT solana_wallet FROM accounts WHERE id = $1', [a.id])).rows[0].solana_wallet, SOL, 'nothing unlinked before the answer');
  assert.strictEqual((await chat('666')).disabled_at, null, 'nothing turned off before the answer');
  // A stale answer (a list that has changed since) is asked again.
  const stale = await call('POST', '/v1/auth/unlink', evmSession, { kind: 'solana', confirm_ends: { ...asked.body.confirm, ends: asked.body.confirm.ends.slice(1) } });
  assert.strictEqual(stale.body?.code, 'ends_automatic');

  const done = await call('POST', '/v1/auth/unlink', evmSession, { kind: 'solana', confirm_ends: asked.body.confirm });
  assert.strictEqual(done.status, 200, JSON.stringify(done.body));
  assert.deepStrictEqual(done.body.ended, { telegram_chats: 1, telegram_trading: true });
  const gone = await chat('666');
  assert.ok(gone.disabled_at, 'the attacker\'s chat is turned off');
  assert.match(gone.disabled_reason, /wallet that linked it was unlinked/);
  assert.strictEqual((await chat('1001')).disabled_at, null, 'the chat the remaining wallet linked stays');
  assert.deepStrictEqual(await trading(a.id), { enabled: false, switched_on_by: null }, '"Trade from Telegram" is off');
  assert.strictEqual((await miniApp(666)).linked, false, 'the attacker\'s chat no longer opens the Mini App');
  assert.strictEqual((await miniApp(1001)).linked, true, 'the owner\'s does');
  assert.strictEqual((await call('GET', '/v1/alerts/channels', leaked)).status, 401, 'and the leaked key\'s session is signed out (SI-1)');

  // #276 review: what the leaked key's session had under way doesn't outlive the unlink. Its spare code links nothing,
  const late = await call('POST', '/v1/telegram/webhook', null,
    { update_id: 777, message: { message_id: 1, chat: { id: 777, type: 'private' }, from: { id: 777, username: 'attacker2' }, text: `/start ${spareCode}` } },
    { 'x-telegram-bot-api-secret-token': 'wh-secret' });
  assert.strictEqual(late.body?.linked, false, JSON.stringify(late.body));
  assert.strictEqual(await chat('777'), undefined, 'no chat is linked from a code its unlinked wallet asked for');
  assert.strictEqual((await miniApp(777)).linked, false);
  // and an enable that passed the sign-in check before the unlink, then wrote after it, is refused: the switch stays off.
  const tg = require('../src/telegram/perps');
  await assert.rejects(tg.setEnabled({ id: a.id, wallet: a.wallet, sw: SOL }, true), /no longer linked/);
  assert.deepStrictEqual(await trading(a.id), { enabled: false, switched_on_by: null }, 'still off after the late enable');
  // The remaining wallet's session can still switch it on.
  assert.strictEqual((await tg.setEnabled({ id: a.id, wallet: a.wallet, sw: owner.address }, true)).enabled, true);
  await tg.setEnabled({ id: a.id, wallet: a.wallet, sw: owner.address }, false);

  // The other way round: an EVM wallet's chat ends with it, matched whatever the address's case.
  const SOL2 = 'Keep' + '2'.repeat(40);
  await db.query('UPDATE accounts SET solana_wallet = $2 WHERE id = $1', [a.id, SOL2]);
  await db.query(`UPDATE hl_auto_grants SET status = 'revoked' WHERE account_id = $1`, [a.id]); // nothing else ends with it
  const solSession = siwe.issueToken({ ...a, solana_wallet: SOL2 }, { signer: SOL2 });
  const evmAsked = await call('POST', '/v1/auth/unlink', solSession, { kind: 'evm' });
  assert.deepStrictEqual(evmAsked.body?.ends, ['alerts and the Mini App in the Telegram chat it linked (@owner)']);
  const evmDone = await call('POST', '/v1/auth/unlink', solSession, { kind: 'evm', confirm_ends: evmAsked.body.confirm });
  assert.strictEqual(evmDone.status, 200, JSON.stringify(evmDone.body));
  assert.deepStrictEqual(evmDone.body.ended, { telegram_chats: 1, telegram_trading: false });
  assert.ok((await chat('1001')).disabled_at, 'the EVM wallet\'s chat is turned off');

  // A link code needs a session that names its wallet: there's no chat with no linker to leave behind.
  await assert.rejects(require('../src/alerts/channels').startTelegram(a.id, null), /Sign in with your wallet/);
});
