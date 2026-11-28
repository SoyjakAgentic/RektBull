/**
 * The Telegram Mini App in a real Chromium as an iPhone. Telegram's script is stood in for by one giving the
 * page signed launch data (as Telegram would) and recording what the page asks of Telegram. Needs a database:
 *
 *   TEST_DATABASE_URL=postgres://… node test/browser/telegramApp.js [screenshot.png]
 *
 * Not part of `npm test` (it needs a browser). Exits non-zero on failure.
 */
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { ethers } = require('ethers');

const DB = process.env.TEST_DATABASE_URL;
if (!DB) { console.error('set TEST_DATABASE_URL'); process.exit(1); }
const BOT = '123456:TEST-bot-token';
const agentKey = ethers.Wallet.createRandom();
Object.assign(process.env, {
  DATABASE_URL: DB, JWT_SECRET: 'test', NEW_WALLET_CHECK_CHAINS: '', TELEGRAM_BOT_TOKEN: BOT,
  HL_ENABLED: 'true', HL_NETWORK: 'testnet', HL_AUTO_ENABLED: 'true', HL_AGENT_ADDRESS: agentKey.address, HL_BUILDER_ADDRESS: '0x' + 'b1'.repeat(20), HL_BUILDER_FEE_TENTHS_BPS: '10',
});
const USER = { id: 777000222, first_name: 'Ada', username: 'ada' };
function initData(fields) {
  const p = new URLSearchParams(fields);
  const check = [...p.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(BOT).digest();
  p.set('hash', crypto.createHmac('sha256', secret).update(check).digest('hex'));
  return p.toString();
}

(async () => {
  const db = require('../../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../../src/config/migrate').migrate();
  require('../../src/providers/llama').protocols = async () => [];
  const regions = require('../../src/compliance/regions');
  for (const v of ['hyperliquid', 'hyperliquid_auto']) await regions.set(v, [], { wallet: '0xtest', reason: 'tests run from no country' });
  const fixture = name => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'hyperliquid', `${name}.json`), 'utf8'));
  const hl = require('../../src/providers/hyperliquid');
  hl.setTransport(async (p, body) => (p === '/exchange' ? { status: 'ok', response: { type: 'default' } } : {
    metaAndAssetCtxs: fixture('metaAndAssetCtxs'), frontendOpenOrders: [], extraAgents: [], maxBuilderFee: 10,
    clearinghouseState: { marginSummary: { accountValue: '1000', totalMarginUsed: '33', totalNtlPos: '65' }, withdrawable: '900', time: Date.now(),
      assetPositions: [{ type: 'oneWay', position: { coin: 'BTC', szi: '0.001', entryPx: '65000', positionValue: '65.4', unrealizedPnl: '0.4', liquidationPx: '33000', marginUsed: '33', leverage: { type: 'isolated', value: 2 }, maxLeverage: 40, cumFunding: { sinceOpen: '0' } } }] },
  }[body.type]));
  const wallet = ethers.Wallet.createRandom().address.toLowerCase();
  const { rows: [acct] } = await db.query('INSERT INTO accounts (wallet) VALUES ($1) RETURNING id', [wallet]);
  await db.query(`INSERT INTO alert_channels (account_id, kind, target, label, verified_at) VALUES ($1, 'telegram', $2, '@ada', now())`, [acct.id, String(USER.id)]);
  await db.query(`INSERT INTO hl_auto_grants (id, account_id, wallet, agent_address, valid_until, max_trade_usd, max_day_usd, max_leverage, markets)
    VALUES (gen_random_uuid(), $1, $2, $3, now() + interval '20 days', 200, 500, 5, NULL)`, [acct.id, wallet, agentKey.address.toLowerCase()]);
  await require('../../src/telegram/perps').setEnabled({ id: acct.id, wallet }, true);
  await db.query(`INSERT INTO monitor_alerts (account_id, wallet, kind, severity, title, detail, dedupe_key) VALUES ($1, $2, 'wallet_trade', 'medium', 'Smart money bought MEME on Base: copy it for $25?', $3, 'x1')`,
    [acct.id, wallet, JSON.stringify({ link: '/trade?chain=base&token=0x' + 'ab'.repeat(20) + '&side=buy&amount=25#trade-card', copy: { usd: 25, stop_pct: 30, sell_with: true } })]);

  const server = require('../../src/app').createApp().listen(0);
  const url = `http://127.0.0.1:${server.address().port}`;
  const { chromium, devices } = require('playwright');
  const browser = await chromium.launch();
  const launch = initData({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify(USER) });
  try {
    const ctx = await browser.newContext({ ...devices['iPhone 13'] });
    // Telegram's script, stood in for: the launch data, and a record of what the page asks Telegram to do.
    await ctx.route('https://telegram.org/**', r => r.fulfill({ contentType: 'application/javascript', body: `window.__tg = { ready: 0, links: [], confirms: [] };
      window.Telegram = { WebApp: { initData: ${JSON.stringify(launch)}, ready() { __tg.ready++; }, expand() {},
        openLink(u) { __tg.links.push(u); }, showConfirm(text, cb) { __tg.confirms.push(text); cb(true); } } };` }));
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(url + '/tg');
    await page.locator('#tg-positions .tg-pos').waitFor();
    assert.equal(await page.evaluate(() => __tg.ready), 1);
    assert.match(await page.textContent('#tg-who'), /@ada/);
    assert.match(await page.textContent('#tg-grant'), /Automatic trading is on: at most \$200 a trade/);
    assert.match(await page.textContent('#tg-positions'), /Long BTC \$65\.4 at 2x/);
    assert.equal(await page.isVisible('#tg-trade-form'), true);
    console.log('✔ signed in by Telegram\'s launch data: automatic trading and the positions');

    // Open: confirmed in Telegram's own dialog, then queued with the user's limits.
    await page.fill('#tg-size', '40');
    await page.fill('#tg-sl', '5');
    await page.click('#tg-go');
    await page.locator('#tg-msg', { hasText: 'Queued' }).waitFor();
    assert.match((await page.evaluate(() => __tg.confirms))[0], /^Long BTC \$40 at 2x, stop-loss 5%\?/);
    const { rows: [i] } = await db.query(`SELECT side, size_usd, notify_chat FROM hl_auto_intents ORDER BY created_at DESC LIMIT 1`);
    assert.deepEqual([i.side, Number(i.size_usd), i.notify_chat], ['long', 40, String(USER.id)]);
    console.log('✔ an open confirmed in Telegram\'s dialog, queued, its result to the chat');

    // A followed wallet's buy: the copy opens in the user's own wallet app, through Telegram.
    await page.click('#tg-alert-list button.primary');
    await page.click('#tg-alert-list .tg-apps a >> nth=0');
    const [opened] = await page.evaluate(() => __tg.links);
    assert.ok(opened.startsWith('https://link.metamask.io/dapp/127.0.0.1'), opened);
    assert.match(opened, /trade\?chain=base/);
    if (process.argv[2]) await page.screenshot({ path: process.argv[2], fullPage: true });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, 'no sideways scroll');
    assert.deepEqual(errors, []);
    console.log('ok: the Telegram Mini App');
  } finally {
    await browser.close();
    server.close();
    await db.getPool().end();
  }
})().catch(err => { console.error(err); process.exit(1); });
