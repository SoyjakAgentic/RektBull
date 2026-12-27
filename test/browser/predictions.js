/**
 * The Predictions page (Polymarket) in a real Chromium: browse, open a
 * market, sign in, get Polymarket API credentials from a wallet signature,
 * and send an order signed by the wallet straight from the browser to
 * Polymarket's order book. The wallet is a stand-in that signs with a test
 * key. Polymarket's APIs are stand-ins answering with recorded data
 * (test/fixtures/polymarket); the browser's own calls to Polymarket are
 * intercepted and checked. Needs a database:
 *
 *   TEST_DATABASE_URL=postgres://… node test/browser/predictions.js [screenshot.png]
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
const BUILDER = '0x' + 'bb'.repeat(32);
const AI_BUILDER = '0x' + 'ac'.repeat(32);
// One visitor here does in a minute what a person does in an afternoon: the API's per-visitor limit is raised to match.
Object.assign(process.env, { DATABASE_URL: DB, JWT_SECRET: 'test', NEW_WALLET_CHECK_CHAINS: '', API_RATE_LIMIT_PER_MINUTE: '600' });
const fx = name => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'polymarket', name), 'utf8'));

(async () => {
  const db = require('../../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../../src/config/migrate').migrate();
  const env = require('../../src/config/env');
  Object.assign(env, { polymarketEnabled: true, polymarketBuilderCode: BUILDER, polymarketTakerFeeBps: 1, polymarketMakerFeeBps: 1,
    polymarketAiBuilderCode: AI_BUILDER, polymarketAiTakerFeeBps: 100, polymarketAiMakerFeeBps: 50,
    polymarketBuilderApiKey: 'key-id', polymarketBuilderApiSecret: crypto.randomBytes(32).toString('base64'), polymarketBuilderApiPassphrase: 'pass' });

  // The browser's requests carry no country, so Polymarket's own region list would refuse them: clear it here.
  await require('../../src/compliance/regions').set('polymarket', [], { wallet: '0xtest', reason: 'tests run from no country' });
  await require('../../src/compliance/regions').set('polymarket_auto', [], { wallet: '0xtest', reason: 'tests run from no country' });
  // RektBull's side of Polymarket: stand-ins for Gamma, the CLOB's book, the Data API and the relayer.
  const events = fx('events.json');
  const m = events[0].markets[0];
  const pm = require('../../src/providers/polymarket');
  // Up or Down windows (polymarket/updown.js), asked for by slug: the recorded window, moved to now, on the same tokens as
  // the recorded book. Coinbase's reference prices are stand-ins too.
  const updownFor = slug => {
    const hit = /^([a-z]+)-updown-15m-(\d+)$/.exec(slug || '');
    const start = hit && Number(hit[2]);
    if (!start || start > Date.now() / 1000 + 900) return null;
    const e = fx('updown-event.json')[0];
    Object.assign(e, { slug, ticker: slug });
    Object.assign(e.markets[0], { slug, clobTokenIds: m.clobTokenIds, conditionId: m.conditionId, eventStartTime: new Date(start * 1000).toISOString(), endDate: new Date((start + 900) * 1000).toISOString() });
    return e;
  };
  const exchanges = require('../../src/providers/exchanges');
  exchanges.coinbase = async () => ({ mid: 45151, source: 'Coinbase Exchange\'s BTC-USD ticker' });
  exchanges.coinbaseMinute = async (_b, at) => ({ open: 45000, at: new Date(at * 1000).toISOString(), source: 'Coinbase Exchange\'s BTC-USD 1-minute candles (the open of the minute)' });
  const bySlug = (params, list) => { const u = updownFor(params?.slug); return u ? (list === 'markets' ? [u.markets[0]] : [u]) : /updown/.test(params?.slug || '') ? [] : null; };
  const routes = [['/deployed', () => ({ deployed: true })], ['/markets', p => bySlug(p, 'markets') || [m]], ['/book', p => ({ ...fx('book.json'), asset_id: p?.token_id ?? fx('book.json').asset_id })] /* Polymarket's CLOB answers with the book of the token asked for */, ['/v2/positions', () => fx('positions.json')], ['/events', p => bySlug(p, 'events') || events]];
  const answer = async (url, opts) => { for (const [k, fn] of routes) if (url.includes(k)) return { data: fn(opts?.params) }; throw Object.assign(new Error('Request failed with status code 404'), { response: { status: 404, data: {} } }); };
  pm.http.get = (url, opts) => answer(url, opts);
  pm.http.post = (url, _body, opts) => answer(url, opts);
  require('../../src/providers/rpc').evmRpc = async (_c, _m, [{ data }]) => {
    const sel = data.slice(0, 10);
    if (sel === '0x70a08231') return ethers.toBeHex(250_000000n, 32); // pUSD balance
    return ethers.toBeHex(sel === '0xdd62ed3e' ? ethers.MaxUint256 : 1n, 32); // every approval in place
  };

  const server = require('../../src/app').createApp().listen(0);
  const url = `http://127.0.0.1:${server.address().port}`;
  const wallet = ethers.Wallet.createRandom();
  const { chromium } = require('playwright');
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });

  // Polymarket itself, as the browser reaches it: the geoblock check, credentials, the order book.
  const creds = { apiKey: crypto.randomUUID(), secret: crypto.randomBytes(32).toString('base64url'), passphrase: 'pp' };
  const seen = { auth: null, order: null };
  await page.route('https://polymarket.com/api/geoblock', r => r.fulfill({ json: { blocked: false, country: 'PT' } }));
  await page.route('https://clob.polymarket.com/**', async r => {
    const req = r.request();
    const u = new URL(req.url());
    if (u.pathname === '/auth/derive-api-key') { seen.auth = req.headers(); return r.fulfill({ json: creds }); }
    if (u.pathname === '/order' && req.method() === 'POST') { seen.order = { headers: req.headers(), body: req.postData() }; seen.orders = (seen.orders || 0) + 1; return r.fulfill({ json: { success: true, orderID: '0x' + 'ab'.repeat(32), status: 'matched', errorMsg: '' } }); }
    return r.fulfill({ status: 404, json: { error: 'not in this test' } });
  });

  await page.exposeFunction('__sign', async hex => wallet.signMessage(ethers.getBytes(hex)));
  await page.exposeFunction('__signTyped', async json => { const t = JSON.parse(json); const { EIP712Domain, ...types } = t.types; return wallet.signTypedData(t.domain, types, t.message); });
  await page.addInitScript(addr => {
    let chainId = '0x1';
    const provider = {
      request: async ({ method, params }) => {
        if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [addr];
        if (method === 'eth_chainId') return chainId;
        if (method === 'wallet_switchEthereumChain') { chainId = params[0].chainId; return null; }
        if (method === 'personal_sign') return window.__sign(params[0]);
        if (method === 'eth_signTypedData_v4') return window.__signTyped(params[1]);
        throw new Error('stand-in wallet: ' + method);
      },
    };
    window.addEventListener('eip6963:requestProvider', () => window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: { info: { uuid: 'test', name: 'Test Wallet' }, provider } })));
  }, wallet.address);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));

  try {
    await page.goto(url + '/predictions');
    await page.locator('#events .chip').first().waitFor();
    assert.match(await page.textContent('#events-msg'), /Source:/);
    assert.match(await page.textContent('#fee-how'), /0\.01% of what fills.*only on fills/);
    await page.locator('#events .chip').first().click();
    await page.locator('#market-card #book table').waitFor();
    assert.match(await page.textContent('#mk-resolution'), /How it resolves/);
    console.log('✔ markets, a market, its book and how it resolves');

    await page.getByRole('button', { name: 'Connect Test Wallet' }).click();
    await page.getByRole('button', { name: 'Sign in with this wallet' }).click();
    await page.getByText('Signed in.').waitFor();
    await page.locator('#w-status', { hasText: 'Ready to trade' }).waitFor();
    console.log('✔ signed in; the Polymarket wallet is ready');

    // A market buy: prepared by RektBull, signed by the wallet, sent from the browser to Polymarket.
    await page.fill('#o-usd', '1');
    await page.click('#o-prepare');
    await page.locator('#o-plan', { hasText: 'Fees:' }).waitFor();
    if (process.argv[2]) await page.screenshot({ path: process.argv[2], fullPage: true });
    await page.click('#o-go');
    // The final message, not "Sent: filled. Recording it at RektBull…" shown while the answer is still being recorded.
    await page.locator('#order-msg', { hasText: /Sent: filled\.$/ }).waitFor();

    // Credentials: from a ClobAuth signature by the wallet itself.
    assert.equal(seen.auth.poly_address, wallet.address);
    const authAddr = ethers.verifyTypedData({ name: 'ClobAuthDomain', version: '1', chainId: 137 }, { ClobAuth: [{ name: 'address', type: 'address' }, { name: 'timestamp', type: 'string' }, { name: 'nonce', type: 'uint256' }, { name: 'message', type: 'string' }] },
      { address: wallet.address, timestamp: seen.auth.poly_timestamp, nonce: 0, message: 'This message attests that I control the given wallet' }, seen.auth.poly_signature);
    assert.equal(authAddr, wallet.address);
    // The order: owner is the API key; L2 headers carry the HMAC of timestamp + method + path + body.
    const h = seen.order.headers;
    const body = JSON.parse(seen.order.body);
    assert.equal(body.owner, creds.apiKey);
    assert.equal(body.order.builder, BUILDER, 'RektBull\'s builder code is in the signed order');
    assert.equal(h.poly_api_key, creds.apiKey);
    const mac = crypto.createHmac('sha256', Buffer.from(creds.secret, 'base64url')).update(h.poly_timestamp + 'POST' + '/order' + seen.order.body).digest('base64').replace(/\+/g, '-').replace(/\//g, '_');
    assert.equal(h.poly_signature, mac);
    assert.ok(body.order.signature.length > 132, 'a Deposit Wallet signature carries its ERC-7739 suffix');
    const { rows: [o] } = await db.query('SELECT status, clob_status, clob_order_id FROM polymarket_orders');
    assert.deepEqual([o.status, o.clob_status], ['submitted', 'matched']);
    console.log('✔ order signed by the wallet and sent from the browser, credentials never on the server');

    const { rows } = await db.query('SELECT prepared::text AS p FROM polymarket_orders');
    assert.ok(!rows[0].p.includes(creds.secret) && !rows[0].p.includes(creds.apiKey), 'the server never stored the credentials');

    // Up or Down: the open window and the next, their prices and Polymarket's fee and rules, Coinbase only for reference;
    // a bet is a market order the user's own wallet signs, with the main builder code, sent from the browser.
    await page.selectOption('#ud-coin', 'btc');
    await page.locator('#ud-window', { hasText: 'Next window' }).waitFor();
    const shown = await page.textContent('#ud-window');
    for (const want of [/This window: /, /ends in \d+:\d\d/, /BTC on Coinbase now: \$45,151\.00 · when the window opened: \$45,000\.00 \(\+0\.336%\)/, /can differ from Coinbase's/, /Polymarket's fee on this market: /, /never picks Up or Down/]) assert.match(shown, want);
    await page.fill('#ud-usd', '1');
    await page.click('#ud-up');
    await page.locator('#ud-plan', { hasText: 'Fees:' }).waitFor().catch(async err => { throw new Error(`no plan: ${await page.textContent('#ud-msg')} (${err.message})`); });
    assert.match(await page.textContent('#ud-plan'), /"Up" shares at up to .* each share pays \$1/);
    await page.click('#ud-go');
    await page.locator('#ud-msg', { hasText: 'sent, filled.' }).waitFor();
    assert.match(await page.textContent('#ud-msg'), /^"Up" in .*: sent, filled\./, 'the result names its own market');
    const { rows: [bet] } = await db.query(`SELECT market_slug, outcome, side, order_type, builder, source, status FROM polymarket_orders WHERE market_slug LIKE 'btc-updown-15m-%'`);
    assert.deepEqual([bet.outcome, bet.side, bet.order_type, bet.builder, bet.source, bet.status], ['Up', 'BUY', 'FAK', BUILDER, 'user', 'submitted']);
    assert.equal(JSON.parse(seen.order.body).order.builder, BUILDER);
    console.log('✔ Up or Down: the open window shown with its fee and rules, and a bet signed by the wallet');

    // A preparation answered after the coin changed is dropped: the card never offers to send an order for a coin it no
    // longer shows (#217 review).
    let release;
    const held = new Promise(r => { release = r; });
    const hold = async r => { if (r.request().method() === 'POST') await held; await r.continue(); };
    await page.route('**/v1/polymarket/orders', hold);
    const prepared = page.waitForResponse(r => r.url().endsWith('/v1/polymarket/orders') && r.request().method() === 'POST');
    await page.click('#ud-up');
    await page.selectOption('#ud-coin', 'eth');
    await page.locator('#ud-window', { hasText: 'ETH on Coinbase now' }).waitFor();
    release();
    await prepared;
    await page.waitForTimeout(200);
    assert.ok(await page.isHidden('#ud-go') && await page.isHidden('#ud-plan'), 'a Bitcoin preparation answered late is not offered under Ethereum');
    await page.unroute('**/v1/polymarket/orders', hold);

    // A slow read of the coin left behind never replaces the one now chosen.
    let releaseRead;
    const heldRead = new Promise(r => { releaseRead = r; });
    const holdRead = async r => { await heldRead; await r.continue(); };
    await page.route('**/v1/polymarket/updown?coin=sol*', holdRead);
    const solRead = page.waitForResponse(r => r.url().includes('/v1/polymarket/updown?coin=sol'));
    await page.selectOption('#ud-coin', 'sol');
    assert.ok(await page.isHidden('#ud-bet'), 'no bet while the chosen coin is still being read');
    await page.selectOption('#ud-coin', 'btc');
    await page.locator('#ud-window', { hasText: 'BTC on Coinbase now' }).waitFor();
    releaseRead();
    await solRead;
    await page.waitForTimeout(200);
    const after = await page.textContent('#ud-window');
    assert.match(after, /BTC on Coinbase now/);
    assert.doesNotMatch(after, /SOL on Coinbase now/, 'the late Solana read is dropped');
    assert.ok(await page.isVisible('#ud-bet'));
    await page.unroute('**/v1/polymarket/updown?coin=sol*', holdRead);
    console.log('✔ Up or Down: late reads and preparations for a coin no longer chosen are dropped');

    // Polymarket takes the order, but its answer can't be recorded: the fill is still shown as a fill, not an error, and
    // the order isn't offered again, so a second click can't send it twice (#217 review).
    let reports = 0;
    const failResult = r => { reports += 1; return r.fulfill({ status: 503, json: { error: 'unavailable' } }); };
    await page.route('**/v1/polymarket/orders/*/result', failResult);
    await page.click('#ud-up');
    await page.locator('#ud-plan', { hasText: 'Fees:' }).waitFor();
    const posts = seen.orders;
    await page.click('#ud-go');
    await page.locator('#ud-msg', { hasText: 'sent, filled.' }).waitFor({ timeout: 15000 });
    assert.equal(seen.orders, posts + 1, 'sent to Polymarket once');
    assert.equal(reports, 3, 'the report is tried three times');
    assert.ok(await page.isHidden('#ud-go') && await page.isHidden('#ud-plan'), 'the sent order is not offered again');
    assert.match(await page.textContent('#ud-msg'), /^"Up" in .*: sent, filled\. RektBull couldn't record it yet/);
    await page.unroute('**/v1/polymarket/orders/*/result', failResult);
    console.log('✔ Up or Down: an order is sent at most once, and a fill shows as a fill even when it can\'t be recorded');

    // The main form, the same way: a sent order is never offered again, and a fill whose answer can't be recorded is
    // still shown as a fill.
    await page.route('**/v1/polymarket/orders/*/result', failResult);
    await page.fill('#o-usd', '1');
    await page.click('#o-prepare');
    await page.locator('#o-plan', { hasText: 'Fees:' }).waitFor();
    const formPosts = seen.orders;
    await page.click('#o-go');
    await page.locator('#order-msg', { hasText: 'couldn\'t record it yet' }).waitFor({ timeout: 15000 });
    assert.equal(seen.orders, formPosts + 1, 'sent to Polymarket once');
    assert.ok(await page.isHidden('#o-go'), 'the sent order is not offered again');
    assert.match(await page.textContent('#order-msg'), /^Buy ".*" in .*: Sent: filled\. Polymarket has it/);
    await page.unroute('**/v1/polymarket/orders/*/result', failResult);

    // A report refused once is tried again, and recorded.
    let refusedOnce = false;
    const failOnce = r => { if (refusedOnce) return r.fallback(); refusedOnce = true; return r.fulfill({ status: 503, json: { error: 'unavailable' } }); };
    await page.route('**/v1/polymarket/orders/*/result', failOnce);
    await page.click('#o-prepare');
    await page.locator('#o-plan', { hasText: 'Fees:' }).waitFor();
    await page.click('#o-go');
    await page.locator('#order-msg', { hasText: /: Sent: filled\.$/ }).waitFor({ timeout: 15000 });
    const { rows: [lastForm] } = await db.query(`SELECT status, clob_status FROM polymarket_orders WHERE market_slug NOT LIKE '%-updown-%' ORDER BY created_at DESC LIMIT 1`);
    assert.deepEqual([lastForm.status, lastForm.clob_status], ['submitted', 'matched'], 'recorded on the second try');
    await page.unroute('**/v1/polymarket/orders/*/result', failOnce);

    // The connection drops while the order is with Polymarket, which may have it: it isn't offered again.
    const dropSend = r => { if (new URL(r.request().url()).pathname !== '/order') return r.fallback(); seen.orders += 1; return r.abort('connectionreset'); };
    await page.route('https://clob.polymarket.com/**', dropSend);
    await page.click('#o-prepare');
    await page.locator('#o-plan', { hasText: 'Fees:' }).waitFor();
    const dropPosts = seen.orders;
    await page.click('#o-go');
    await page.locator('#order-msg', { hasText: 'To try again, check the order again' }).waitFor();
    assert.equal(seen.orders, dropPosts + 1);
    assert.ok(await page.isHidden('#o-go'), 'an order that may have reached Polymarket is not offered again');
    await page.unroute('https://clob.polymarket.com/**', dropSend);
    console.log('✔ the main form: an order is sent at most once, and its answer is reported again until it\'s recorded');

    // A bet still being sent when the next one is prepared: its progress ("Sending to Polymarket…") never shows under the
    // new one, and its result, when it comes, names its own market (#217 review).
    // The first bet waits at Polymarket's region check while the second is prepared, then goes on: what it says next
    // ("Your wallet will show…", "Sending to Polymarket…") arrives under the second bet's plan.
    let releaseGeo;
    const heldGeo = new Promise(r => { releaseGeo = r; });
    let atGeo;
    const geoStarted = new Promise(r => { atGeo = r; });
    const holdGeo = async r => { atGeo(); await heldGeo; return r.fallback(); };
    let releaseSend;
    const heldSend = new Promise(r => { releaseSend = r; });
    let sending;
    const sendStarted = new Promise(r => { sending = r; });
    const holdSend = async r => { if (new URL(r.request().url()).pathname === '/order') { sending(); await heldSend; } return r.fallback(); };
    await page.route('https://polymarket.com/api/geoblock', holdGeo);
    await page.route('https://clob.polymarket.com/**', holdSend);
    await page.click('#ud-up');
    await page.locator('#ud-plan', { hasText: 'Fees:' }).waitFor();
    await page.click('#ud-go');
    await geoStarted;
    await page.click('#ud-down');
    await page.locator('#ud-plan', { hasText: '"Down" shares' }).waitFor();
    releaseGeo();
    await sendStarted;
    await page.waitForTimeout(100);
    assert.doesNotMatch(await page.textContent('#ud-msg'), /Sending to Polymarket|will show the order/, 'the first bet\'s progress is not shown under the second');
    releaseSend();
    await page.locator('#ud-msg', { hasText: 'sent, filled.' }).waitFor();
    assert.match(await page.textContent('#ud-msg'), /^"Up" in .*: sent, filled\./, 'the first bet\'s result names it');
    assert.ok(await page.isVisible('#ud-go'), 'the second bet is still offered');
    await page.unroute('https://clob.polymarket.com/**', holdSend);
    await page.unroute('https://polymarket.com/api/geoblock', holdGeo);
    console.log('✔ Up or Down: a bet\'s progress never shows under the next one, and its result names it');

    // An AI proposal: shown with its reasoning and sources; reviewing it fills in a limit order the user then signs.
    const { rows: [acct] } = await db.query('SELECT id FROM accounts WHERE wallet = $1', [wallet.address.toLowerCase()]);
    await db.query(`INSERT INTO passes (account_id, product, starts_at, ends_at) VALUES ($1, 'pro_30d', now(), now() + interval '30 days')`, [acct.id]);
    await require('../../src/forecasts/proposals').saveSettings(acct.id, { polymarket: true });
    const outcome0 = JSON.parse(m.outcomes)[0];
    const asset0 = JSON.parse(m.clobTokenIds)[0];
    const { rows: [f] } = await db.query(`INSERT INTO ai_forecasts (venue, stage, market, question, outcome, asset_id, ai_prob, market_prob, confidence, reasoning, sources, model, cost_usd)
      VALUES ('polymarket', 'research', $1, $2, $3, $4, 0.6, 0.02, 'medium', 'The evidence points higher than the price.', '["https://news.example/a"]', 'claude-sonnet-5-5', 0.12) RETURNING *`, [m.slug, m.question, outcome0, asset0]);
    await require('../../src/forecasts/proposals').offer(acct.id, { forecast: f, side: outcome0, assetId: asset0, priceLimit: 0.03, priceUsd: 0.25 });
    await page.reload();
    await page.locator('#ai-list', { hasText: 'The evidence points higher' }).waitFor();
    assert.match(await page.textContent('#ai-list'), /news\.example/);
    assert.match(await page.textContent('#ai-credits'), /AI credits/);
    assert.equal((await require('../../src/payments/aiAllowance').status(acct.id)).used_usd, 0, 'seeing a proposal is free');
    await page.getByRole('button', { name: 'Review the order ($0.25)' }).click();
    await page.locator('#order-msg', { hasText: 'Filled in from the AI proposal' }).waitFor();
    assert.equal(await page.inputValue('#o-type'), 'GTC');
    assert.equal(await page.inputValue('#o-price'), '0.03');
    assert.equal(await page.inputValue('#o-outcome'), asset0);
    const { rows: [pr] } = await db.query('SELECT id, status, paid_from FROM ai_proposals');
    assert.deepEqual([pr.status, pr.paid_from], ['approved', 'allowance']);
    assert.equal((await require('../../src/payments/aiAllowance').status(acct.id)).used_usd, 0.25, 'acting on it: $0.25 of AI credits');
    // The order from it carries RektBull's AI builder code, at its rates, and names the proposal.
    await page.fill('#o-size', '10');
    await page.click('#o-prepare');
    await page.locator('#o-plan', { hasText: 'Fees:' }).waitFor();
    assert.match(await page.textContent('#o-plan'), /1% of what fills when the order takes liquidity, 0\.5% when it rests/);
    const { rows: [ao] } = await db.query(`SELECT builder, source, rule_id FROM polymarket_orders WHERE source = 'rule'`);
    assert.deepEqual([ao.builder, ao.rule_id], [AI_BUILDER, pr.id]);
    await page.fill('#o-price', '0.05');
    await page.click('#o-prepare');
    await page.locator('#order-msg', { hasText: 'more than the proposal\'s limit' }).waitFor();
    console.log('✔ an AI proposal, reviewed into an order for the user to sign');

    // Automatic trading: every disclosure shown before signing; the user's own key authorizes RektBull's Session Key; stopping is one button.
    const sessionKey = ethers.Wallet.createRandom();
    Object.assign(env, { polymarketAutoEnabled: true, polymarketSessionAddress: sessionKey.address.toLowerCase() });
    routes.unshift(['/transactions/params', () => ({ nonce: '7' })], ['/session-signers/authorizations', () => ({ transactionID: 'rel-auth' })],
      ['/session-signers/revocations', () => ({ transactionID: 'rel-revoke' })], ['/account/transactions/', () => ({ state: 'STATE_CONFIRMED' })]);
    await page.reload();
    await page.locator('#auto-disclosures', { hasText: 'fixed term of 180 days' }).waitFor();
    await page.getByRole('button', { name: 'Connect Test Wallet' }).click();
    const told = await page.textContent('#auto-disclosures');
    for (const want of [/not onchain/, /The AI's entries: buys/, /Copies of traders you follow/, /at least \$25/, /AI builder fee of 1% of what fills/, /automation fee of 1% of what fills, at least \$0\.25/, /Polymarket wallet/, /checks your country/]) assert.match(told, want);
    await page.click('#auto-start');
    await page.locator('#auto-msg', { hasText: 'tick the box' }).waitFor();
    assert.equal((await db.query('SELECT COUNT(*)::int AS n FROM polymarket_sessions')).rows[0].n, 0, 'nothing prepared before the user accepts');
    await page.fill('#auto-max-order', '40'); await page.fill('#auto-max-day', '120'); await page.fill('#auto-days', '14');
    await page.check('#auto-accept');
    await page.click('#auto-start');
    await page.locator('#auto-session', { hasText: 'On.' }).waitFor({ timeout: 20000 });
    assert.match(await page.textContent('#auto-session'), /At most \$40 an order and \$120 in 24 hours, kept by RektBull's servers, not onchain/);
    const { rows: [b] } = await db.query(`SELECT * FROM polymarket_batches WHERE kind = 'session_authorize'`);
    assert.equal(b.status, 'confirmed');
    assert.equal(b.detail.session_signer, sessionKey.address.toLowerCase());
    assert.equal(ethers.AbiCoder.defaultAbiCoder().decode(['address', 'uint256'], '0x' + b.calls[0].data.slice(10))[0], sessionKey.address, 'authorizes RektBull\'s key, nothing else');
    await page.click('#auto-stop');
    await page.locator('#auto-session', { hasText: 'revoked' }).waitFor({ timeout: 20000 });
    const { rows: [rv] } = await db.query(`SELECT status FROM polymarket_batches WHERE kind = 'session_revoke'`);
    assert.equal(rv.status, 'confirmed');
    console.log('✔ automatic trading: disclosed, authorized by the user\'s key, stopped with one button');

    // Copy trading: Polymarket's leaderboard, a trader looked up and followed, their trade shown, and copied with a tap:
    // the user's own wallet signs it, with the main builder code, and the browser sends it.
    const LEADER = '0x' + '1e'.repeat(20);
    env.polymarketCopyEnabled = true;
    let leaderTrades = [];
    routes.unshift(['/v2/leaderboard', () => ({ data: [{ rank: 1, user_id: LEADER, user_name: 'Whale', pnl: 12345, volume: 99999, verified: true }] })],
      ['/v2/trades', () => ({ data: leaderTrades, pagination: { next_cursor: null } })]);
    await page.reload();
    await page.locator('#copy-leaders', { hasText: 'Whale' }).waitFor();
    assert.match(await page.textContent('#copy-leaders-note'), /Polymarket's board/);
    assert.match(await page.textContent('#copy-disclosures'), /not onchain/);
    assert.match(await page.textContent('#copy-disclosures'), /doesn't vet traders/);
    await page.locator('#copy-leaders button', { hasText: 'Look' }).click();
    await page.locator('#cp-trader', { hasText: 'Whale' }).waitFor();
    assert.equal(await page.inputValue('#cp-leader'), LEADER);
    assert.equal(await page.isDisabled('#cp-auto'), true, 'automatic copies need the automatic-trading key');
    // Thin books: a market risk for automatic copies, opted into per trader, with its notice, asked once more.
    assert.match(await page.textContent('#cp-thin-notice'), /a trader can set that price themselves/);
    await page.check('#cp-thin');
    let asked = '';
    page.once('dialog', d => { asked = d.message(); d.accept(); });
    await page.click('#cp-follow');
    await page.locator('#copy-msg', { hasText: 'Following' }).waitFor();
    await page.locator('#copy-follows', { hasText: 'Whale' }).waitFor();
    assert.match(asked, /also where the book is thin/);
    assert.match(await page.textContent('#copy-follows'), /also in thin books/);
    leaderTrades = [{ transaction_hash: '0x' + 'cd'.repeat(32), side: 'BUY', size: 1000, price: 0.02, timestamp: Math.floor(Date.now() / 1000) + 1, token_id: asset0, slug: m.slug, outcome: outcome0, title: m.question }];
    assert.equal(await require('../../src/polymarket/copy').watch(LEADER), 1);
    await page.reload();
    await page.locator('#copy-signals button', { hasText: 'Copy' }).waitFor();
    await page.locator('#copy-signals button', { hasText: 'Copy' }).click();
    await page.locator('#copy-msg', { hasText: 'Connect your wallet first' }).waitFor(); // asked before anything is prepared
    await page.getByRole('button', { name: 'Connect Test Wallet' }).click();
    seen.order = null;
    page.once('dialog', d => d.accept('2'));
    await page.locator('#copy-signals button', { hasText: 'Copy' }).click();
    // The final message, not "Sent: filled. Recording it at RektBull…" shown while the answer is still being recorded.
    await page.locator('#copy-msg', { hasText: /Sent: filled\.$/ }).waitFor({ timeout: 20000 });
    const cb = JSON.parse(seen.order.body);
    assert.equal(cb.order.builder, BUILDER, 'a one-tap copy carries the main builder code');
    const { rows: [co] } = await db.query(`SELECT source, copy_signal_id, status FROM polymarket_orders WHERE source = 'copy'`);
    assert.equal(co.status, 'submitted'); assert.ok(co.copy_signal_id);
    console.log('✔ copy trading: a trader found, followed, and their trade copied with a tap, signed by the wallet');
    // A save sends the follow as the page showed it, every setting the server checks (the filters without a field too), so
    // one from a page older than another save is refused (the server's side: test/polymarketCopy.test.js). Answered here,
    // not by the server, to stay within its rate limit.
    let put = null;
    await page.route('**/v1/polymarket/copy/follows/*', r => {
      if (r.request().method() !== 'PUT') return r.fallback();
      put = JSON.parse(r.request().postData());
      return r.fulfill({ status: 409, json: { error: 'changed', message: 'This follow was changed elsewhere since this page showed it.' } });
    });
    await page.locator('#copy-follows button', { hasText: 'Save' }).click();
    await page.locator('#copy-msg', { hasText: 'changed elsewhere' }).waitFor();
    const { rows: [fl] } = await db.query(`SELECT * FROM polymarket_copy_follows WHERE leader = $1 AND status = 'active'`, [LEADER]);
    assert.deepEqual(put.seen, { order_usd: Number(fl.order_usd), max_over_cents: Number(fl.max_over_cents), automatic: fl.automatic, follow_sells: fl.follow_sells,
      alerts: fl.alerts, thin_books: fl.thin_books, min_hours_left: Number(fl.min_hours_left), min_leader_usd: Number(fl.min_leader_usd), label: fl.label });
    await page.unroute('**/v1/polymarket/copy/follows/*');
    console.log('✔ copy trading: a save sends the follow as the page showed it');
    assert.deepEqual(errors, []);
    console.log('ok: the Predictions page');
  } finally {
    await browser.close();
    server.close();
    await db.getPool().end();
  }
})().catch(err => { console.error(err); process.exit(1); });
