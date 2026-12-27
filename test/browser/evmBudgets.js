/**
 * Drives the Launches page's budget card for BNB Chain and Base in a real browser (Playwright's Chromium), with the
 * budget service's public answers as stand-ins: the defaults in the chain's asset, the worst case in dollars, the
 * launchpads' own controls, the asset each kind can use (the sniper on Base only in VIRTUAL), and no page errors.
 *
 *   node test/browser/evmBudgets.js
 *
 * Not part of `npm test` (it needs a browser). Exits non-zero on failure.
 */
const assert = require('node:assert/strict');

process.env.JWT_SECRET = 'test';
Object.assign(require('../../src/config/env'), { databaseUrl: '', memeBudgetsEnabled: true, memeBudgets: { bsc: '0x' + '3'.repeat(40), base: '0x' + '4'.repeat(40) }, memeBudgetsExecutor: '0x' + 'e'.repeat(40) });
const budgets = require('../../src/trade/memeBudgets');
const SYMBOLS = { bsc: 'WBNB', base: 'VIRTUAL' };
budgets.recent = async () => [{ chain: 'bsc', token: '0x' + 'f6'.repeat(20), symbol: 'GRAD', state: 'sniped', checked_at: new Date().toISOString(), mcap: 120 }];
budgets.defaults = async (chain, quote, kind) => {
  const symbol = quote === '0x4200000000000000000000000000000000000006' ? 'WETH' : SYMBOLS[chain];
  const usd = { WBNB: 600, WETH: 3000, VIRTUAL: 1 }[symbol];
  return { chain, kind, quote_symbol: symbol, quote_usd: usd, buy: 15 / usd, day: 75 / usd, total: 150 / usd, buys_per_day: 5, days: 7, max_loss_pct: 50, take_profit_x: 2, max_hold_hours: 24, ceiling: kind === 'snipe' ? 150 : null, note: kind === 'copy' ? 'Set your own ceiling.' : '1.5× the typical market cap at graduation.', amounts_note: 'The same as Solana\'s defaults, in dollars.' };
};
require('../../src/trade/sniper').recent = async () => [];
require('../../src/trade/sniper').defaults = async () => ({ buy_sol: 0.1, day_sol: 0.5, buys_per_day: 5, total_sol: 1, days: 7, ceiling_sol: null, max_loss_pct: 50, take_profit_x: 2, max_hold_hours: 24, note: 'enter one' });
require('../../src/services/liveLaunches').live = async ({ chain }) => ({ chain, chain_name: chain, read_at: new Date().toISOString(), refresh_seconds: 10, columns: { new: { items: [], source: 's' }, graduating: { items: [], source: 's' }, graduated: { items: [], hours_covered: 1, source: 's' } }, note: '' });
const launches = require('../../src/services/launches');
launches.feed = async ({ chain }) => ({ chain, chain_name: chain, tokens: [], sources: ['stand-in'], note: '' });
launches.curves = async ({ chain }) => ({ chain, launchpad: 'x', tokens: [], source: 'stand-in', note: '' });

(async () => {
  const { createApp } = require('../../src/app');
  const server = createApp().listen(0);
  const url = `http://127.0.0.1:${server.address().port}`;
  const { chromium } = require('playwright');
  const browser = await chromium.launch();
  const errors = [];
  try {
    const page = await browser.newPage();
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(`${url}/launches`);
    await page.waitForFunction(() => document.getElementById('eb-buy')?.value !== '');
    // BNB Chain: WBNB, the worst case in dollars, four.meme's control.
    assert.equal(await page.inputValue('#eb-buy'), String(15 / 600));
    assert.match(await page.textContent('#eb-worst'), /0\.25 WBNB \(about \$150\) in all.* a buy\. Trading is risky: only use money you can afford to lose\.$/);
    assert.match(await page.textContent('#eb-pads'), /four\.meme controls how it can be transferred/);
    assert.match(await page.textContent('#eb-buy-label, label:has(#eb-buy)'), /Each buy \(WBNB\)/);
    assert.match(await page.textContent('#eb-recent'), /Bought at graduation/);
    // Base: the sniper only in VIRTUAL; copies in VIRTUAL or WETH.
    await page.selectOption('#eb-chain', 'base');
    await page.waitForFunction(() => /VIRTUAL/.test(document.getElementById('eb-worst').textContent));
    assert.deepEqual(await page.$$eval('#eb-quote option', o => o.map(x => x.value)), ['VIRTUAL']);
    assert.match(await page.textContent('#eb-pads'), /before and after graduation, block an address from receiving the coin.*could be frozen there or taken by that tax/);
    assert.match(await page.textContent('#eb-pads'), /budgets stop buying that coin and sell what your hold has of it, never below your floor, and you're told\. That watch is RektBull's service, not the contract/);
    await page.selectOption('#eb-kind', 'copy');
    await page.waitForFunction(() => document.querySelectorAll('#eb-quote option').length === 2);
    await page.selectOption('#eb-quote', 'WETH');
    await page.waitForFunction(() => /WETH/.test(document.getElementById('eb-worst').textContent));
    assert.equal(await page.inputValue('#eb-ceiling'), '', 'a copy budget\'s ceiling is the user\'s own');
    // An empty field is sent as the default the page showed (with the server's floors: a day at least a buy), so the
    // request and the signing guard's registration carry the same numbers (#259 review).
    const shown = { day: Number(await page.inputValue('#eb-day')), total: Number(await page.inputValue('#eb-total')), days: Number(await page.inputValue('#eb-days')) };
    let posted = null;
    await page.route('**/v1/evm/budgets', r => { if (r.request().method() !== 'POST') return r.fallback(); posted = r.request().postDataJSON(); return r.fulfill({ status: 400, json: { error: 'stand-in: not opened' } }); });
    await page.evaluate(() => { window.RB.signedIn = () => true; });
    const bigBuy = shown.day * 2;
    await page.fill('#eb-buy', String(bigBuy));
    for (const id of ['#eb-day', '#eb-total', '#eb-days']) await page.fill(id, '');
    await page.fill('#eb-ceiling', '1000');
    await page.click('#eb-place');
    await page.locator('#eb-msg', { hasText: 'stand-in: not opened' }).waitFor();
    assert.deepEqual([posted.buy, posted.day, posted.total, posted.days], [bigBuy, bigBuy, Math.max(shown.total, bigBuy), shown.days], 'the defaults shown, at least a buy a day');
    await page.unroute('**/v1/evm/budgets');
    // The 100% exit rule shows its risk.
    await page.selectOption('#eb-loss', '100');
    assert.equal(await page.isVisible('#eb-any'), true);
    // Phone width: nothing wider than the screen.
    await page.setViewportSize({ width: 375, height: 800 });
    const wide = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    assert.equal(wide, false, 'no sideways scroll at phone width');
    assert.deepEqual(errors, [], 'no page errors');
    console.log('the budget card for BNB Chain and Base works');
  } finally {
    await browser.close();
    server.close();
  }
})().catch(err => { console.error(err); process.exit(1); });
