/**
 * Drives /agents in a real browser against the real server: your agents,
 * signed out and signed in (the account API played here), the agents for
 * communities, and the menu (one row on a laptop). No database needed.
 *
 *   node test/browser/agentsPage.js
 */
const assert = require('node:assert/strict');

Object.assign(process.env, { JWT_SECRET: 'test', NEW_WALLET_CHECK_CHAINS: '', DATABASE_URL: '' });

(async () => {
  const server = require('../../src/app').createApp().listen(0);
  const url = `http://127.0.0.1:${server.address().port}`;
  const { chromium } = require('playwright');
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  try {
    await page.goto(url + '/agents');
    assert.equal(await page.getAttribute('.nav a[aria-current="page"]', 'href'), '/agents');
    assert.equal(await page.evaluate(() => Math.round(document.querySelector('header').getBoundingClientRect().height)), 65, 'the menu stays one row on a laptop');

    // Your agents, signed out: what each does, its schedule and price; switches off until sign-in.
    const cards = page.locator('#ma-list .agent');
    await cards.nth(7).waitFor();
    assert.deepEqual(await cards.locator('h3').allTextContents(), ['Wallet Checkup', 'Wallet Guardian', 'Claim Assistant', 'Token Watch', 'Launch Safety', 'Meme Watch', 'Graduation Watch', 'New Graduations', 'Wallet Tracker', 'Perps Guard', 'Trading Agent']);
    assert.equal(await page.locator('#ma-list input[role="switch"]:not([disabled])').count(), 0, 'nothing to switch before sign-in');
    assert.match(await cards.nth(0).textContent(), /RunsEvery week.*PriceFree.*Open Home/s);
    assert.match(await page.textContent('#ma-alerts'), /Sign in to switch agents on/);
    assert.match(await page.textContent('#communities'), /Group Guard.*Channel Poster/s);
    assert.equal(await page.getAttribute('#yours a[href="/agents/contract-audit"]', 'href'), '/agents/contract-audit', 'Contract Audit, on request, with your agents');
    console.log('✔ your agents, signed out; agents for communities');

    // Signed in (the account API played here): switches, schedules, the last run, Token Watch's list.
    const catalog = require('../../src/services/myAgents').catalog();
    const patches = [];
    let agentsNow = catalog.map(a => ({ ...a, enabled: a.id === 'wallet_checkup' || a.default_on, every_hours: a.schedules[0].every_hours, schedule: a.id === 'wallet_checkup' ? 'Every week' : a.default_schedule,
      status: a.plan === 'pro' && a.id !== 'token_watch' ? { state: 'needs_pro', text: 'Part of Safety Pro' } : a.id === 'token_watch' ? { state: 'needs_setup', text: 'Add a token to watch' } : { state: a.id === 'wallet_checkup' ? 'on' : 'off', text: a.id === 'wallet_checkup' ? 'On' : 'Off' },
      ...(a.id === 'token_watch' ? { tokens: [{ chain: 'base', token: '0x' + '5a'.repeat(20), label: 'PEPE2' }], max_tokens: 10 } : {}),
      ...(a.id === 'wallet_checkup' ? { last_run_at: new Date(Date.now() - 7200000).toISOString(), last_result: { text: 'What apps can still take: 2 approvals worth revoking', not_checked: ['Unclaimed airdrops and rewards'], alerts: 1 } } : {}) }));
    const signed = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    signed.on('pageerror', e => errors.push(e.message));
    await signed.addInitScript(() => { sessionStorage.setItem('rb_token', 'test-token'); sessionStorage.setItem('rb_wallet', '0x' + 'ab'.repeat(20)); });
    await signed.route('**/v1/me', r => r.fulfill({ json: { wallet: '0x' + 'ab'.repeat(20) } }));
    await signed.route('**/v1/my-agents', r => r.fulfill({ json: { agents: agentsNow, safety_pro: false, watched_wallets: 0, unread_alerts: 2, alert_channels: ['telegram', 'email'] } }));
    await signed.route('**/v1/my-agents/*', async r => {
      const id = r.request().url().split('/').pop();
      const body = JSON.parse(r.request().postData());
      patches.push({ id, body });
      agentsNow = agentsNow.map(a => (a.id === id ? { ...a, ...body, ...(body.every_hours ? { schedule: a.schedules.find(x => x.every_hours === body.every_hours).label } : {}) } : a));
      await r.fulfill({ json: agentsNow.find(a => a.id === id) });
    });
    await signed.goto(url + '/agents');
    const checkupCard = signed.locator('#agent-wallet_checkup');
    await checkupCard.locator('select').waitFor();
    assert.match(await signed.textContent('#ma-alerts'), /Alerts go to Telegram, email\. Change · 2 unread/);
    assert.match(await checkupCard.textContent(), /Last run 2 h ago: What apps can still take: 2 approvals worth revoking · 1 alert sentNot checked: Unclaimed airdrops and rewards/);
    assert.equal(await checkupCard.locator('input[role="switch"]').isChecked(), true);
    const guardian = signed.locator('#agent-wallet_guardian input[role="switch"]');
    assert.ok(await guardian.isDisabled() && !(await guardian.isChecked()), 'without Safety Pro it can\'t run, so its switch shows off');
    assert.equal(await signed.locator('#agent-wallet_guardian a[href="/safety#pro-card"]').textContent(), 'Part of Safety Pro');
    await checkupCard.locator('select').selectOption('24');
    await signed.waitForFunction(() => /Saved/.test(document.getElementById('ma-msg').textContent));
    await signed.locator('#agent-claim_assistant .switch').click();
    await signed.waitForFunction(() => /Claim Assistant is on/.test(document.getElementById('ma-msg').textContent));
    assert.deepEqual(patches, [{ id: 'wallet_checkup', body: { every_hours: 24 } }, { id: 'claim_assistant', body: { enabled: true } }]);
    assert.match(await signed.textContent('#agent-token_watch'), /PEPE2 on Base Remove1 of 10 tokens\./);
    console.log('✔ your agents, signed in: switch on, pick a schedule, the last run with what wasn\'t checked');
    await signed.setViewportSize({ width: 375, height: 800 });
    assert.ok(await signed.evaluate(() => document.documentElement.scrollWidth <= 375), 'the agents fit a phone screen');
    await signed.close();

    await page.setViewportSize({ width: 375, height: 800 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= 375), 'no sideways scrolling at phone width');
    console.log('✔ fits a phone screen');
    assert.deepEqual(errors, []);
    console.log('all passed');
  } finally {
    await browser.close();
    server.close();
  }
})().catch(err => { console.error(err); process.exit(1); });
