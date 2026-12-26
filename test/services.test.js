/**
 * Service switches (admin/services.js), on a real Postgres: every service can be
 * paused from the admin panel, logged with a reason; a paused desk stops new work
 * while every way out stays open; a hidden one is also taken off the menus, pages,
 * sitemap and llms.txt, its desk page still opening by its link (noindex, with a
 * notice). Runs only when TEST_DATABASE_URL is set.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const DB = process.env.TEST_DATABASE_URL;
const ADMIN = '0x' + 'ad'.repeat(20);
const USER = '0x' + 'ab'.repeat(20);

test('service switches', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  Object.assign(process.env, { DATABASE_URL: DB, JWT_SECRET: 'test-secret', PUBLIC_URL: 'https://rektbull.test', ADMIN_WALLETS: ADMIN, TRADING_ENABLED: 'true' });
  for (const k of Object.keys(require.cache)) if (k.includes('/src/')) delete require.cache[k];
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  t.after(() => db.getPool().end());
  const settings = require('../src/admin/settings');
  settings.reset();
  const services = require('../src/admin/services');
  const { issueToken } = require('../src/auth/siwe');
  // No country header in tests: clear the venues' region lists so the region check isn't what refuses.
  const regions = require('../src/compliance/regions');
  for (const v of ['polymarket', 'hyperliquid', 'polymarket_auto', 'hyperliquid_auto']) await regions.set(v, [], { wallet: ADMIN, reason: 'tests run from no country' });

  // The real app.
  const server = require('../src/app').createApp().listen(0);
  require('./helpers/feeWallet')(); // the fee wallet: an ordinary account (no RPC reads)
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;

  const { rows: [admin] } = await db.query('INSERT INTO accounts (wallet) VALUES ($1) RETURNING id, wallet', [ADMIN]);
  const { rows: [user] } = await db.query('INSERT INTO accounts (wallet) VALUES ($1) RETURNING id, wallet', [USER]);
  const call = async (method, p, body, token = issueToken(user)) => {
    const r = await fetch(base + p, { method, signal: AbortSignal.timeout(15000), headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch { /* a page */ }
    return { status: r.status, body: json };
  };
  const asAdmin = (method, p, body) => call(method, p, body, issueToken(admin));
  const paused = r => r.status === 503 && r.body?.error === 'service_paused';

  await t.test('the admin panel lists every service, all on by default; changes need a reason and are logged', async () => {
    const ov = await asAdmin('GET', '/v1/admin/overview');
    const byId = Object.fromEntries(ov.body.services.map(s => [s.id, s]));
    for (const id of ['trade', 'perps', 'predictions', 'claims']) assert.deepEqual([byId[id].state, byId[id].paused, byId[id].default_state], ['on', false, 'on'], id);
    for (const gone of ['token_report', 'token_quick_check', 'launch_check']) assert.equal(byId[gone], undefined, `${gone} isn't a product any more`);
    assert.match(byId.trade.open, /Sells, cancels and revokes/);
    assert.equal((await call('PUT', '/v1/admin/services/trade', { paused: true, reason: 'not an admin' })).status, 403);
    assert.equal((await asAdmin('PUT', '/v1/admin/services/trade', { paused: true })).status, 400, 'a reason is required');
    assert.equal((await asAdmin('PUT', '/v1/admin/services/nope', { paused: true, reason: 'no such' })).status, 404);
    assert.equal((await asAdmin('PUT', '/v1/admin/services/trade', { paused: 'yes', reason: 'bad value' })).status, 400);
    assert.equal((await asAdmin('PUT', '/v1/admin/services/trade', { state: 'gone', reason: 'bad value' })).status, 400);
  });

  await t.test('pausing is logged; back to the default stores nothing', async () => {
    await asAdmin('PUT', '/v1/admin/services/claims', { state: 'paused', reason: 'shown, but paused' });
    await asAdmin('PUT', '/v1/admin/services/claims', { state: 'hidden', reason: 'hold off' });
    await asAdmin('PUT', '/v1/admin/services/claims', { state: 'on', reason: 'back' });
    const { rows } = await db.query(`SELECT action, reason, after FROM admin_log WHERE key = 'service:claims' ORDER BY id`);
    assert.deepEqual(rows.map(r => [r.action, r.reason]), [['service_paused', 'shown, but paused'], ['service_hidden', 'hold off'], ['service_on', 'back']]);
    assert.equal(rows[2].after, null, 'on is its default: nothing stored');
    await settings.fresh();
    assert.equal(await services.isPaused('claims'), false);
  });

  await t.test('desks: new work stops, every way out stays open', async () => {
    for (const id of ['trade', 'perps', 'predictions', 'claims']) {
      assert.equal((await asAdmin('PUT', `/v1/admin/services/${id}`, { paused: true, reason: 'test' })).status, 200, id);
    }
    // Trade desk: buys refused; a sell gets past the switch (and is refused later for its own reasons, or not).
    assert.ok(paused(await call('POST', '/v1/trading/preview', { chain: 'base', side: 'buy', token: '0x' + '11'.repeat(20), amount_usd: 10 })));
    assert.ok(!paused(await call('POST', '/v1/trading/preview', { chain: 'nowhere', side: 'sell' })), 'selling stays open');
    assert.ok(paused(await call('POST', '/v1/trading/permissions', {})));
    assert.ok(!paused(await call('POST', '/v1/trading/permissions/00000000-0000-0000-0000-000000000000/revoke', {})), 'revoking stays open');
    // Perps: opening refused; closing gets through.
    assert.ok(paused(await call('POST', '/v1/hyperliquid/auto/intents', { side: 'long', coin: 'BTC', size_usd: 50 })));
    assert.ok(!paused(await call('POST', '/v1/hyperliquid/auto/intents', { side: 'close' })), 'closing stays open');
    assert.ok(paused(await call('POST', '/v1/hyperliquid/auto/grant', {})));
    assert.ok(!paused(await call('POST', '/v1/hyperliquid/auto/revoke', {})), 'revoking stays open');
    // Predictions: buying refused; selling, redeeming and withdrawing get through.
    assert.ok(paused(await call('POST', '/v1/polymarket/orders', { side: 'BUY', asset_id: '1' })));
    assert.ok(!paused(await call('POST', '/v1/polymarket/orders', { side: 'SELL', asset_id: 'x' })), 'selling stays open');
    assert.ok(paused(await call('POST', '/v1/polymarket/wallet/transactions', { kind: 'approvals' })));
    assert.ok(!paused(await call('POST', '/v1/polymarket/wallet/transactions', { kind: 'redeem' })), 'redeeming stays open');
    assert.ok(!paused(await call('POST', '/v1/polymarket/wallet/transactions', { kind: 'withdraw' })), 'withdrawing stays open');
    assert.ok(paused(await call('POST', '/v1/polymarket/auto/start', { accept: true })));
    assert.ok(!paused(await call('POST', '/v1/polymarket/auto/stop', {})), 'stopping automatic trading stays open');
    // Claims.
    assert.ok(paused(await call('POST', '/v1/claims/check', { wallet: USER })));
    const r = await call('POST', '/v1/trading/preview', { chain: 'base', side: 'buy' });
    assert.match(r.body.message, /Trade desk .* is paused by RektBull for now\. Nothing was charged\. Still open: Sells, cancels and revokes\./);
    // Back on.
    await asAdmin('PUT', '/v1/admin/services/trade', { state: 'on', reason: 'done' });
    assert.ok(!paused(await call('POST', '/v1/trading/preview', { chain: 'nowhere', side: 'buy' })));
    assert.equal(await services.isPaused('trade'), false);
  });

  await t.test('hidden: off the menus, tiles, sitemap and llms.txt; the desk page still opens, noindex, with a notice', async () => {
    const page = async p => (await fetch(base + p, { signal: AbortSignal.timeout(15000) })).text();
    // The built pages hold a service's parts as slots (src/pages/site.js); their script hides them by /v1/site.
    const site = async () => JSON.parse(await page('/v1/site'));
    await settings.fresh();
    // Paused but not hidden: still shown everywhere.
    assert.notEqual((await site()).services.trade, 'hidden');
    assert.match(await page('/'), /<span class="slot" data-svc="trade"><a href="\/trade">Trade<\/a><\/span>/, 'the menu link is a slot');
    assert.match(await page('/'), /<div class="slot" data-svc="trade"><a class="tile" href="\/trade">/, 'and the Trade tile');
    assert.match(await page('/sitemap.xml'), /\/trade</);
    assert.deepEqual((await site()).pages, {}, 'no desk notice');
    // Hidden.
    assert.equal((await asAdmin('PUT', '/v1/admin/services/trade', { state: 'hidden', reason: 'hide the desk' })).status, 200);
    await settings.fresh();
    const hidden = await site();
    assert.equal(hidden.services.trade, 'hidden', 'the Trade tile and menu link are hidden');
    assert.doesNotMatch(await page('/sitemap.xml'), /\/trade</);
    assert.doesNotMatch(await page('/llms.txt'), /\]\([^)]*\/trade\)/);
    // The desk page still opens; its script drops the canonical, adds noindex and shows the notice.
    assert.deepEqual(hidden.pages['/trade'], { noindex: true, notice: 'Trade desk is paused for now. Still open here: Sells, cancels and revokes.' });
    assert.match(await page('/trade'), /<div data-banner><\/div>/);
    assert.match(await page('/perps'), /data-svc="trade"/, 'the Perps page\'s link back to Trade is a slot too');
    // Back on: everything back.
    await asAdmin('PUT', '/v1/admin/services/trade', { state: 'on', reason: 'back' });
    await settings.fresh();
    assert.equal((await site()).services.trade, 'on');
    assert.deepEqual((await site()).pages, {});
    assert.match(await page('/sitemap.xml'), /\/trade</);
    assert.match(await page('/trade'), /<link rel="canonical"/);
  });
});
