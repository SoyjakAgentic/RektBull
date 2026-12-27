/**
 * The built pages in a real browser (src/pages/site.js; docs/SIGNING_GUARD.md, "Hosting"): what changes after a
 * deploy comes from /v1/site and /v1/glance and is put in as text (public/common.js, applySite), the page's policy
 * lets only its own build's scripts run, and the server-rendered pages run none. No database needed.
 *
 *   node test/browser/sitePages.js
 */
const assert = require('node:assert/strict');

Object.assign(process.env, { DATABASE_URL: '', JWT_SECRET: 'test', NEW_WALLET_CHECK_CHAINS: '' });

(async () => {
  // What the admin panel would have set: stood in for, so each kind shows.
  const siteState = require('../../src/pages/siteState');
  const real = siteState.state;
  let calls = 0;
  siteState.state = () => {
    calls += 1;
    const s = real();
    return {
      ...s,
      banner: { text: 'Maintenance <b>tonight</b>', level: 'warn', link: '/about' },
      agents: { ...s.agents, channel_poster: 'off' },
      services: { ...s.services, token_report: 'on', token_quick_check: 'hidden', trade: 'hidden' },
      pages: { '/trade': { noindex: true, notice: 'Trade desk is paused for now. Still open here: Sells.' } },
      agent_links: [{ slug: 'token-watch', name: 'Token <Watch>' }],
      fills: { ...s.fills, 'price:token_quick_check': '$0.40' },
    };
  };
  require('../../src/pages/glance').facts = async route => (route === '/research' ? {
    items: [{ text: 'Lost this month: <img src=x>', source: 'DefiLlama hacks', href: '/research/2026-10-19' }, { text: 'Elsewhere', source: 'Somewhere', href: '//evil.example' }],
    at: '2026-12-15T10:00:00.000Z', as_of: '15 December 2026, 10:00',
  } : null);
  const server = require('../../src/app').createApp().listen(0);
  const url = `http://127.0.0.1:${server.address().port}`;

  const { chromium } = require('playwright');
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const errors = [];
  const violations = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (/Content Security Policy/i.test(m.text())) violations.push(m.text()); });
  try {
    await page.goto(url + '/safety');
    await page.locator('.site-banner').waitFor();
    assert.equal(await page.textContent('.site-banner .wrap'), 'Maintenance <b>tonight</b> More', 'the banner as text, never markup');
    assert.equal(await page.getAttribute('.site-banner a', 'href'), '/about');
    assert.equal(await page.getAttribute('.site-banner', 'class'), 'site-banner warn');
    assert.ok(await page.locator('#report').isVisible(), 'a service built hidden is shown once it\'s on');
    assert.ok(!(await page.locator('[data-svc="token_quick_check"]').first().isVisible()), 'a hidden service\'s parts are hidden');
    assert.ok(!(await page.locator('.bar .nav a[href="/trade"]').isVisible()), 'the menu\'s Trade link too');
    assert.ok(!(await page.locator('#audit-card').isVisible()), 'an agent switched off: its card is hidden');
    assert.equal(await page.locator('[data-fill="price:token_quick_check"]').first().textContent(), '$0.40', 'today\'s price');
    assert.ok(await page.evaluate(() => getComputedStyle(document.querySelector('.bar')).position === 'sticky'), 'the build\'s stylesheet loaded');
    assert.ok(await page.evaluate(async () => { await document.fonts.ready; return document.fonts.check('800 40px "Bricolage Grotesque"'); }), 'and its fonts');
    // The policy: a script the page didn't load from its build never runs.
    assert.equal(await page.evaluate(() => { const s = document.createElement('script'); s.textContent = 'window.__ran = 1'; document.body.append(s); return window.__ran; }), undefined, 'no inline script runs');
    assert.ok(violations.length >= 1, 'and the browser says why');
    violations.length = 0;
    assert.ok(await page.evaluate(() => typeof window.RBGuard === 'object' && Object.isFrozen(window.RB_PINS)), 'the guard and its pins loaded from the build');
    console.log('✔ the banner, services, agents and prices from /v1/site, as text; only the build\'s scripts run');

    await page.goto(url + '/trade');
    await page.locator('[data-service-notice]').waitFor();
    assert.equal(await page.textContent('[data-service-notice]'), 'Trade desk is paused for now. Still open here: Sells.');
    assert.equal(await page.locator('link[rel="canonical"]').count(), 0);
    assert.equal(await page.getAttribute('meta[name="robots"]', 'content'), 'noindex');
    console.log('✔ a hidden desk: its notice, out of search');

    await page.goto(url + '/agents');
    await page.locator('[data-agent-links] a', { hasText: 'Token <Watch>' }).waitFor();
    assert.equal(await page.locator('[data-agent-links] a').count(), 1);
    assert.ok(!(await page.locator('a[href="/agents/channel-poster"]').isVisible()), 'the switched-off Channel Poster isn\'t offered');

    await page.goto(url + '/research');
    await page.locator('section.glance').waitFor();
    const items = page.locator('section.glance li');
    assert.equal(await items.count(), 2);
    assert.equal(await items.nth(0).textContent(), 'Lost this month: <img src=x> DefiLlama hacks', 'facts as text');
    assert.equal(await items.nth(0).locator('a').getAttribute('href'), '/research/2026-10-19');
    assert.equal(await items.nth(1).locator('a').count(), 0, 'a link off the site is dropped');
    assert.match(await page.textContent('section.glance'), /As of 15 December 2026, 10:00 UTC\./);
    console.log('✔ the agents\' links and the "At a glance" facts, as text');

    await page.goto(url + '/');
    assert.ok(calls >= 1);
    await page.goto(url + '/agents/token-watch');
    assert.ok(await page.evaluate(() => getComputedStyle(document.querySelector('.bar')).position === 'sticky'), 'a server-rendered page: the build\'s stylesheet');
    assert.ok(await page.evaluate(async () => { await document.fonts.ready; return document.fonts.check('800 40px "Bricolage Grotesque"'); }), 'and fonts, from a sandboxed page');
    assert.equal(await page.evaluate(() => typeof window.RB), 'undefined', 'no script runs there');
    assert.ok(!(await page.locator('#hdr-connect').isVisible()), 'so no wallet button');
    console.log('✔ a server-rendered page: sandboxed, styled by the build, no script');
    assert.deepEqual(errors, []);
    assert.deepEqual(violations, [], 'nothing the pages load is refused');
  } finally {
    await browser.close();
    server.close();
  }
  process.exit(0);
})().catch(err => { console.error(err); process.exit(1); });
