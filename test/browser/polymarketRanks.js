/**
 * The Predictions page's "Top traders, ranked by RektBull" table in a real Chromium, on the real database with a
 * ranking refreshed from stand-ins for Polymarket's Data API: the 7-day board by profit with its badges and columns,
 * the 90-day and 24-hour boards, the rules, "Look" handing the trader to the follow form, and no sideways scroll at phone width.
 * Needs a database:
 *
 *   TEST_DATABASE_URL=postgres://… node test/browser/polymarketRanks.js [screenshot.png]
 *
 * Not part of `npm test` (it needs a browser). Exits non-zero on failure.
 */
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const DB = process.env.TEST_DATABASE_URL;
if (!DB) { console.error('set TEST_DATABASE_URL'); process.exit(1); }
Object.assign(process.env, { DATABASE_URL: DB, JWT_SECRET: 'test', NEW_WALLET_CHECK_CHAINS: '', POLYMARKET_ENABLED: 'true' });

const STEADY = '0x' + '5a'.repeat(20);
const LUCKY = '0x' + '1c'.repeat(20);
const now = Math.floor(Date.now() / 1000);
let n = 0;
const closed = (t, pnl) => ({ proxy_wallet: null, last_event_at: t, realized_pnl: pnl, total_cost_usdc: 20, avg_price: 0.45, condition_id: `0xc${n++}`, outcome_index: 0 });
const positions = {
  // 30 markets over 90 days, +4 each, 6 in the last week: on every board but the 24-hour one.
  [STEADY]: Array.from({ length: 30 }, (_, i) => closed(now - i * 3 * 86400 / 2 - 3600 - (i < 6 ? 0 : 2 * 86400), 4)),
  [LUCKY]: [closed(now - 7200, 250), ...[3, 4, 5, 6].map(h => closed(now - h * 3600, -5))],
};

(async () => {
  const db = require('../../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../../src/config/migrate').migrate();
  const pm = require('../../src/providers/polymarket');
  const events = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'polymarket', 'events.json'), 'utf8'));
  const answer = async (url, { params } = {}) => {
    if (url.includes('/v2/leaderboard')) return { data: { data: [{ user_id: STEADY, user_name: 'steadyhand', rank: 1, pnl: 120 }, { user_id: LUCKY, user_name: 'onelucky', rank: 2, pnl: 230 }] } };
    if (url.includes('/v2/positions')) return { data: { data: params?.status === 'CLOSED' ? positions[params.user] || [] : [], pagination: {} } };
    if (url.includes('/v2/trades')) return { data: { data: [], pagination: {} } };
    if (url.includes('/events')) return { data: events };
    throw Object.assign(new Error('Request failed with status code 404'), { response: { status: 404, data: {} } });
  };
  pm.http.get = answer;
  pm.http.post = answer;
  const run = await require('../../src/polymarket/rankings').refresh();
  assert.equal(run.unreadable, 0);

  const server = require('../../src/app').createApp().listen(0);
  const url = `http://127.0.0.1:${server.address().port}`;
  const { chromium } = require('playwright');
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  try {
    await page.goto(url + '/predictions#copy-card');
    const rows = page.locator('#pm-ranks tr');
    await rows.nth(1).waitFor();
    // 7 days, by profit: the lucky one first (one market made it all), then the steady one.
    const first = await rows.nth(0).textContent();
    assert.match(first, /onelucky/); assert.match(first, /One big win/); assert.match(first, /\$230/); assert.match(first, /20%/);
    const second = await rows.nth(1).textContent();
    assert.match(second, /steadyhand/); assert.match(second, /Consistent/); assert.match(second, /no losses/); assert.match(second, /100%/);
    assert.match(await page.textContent('#pm-ranks-note'), /what a copier would have made isn't worked out/);
    assert.match(await page.textContent('#pm-ranks-note'), /2 traders read/);
    assert.match(await page.textContent('#pm-ranks-rules'), /near-certain/);
    assert.equal(await rows.nth(0).locator('a').getAttribute('href'), `https://polymarket.com/profile/${LUCKY}`);
    // 90 days: only the steady one (20 markets needed).
    await page.click('#copy-card [data-pm-window="90d"]');
    await page.waitForFunction(() => document.querySelectorAll('#pm-ranks tr').length === 1 && /steadyhand/.test(document.querySelector('#pm-ranks').textContent));
    assert.equal(await page.getAttribute('#copy-card [data-pm-window="90d"]', 'aria-pressed'), 'true');
    // 24 hours: only the lucky one (the steady one's last market was 1 hour ago, one of 3 needed).
    await page.click('#copy-card [data-pm-window="24h"]');
    await page.waitForFunction(() => document.querySelectorAll('#pm-ranks tr').length === 1 && /onelucky/.test(document.querySelector('#pm-ranks').textContent));
    // Look hands the trader to the follow form.
    await page.click('#copy-card [data-pm-window="7d"]');
    await rows.nth(1).waitFor();
    await rows.nth(1).locator('button', { hasText: 'Look' }).click();
    assert.equal(await page.inputValue('#cp-leader'), STEADY);
    assert.equal(await page.inputValue('#cp-label'), 'steadyhand');
    if (process.argv[2]) await page.locator('#copy-card').screenshot({ path: process.argv[2] });
    // Sent from the Launches page's All venues ("Look"): that trader, filled in.
    await page.goto(`${url}/predictions?copy=${LUCKY}#copy-card`);
    await page.waitForFunction(a => document.getElementById('cp-leader').value === a, LUCKY);
    // Phone width: no sideways scroll of the page.
    await page.setViewportSize({ width: 390, height: 800 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), true, 'no sideways scroll');
    assert.deepEqual(errors, []);
    console.log('ok: Polymarket\'s top traders, ranked by RektBull');
  } finally {
    await browser.close();
    server.close();
    await db.getPool().end();
  }
})().catch(err => { console.error(err); process.exit(1); });
