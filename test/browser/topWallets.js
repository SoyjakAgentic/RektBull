/**
 * The Launches page's Top wallets card in a real Chromium, on the real database with ranked wallets written by the
 * ranker: the 7-day board ordered by what a copier made, the badges and columns, the wallet's own profit as the other
 * order, the 24-hour board (and its note), 90 days, and Follow handing the wallet to the follow form. Needs a database:
 *
 *   TEST_DATABASE_URL=postgres://… node test/browser/topWallets.js [screenshot.png]
 *
 * Not part of `npm test` (it needs a browser). Exits non-zero on failure.
 */
const assert = require('node:assert/strict');
const DB = process.env.TEST_DATABASE_URL;
if (!DB) { console.error('set TEST_DATABASE_URL'); process.exit(1); }
Object.assign(process.env, { DATABASE_URL: DB, JWT_SECRET: 'test', NEW_WALLET_CHECK_CHAINS: '' });

const launches = require('../../src/services/launches');
launches.feed = async ({ chain }) => ({ chain, chain_name: chain, tokens: [], sources: ['stand-in'], note: '' });
launches.curves = async ({ chain }) => ({ chain, launchpad: 'x', tokens: [], source: 'stand-in', note: '' });
require('../../src/providers/prices').usdPrice = async () => 150;

const SOL = 1_000_000_000n;
const mint = i => `Mint${String(i).padStart(40, '1')}`;
const trade = (user, m, isBuy, sol, at) => ({
  type: 'trade', mint: m, user, is_buy: isBuy, sol_amount: sol, token_amount: 1_000_000n, timestamp: at,
  fee: sol / 100n, creator: 'Dev1111111111111111111111111111111111111111', creator_fee: sol * 3n / 1000n, quote_mint: 'So11111111111111111111111111111111111111112',
});

(async () => {
  const db = require('../../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../../src/config/migrate').migrate();
  // Steady: 21 coins at +0.5 SOL, held 2 minutes. Early: 5 coins at +3 SOL, but the crowd buys a second behind it, so a
  // copier pays triple.
  const STEADY = 'Steady11111111111111111111111111111111111111';
  const EARLY = 'Early111111111111111111111111111111111111111';
  const wr = require('../../src/services/walletRankings');
  const now = Math.floor(Date.now() / 1000);
  for (let i = 0; i < 21; i++) { wr.onEvent(trade(STEADY, mint(i), true, SOL, now)); wr.onEvent(trade(STEADY, mint(i), false, 3n * SOL / 2n, now + 120)); }
  for (let i = 0; i < 5; i++) {
    wr.onEvent(trade(EARLY, mint(100 + i), true, SOL, now));
    wr.onEvent(trade('Crowd111111111111111111111111111111111111111', mint(100 + i), true, 3n * SOL, now + 1));
    wr.onEvent(trade(EARLY, mint(100 + i), false, 4n * SOL, now + 120));
  }
  await wr.flush((now + 300) * 1000);
  // Base's busiest DEX pools, in dollars: a trader making $40 on each of 6 coins, held 5 minutes.
  const TRADER = '0x' + 'd3'.repeat(20);
  const dexBase = wr.forChain('dex_base');
  for (let i = 0; i < 6; i++) {
    const coin = '0x' + String(i + 10).repeat(20);
    dexBase.onEvent({ type: 'trade', mint: coin, user: TRADER, is_buy: true, timestamp: now, token_amount: 1000, sol_amount: 100e9, fee: 0, net: true });
    dexBase.onEvent({ type: 'trade', mint: coin, user: TRADER, is_buy: false, timestamp: now + 300, token_amount: 1000, sol_amount: 140e9, fee: 0, net: true });
  }
  await dexBase.flush((now + 600) * 1000);

  const server = require('../../src/app').createApp().listen(0);
  const url = `http://127.0.0.1:${server.address().port}`;
  const { chromium } = require('playwright');
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  try {
    await page.goto(url + '/launches#top-card');
    const rows = page.locator('#top-list tr');
    await rows.first().locator('td', { hasText: '1' }).first().waitFor();
    await page.locator('#top-list tr').nth(1).waitFor();
    // By what a copier made: steady first, though early made more itself.
    assert.match(await rows.nth(0).textContent(), /Steady…1111/);
    assert.match(await rows.nth(0).textContent(), /Consistent/);
    assert.match(await rows.nth(0).textContent(), /21 \(100%\)/);
    assert.match(await rows.nth(0).textContent(), /no losses/);
    assert.match(await rows.nth(0).textContent(), /2 min/);
    assert.doesNotMatch(await rows.nth(1).textContent(), /Consistent/);
    const early = await rows.nth(1).textContent();
    assert.match(early, /Early1…1111/);
    assert.match(await page.textContent('#top-rules'), /What a copier would have made/);
    assert.equal(await page.isHidden('#top-note'), true);
    // The wallet's own profit: early first.
    await page.click('#top-card [data-sort="profit"]');
    await page.locator('#top-list tr').first().filter({ hasText: 'Early1…1111' }).waitFor();
    assert.equal(await page.getAttribute('#top-card [data-sort="profit"]', 'aria-pressed'), 'true');
    // 24 hours: both, with the note; 90 days: only steady (20 coins needed).
    await page.click('#top-card [data-window="24h"]');
    await page.locator('#top-note', { hasText: 'Hot right now' }).waitFor();
    // 24 hours' answer comes back after 90 days' (a slow request): it is dropped, not drawn over the newer board.
    let slow;
    await page.route(/\/v1\/wallet-tracker\/top\?window=24h/, async r => { await new Promise(res => { slow = res; }); await r.continue(); });
    await page.click('#top-card [data-window="7d"]');
    await page.click('#top-card [data-window="24h"]');
    while (!slow) await new Promise(res => setTimeout(res, 20));
    await page.click('#top-card [data-window="90d"]');
    await page.waitForFunction(() => document.querySelectorAll('#top-list tr').length === 1 && /Steady…1111/.test(document.querySelector('#top-list').textContent));
    const late = page.waitForResponse(/\/v1\/wallet-tracker\/top\?window=24h/);
    slow();
    await late;
    await new Promise(res => setTimeout(res, 200));
    assert.equal(await page.locator('#top-list tr').count(), 1, 'the late 24-hour answer isn\'t drawn over 90 days');
    await page.unroute(/\/v1\/wallet-tracker\/top\?window=24h/);
    // Follow fills in the follow form.
    await page.locator('#top-list button', { hasText: 'Follow' }).click();
    assert.equal(await page.inputValue('#f-address'), STEADY);
    assert.match(await page.inputValue('#f-label'), /Top #1 on pump\.fun \(90d\)/);
    // Base's DEX pools: in dollars, from GeckoTerminal's trades.
    await page.click('#top-card [data-chain="dex_base"]');
    await page.locator('#top-title', { hasText: 'Base\'s busiest DEX pools' }).waitFor();
    await page.click('#top-card [data-window="7d"]');
    await page.waitForFunction(() => /d3d3/.test(document.querySelector('#top-list tr')?.textContent || ''));
    assert.match(await rows.nth(0).textContent(), /\$240/);
    assert.doesNotMatch(await rows.nth(0).textContent(), /about \$/);
    assert.match(await rows.nth(0).textContent(), /5 min/);
    assert.match(await page.textContent('#top-src'), /GeckoTerminal/);
    await rows.nth(0).locator('button', { hasText: 'Follow' }).click();
    assert.match(await page.inputValue('#f-label'), /^Top #1 on Base DEX \(7d\)$/);
    // All venues: in dollars, by own profit (early first), the venue named, no copier order to choose.
    await page.click('#top-card [data-chain="all"]');
    await page.locator('#top-title', { hasText: 'every venue' }).waitFor();
    await page.click('#top-card [data-window="7d"]');
    await page.waitForFunction(() => /Early1…1111/.test(document.querySelector('#top-list tr')?.textContent || ''));
    assert.match(await rows.nth(0).textContent(), /pump\.fun/);
    assert.match(await rows.nth(0).textContent(), /\$/);
    assert.equal(await page.isHidden('#top-sorts'), true);
    assert.match(await page.textContent('#top-note'), /in US dollars/);
    assert.match(await page.textContent('#top-list'), /Base DEX/);
    await page.locator('#top-list tr', { hasText: 'Steady…1111' }).locator('button', { hasText: 'Follow' }).click();
    assert.equal(await page.inputValue('#f-address'), STEADY);
    assert.match(await page.inputValue('#f-label'), /on pump\.fun/);
    if (process.argv[2]) await page.locator('#top-card').screenshot({ path: process.argv[2] });
    // Phone width: no sideways scroll of the page.
    await page.setViewportSize({ width: 390, height: 800 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), true, 'no sideways scroll');
    assert.deepEqual(errors, []);
    console.log('ok: the Top wallets card');
  } finally {
    await browser.close();
    server.close();
    await db.getPool().end();
  }
})().catch(err => { console.error(err); process.exit(1); });
