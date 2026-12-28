/**
 * Drives /trade in a real browser (Playwright's Chromium) with a stand-in
 * wallet injected as an EIP-6963 provider, against a test server with 0x
 * and the token check faked. Needs a database:
 *
 *   TEST_DATABASE_URL=postgres://… node test/browser/tradePage.js
 *
 * Not part of `npm test` (it needs a browser). Exits non-zero on failure.
 */
const assert = require('node:assert/strict');
const { ethers } = require('ethers');
const zeroexCall = require('../helpers/zeroexCall');

const DB = process.env.TEST_DATABASE_URL;
if (!DB) { console.error('set TEST_DATABASE_URL'); process.exit(1); }
const AH = '0x0000000000001ff3684f28c67538d4d072c22734';
const TOKEN = '0x' + '7a'.repeat(20);

// One visitor here does in a minute what a person does in an afternoon (each network switch re-checks the trade and reads
// its chart): the API's per-visitor limit is raised to match, as for the predictions page's script.
Object.assign(process.env, { DATABASE_URL: DB, JWT_SECRET: 'test', API_RATE_LIMIT_PER_MINUTE: '600', TRADING_ENABLED: 'true', SWAP_FEE_WALLET_EVM: '0x' + 'fe'.repeat(20), ZEROEX_API_KEY: 'test', SESSION_KEY_ADDRESS: '0x' + '5e'.repeat(20) });

(async () => {
  const db = require('../../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../../src/config/migrate').migrate();
  require('../../src/services/dueDiligence').quickCheck = async () => ({ verdict: 'high', flags: [{ id: 'upgradeable', severity: 'high', title: 'Its code can be replaced (a proxy)', evidence: 'Implementation: 0xabc' }] });
  const quoted = []; // 0x's transactions, as quoted
  require('../../src/trade/zeroex').setSettlers(async () => [zeroexCall.SETTLER]); // 0x's registry, as the server reads it (TD-1)
  require('../../src/trade/zeroex').setTransport(async (path, params) => (params.sellToken.toLowerCase() === TOKEN
    ? (params.buyToken.toLowerCase() === '0x55d398326f99059ff775485246999027b3197955' // BNB Chain's USDT has 18 decimals
      ? { liquidityAvailable: true, sellAmount: params.sellAmount, buyAmount: String(97n * 10n ** 18n), minBuyAmount: String(96n * 10n ** 18n) }
      : { liquidityAvailable: true, sellAmount: params.sellAmount, buyAmount: '97000000', minBuyAmount: '96000000' })
    : { liquidityAvailable: true, sellAmount: params.sellAmount, buyAmount: '1000000', minBuyAmount: '990000', issues: { allowance: { spender: AH } }, transaction: { to: AH, data: (quoted.push(zeroexCall({ taker: params.taker, sellToken: params.sellToken, sellAmount: params.sellAmount, buyToken: params.buyToken, minBuyAmount: '990000' })), quoted.at(-1)), value: '0', gas: '200000' } }));

  // No launchpad and no young-token check here (both would read live chains).
  require('../../src/services/launchpads').identify = async () => ({ launchpad: null });
  require('../../src/trade/virtualsControls').isAgentToken = async () => false; // not an AgentToken: no real Base node
  // The token's chart (docs/CHARTS.md): its main pool from DexScreener, 48 hourly candles from GeckoTerminal, the last closing at 2.
  const dexscreener = require('../../src/providers/dexscreener');
  const realMarket = dexscreener.market;
  dexscreener.market = async (c, t) => (t.toLowerCase() === TOKEN.toLowerCase() ? { source: 'DexScreener', main_pair: { dex: 'uniswap', address: '0x' + '9e'.repeat(20), quote: 'WETH' } } : realMarket(c, t));
  const chartReads = [];
  require('../../src/providers/geckoterminal').candles = async (c, pool, token, size) => {
    chartReads.push({ c, pool, token, size });
    const now = Math.floor(Date.now() / 1000);
    return Array.from({ length: 48 }, (_, i) => { const o = 2 * (1 + Math.sin(i / 6) * 0.05); const cl = i === 47 ? 2 : o * (1 + (i % 3 - 1) * 0.01); return [now - (48 - i) * 3600, o, Math.max(o, cl) * 1.002, Math.min(o, cl) * 0.998, cl, 5000 + i]; });
  };
  require('../../src/services/launches').forTrade = async () => ({ young: false, risk: 'ok', detail: 'its first pool opened 30 days ago (test)' });
  // The chain's fees, as a stand-in: Fast offers 1 gwei on top of a 5 gwei base fee.
  require('../../src/trade/fees').suggest = async (chain, speed) => (speed === 'standard' ? { speed, none: 'Your wallet chooses the fee.' } : chain === 'arbitrum'
    ? { speed, none: 'Arbitrum orders transactions as they arrive.' }
    : { speed, max_priority_fee_per_gas: speed === 'fast' ? '0x3b9aca00' : '0x77359400', max_fee_per_gas: '0x2cb417800', base_fee_per_gas: '0x12a05f200', source: 'stand-in' });
  // "Stop all automatic trading": the plan permissions.stop gives, as a stand-in (it reads Base Sepolia), so the page's
  // part is what's driven here: it sends each call from the wallet and lists what only a Safe can send (TS2-1, TS2-2).
  const stops = [];
  let ownerLeft = false; // the next plan: a Safe the wallet no longer owns, its session still live
  const permissions = require('../../src/trade/permissions');
  permissions.stop = async (account, chainId) => {
    stops.push({ wallet: account.wallet, chainId });
    const n = require('../../src/trade/networks').network(chainId);
    const I = new ethers.Interface(['function revoke()', 'function incrementNonce(address)', 'function revokeFor(address)']);
    const safe = '0x' + '42'.repeat(20);
    if (ownerLeft) {
      return { chain_id: chainId, other_chains: [], revoked: [], calls: [],
        safe_calls: [{ safe, by: 'owner', to: n.safeModule, data: I.encodeFunctionData('revokeFor', [safe]), step: 'Your signed-in wallet is no longer an owner of this Safe, and its session is still live: one of its current owners sends this from their own wallet to end it', value: '0x0' }] };
    }
    return {
      chain_id: chainId, other_chains: [8453], revoked: [],
      calls: [
        { to: n.router, data: I.encodeFunctionData('revoke', []), step: 'Clear your limits on the Trade Router', value: '0x0' },
        { to: n.mm.NonceEnforcer, data: I.encodeFunctionData('incrementNonce', [n.delegationManager]), step: 'End every delegation you signed for automatic trading (MetaMask\'s nonce)', value: '0x0' },
        { to: n.safeModule, data: I.encodeFunctionData('revokeFor', [safe]), step: 'End your Safe\'s session on the RektBull Safe Module', value: '0x0' },
      ],
      safe_calls: [{ safe, by: 'safe', to: n.router, data: I.encodeFunctionData('revoke', []), step: 'Submit from the Safe itself: clear its limits on the Trade Router', value: '0x0' }],
    };
  };
  const { createApp } = require('../../src/app');
  const server = createApp().listen(0);
  require('../helpers/feeWallet')(); // the fee wallet: an ordinary account (no RPC reads)
  const url = `http://127.0.0.1:${server.address().port}`;

  const wallet = ethers.Wallet.createRandom();
  const { chromium } = require('playwright');
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const sent = [];
  // The stand-in wallet: signs with a test key, sends nothing anywhere.
  await page.exposeFunction('__sign', async hex => wallet.signMessage(ethers.getBytes(hex)));
  await page.exposeFunction('__sent', tx => { sent.push(tx); return '0x' + String(sent.length).padStart(64, '0'); });
  await page.addInitScript(addr => {
    let chainId = '0x1';
    const known = new Set(['0x1', '0x2105', '0xa4b1', '0x14a34']); // BNB Chain isn't, until it's added
    window.__added = [];
    // Each guard check (between its chainChanged listener going on and off): how often it read the chain and the registry.
    window.__checks = [];
    const provider = {
      on: ev => { if (ev === 'chainChanged') window.__check = { reads: 0, calls: 0 }; },
      removeListener: ev => { if (ev === 'chainChanged' && window.__check) { window.__checks.push(window.__check); window.__check = null; } },
      request: async ({ method, params }) => {
        if (window.__check && method === 'eth_chainId') window.__check.reads++;
        if (window.__check && method === 'eth_call') window.__check.calls++;
        if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [addr];
        if (method === 'eth_chainId') return window.__hangChainAfterCall && window.__callSeen ? new Promise(() => {}) : chainId; // a wallet that stops answering
        if (method === 'eth_call') window.__callSeen = true;
        if (method === 'wallet_switchEthereumChain') {
          if (!known.has(params[0].chainId)) throw Object.assign(new Error('Unrecognized chain ID'), { code: 4902 });
          chainId = params[0].chainId; return null;
        }
        if (method === 'wallet_addEthereumChain') { window.__added.push(params[0]); known.add(params[0].chainId); chainId = params[0].chainId; return null; }
        if (method === 'personal_sign') return window.__sign(params[0]);
        if (method === 'eth_signTypedData_v4') return '0x' + '00'.repeat(65);
        if (method === 'wallet_sendCalls') throw Object.assign(new Error('Method not supported'), { code: 4200 });
        // 0x's registry, as the wallet's network answers it: test/helpers/zeroexCall.js's Settler (the guard confirms it).
        if (method === 'eth_call' && window.__moveOnCall) { window.__moveOnCall = false; chainId = '0xa4b1'; } // the user switches network mid-check
        if (method === 'eth_call' && window.__hangAt && window.__n >= window.__hangAt) return new Promise(() => {}); // a read the wallet never answers
        if (method === 'eth_call' && params[0].to.toLowerCase() === '0x00000000000004533fe15556b1e086bb1a72ceae') return '0x' + '00'.repeat(12) + (window.__otherSettler || (window.__flipAt && window.__n >= window.__flipAt) ? '77'.repeat(20) : '5e'.repeat(19) + '01');
        if (method === 'eth_sendTransaction') { window.__n = (window.__n || 0) + 1; return window.__sent(params[0]); }
        if (method === 'eth_getTransactionReceipt') return { status: window.__failHash === params[0] ? '0x0' : '0x1' };
        throw new Error('stand-in wallet: ' + method);
      },
    };
    window.addEventListener('eip6963:requestProvider', () => window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: { info: { uuid: 'test', name: 'Test Wallet' }, provider } })));
  }, wallet.address);

  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });

  try {
    await page.goto(url + '/trade');
    await page.getByRole('button', { name: 'Connect Test Wallet' }).click();
    await page.getByRole('button', { name: 'Sign in with this wallet' }).click();
    await page.getByText('Signed in.').waitFor();
    console.log('✔ connect and sign in with the wallet');

    assert.equal(await page.isVisible('#fraction-wrap'), false, 'the sell share is hidden on a buy');
    assert.deepEqual(await page.$$eval('#presets button', b => b.map(x => x.textContent)), ['Buy $25', 'Buy $50', 'Buy $100']);
    const sentNow = async n => { for (let i = 0; i < 100 && sent.length < n; i++) await page.waitForTimeout(100); assert.equal(sent.length, n); };
    // Ticking the risks box previews again with the risks confirmed, and the plan that comes back replaces the box. So
    // it's clicked, not check()ed: check() looks at the box once more after its click, and when that preview is quicker
    // than the look, finds the box gone and waits for it until it times out. What shows the tick took is the preview it
    // sends, with the risks confirmed (and then the plan each caller waits for).
    const confirmRisks = async () => {
      const confirmed = page.waitForRequest(r => r.method() === 'POST' && new URL(r.url()).pathname === '/v1/trading/preview' && r.postDataJSON()?.acknowledge_risks?.includes('upgradeable'));
      await page.click('#ack');
      await confirmed;
    };
    await page.fill('#amount', '100');
    await page.fill('#token', TOKEN);
    // The checks run as soon as the token is in; high risks must be read and confirmed before anything can be bought.
    await page.getByText('high risk').first().waitFor();
    assert.equal(await page.isDisabled('#go'), true, 'nothing to click until the risks are confirmed');
    await confirmRisks();
    await page.getByText('RektBull fee:').waitFor();
    assert.match(await page.textContent('#plan'), /Buy \$100\.00 of 0x7a7a/);
    assert.match(await page.textContent('#plan-age'), /Checked \d+ s ago/);
    assert.equal(await page.textContent('#go'), 'Buy $100');
    assert.equal(sent.length, 0, 'nothing is sent before the click');
    console.log('✔ preview: the checks run as soon as the token is in; high risks must be confirmed; the plan shows the checks and the 1% fee');
    // The token's chart, under the token: its main pool's candles, read once the address is in, with its source.
    await page.locator('#t-chart .plot svg').waitFor();
    assert.equal(await page.textContent('#t-chart h3'), 'Its price on Base');
    assert.ok(await page.locator('#t-chart .plot svg rect').count() >= 40, 'the candles are drawn');
    assert.match(await page.textContent('#t-chart .source'), /GeckoTerminal \(its most liquid pool, in US dollars\)/);
    assert.match(await page.textContent('#t-chart .axis-x'), /: 2$/, 'the last close');
    assert.deepEqual(await page.$$eval('#t-chart [data-size]', b => b.map(x => x.dataset.size)), ['1m', '5m', '1h', '1d']);
    assert.deepEqual(chartReads.at(-1), { c: 'base', pool: '0x' + '9e'.repeat(20), token: TOKEN, size: '1h' });
    assert.equal(await page.locator('#t-chart .lvl').count(), 0, 'no lines where exits aren\'t offered');
    console.log('✔ chart: the token\'s candles from its main pool, with their source, once the address is in');

    // Kept fresh (the fast click): while the page is in use, a preview 20 s old is checked again quietly, with no
    // "Checking…", so the click trades on a fresh one at once. Here the preview the page gets says it's 21 s old.
    let aged = 0;
    await page.route('**/v1/trading/preview', async route => {
      const res = await route.fetch();
      const body = await res.json();
      if (aged++ === 0) body.quoted_at = new Date(Date.now() - 21000).toISOString();
      await route.fulfill({ response: res, json: body });
    });
    const isPreview = r => r.method() === 'POST' && new URL(r.url()).pathname === '/v1/trading/preview';
    const first21 = page.waitForRequest(isPreview);
    await page.$eval('#amount', e => e.dispatchEvent(new Event('input', { bubbles: true })));
    await first21;
    await page.locator('#plan', { hasText: /Buy \$100\.00 of 0x7a7a/ }).waitFor();
    await page.mouse.move(5, 5); // the user is on the page
    await page.waitForRequest(isPreview, { timeout: 5000 });
    assert.notEqual(await page.textContent('#trade-msg'), 'Checking…', 'a quiet refresh says nothing');
    for (let i = 0; aged < 2 && i < 50; i++) await page.waitForTimeout(100); // the refresh has been answered
    await page.waitForTimeout(1500); // and stays the only one while that preview is fresh
    assert.equal(aged, 2, 'one refresh, then no more while it\'s fresh');
    await page.unroute('**/v1/trading/preview');
    console.log('✔ kept fresh: a preview 20 s old is checked again quietly while the page is in use');

    // A quiet refresh still on its way when the click comes isn't what the click trades on: the click trades on the
    // preview that was on screen when it was made (#249 review). Here that preview is 21 s old, and its refresh takes 1.5 s.
    let shownSeen = null, refreshSeen = null, round = 0;
    await page.route('**/v1/trading/preview', async route => {
      const res = await route.fetch();
      const body = await res.json();
      const n = round++;
      if (n === 0) { body.quoted_at = new Date(Date.now() - 21000).toISOString(); shownSeen = body.seen; }
      if (n === 1) { refreshSeen = body.seen; await new Promise(r => setTimeout(r, 1500)); }
      await route.fulfill({ response: res, json: body });
    });
    const shownRead = page.waitForRequest(isPreview);
    await page.$eval('#amount', e => e.dispatchEvent(new Event('input', { bubbles: true })));
    await shownRead;
    for (let i = 0; !shownSeen && i < 50; i++) await page.waitForTimeout(100);
    await page.locator('#plan', { hasText: /Buy \$100\.00 of 0x7a7a/ }).waitFor();
    await page.mouse.move(8, 8);
    await page.waitForRequest(isPreview, { timeout: 5000 }); // the quiet refresh is on its way
    const traded = page.waitForRequest(r => r.method() === 'POST' && new URL(r.url()).pathname === '/v1/trading/trades');
    await page.click('#go');
    const seenTraded = (await traded).postDataJSON().seen;
    assert.ok(refreshSeen && JSON.stringify(refreshSeen) !== JSON.stringify(shownSeen), 'the refresh brought other terms');
    assert.deepEqual(seenTraded, shownSeen, 'the click traded on the preview on screen when it was made');
    await page.unroute('**/v1/trading/preview');
    console.log('✔ a quiet refresh landing after the click: the click trades on the preview that was on screen');

    await sentNow(2);
    await page.locator('#trade-msg', { hasText: 'RektBull will confirm it onchain' }).waitFor();
    assert.equal(sent[0].to.toLowerCase(), '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913');
    assert.equal(sent[1].to.toLowerCase(), AH);
    assert.ok(quoted.includes(sent[1].data), '0x\'s transaction, exactly as quoted');
    await page.getByText('submitted').first().waitFor();
    const { rows: [first] } = await db.query('SELECT plan FROM trade_proposals ORDER BY created_at DESC LIMIT 1');
    assert.equal(first.plan.one_click, true);
    assert.equal(first.plan.timing.previewed, true);
    assert.ok(first.plan.timing.click_to_prompt_ms >= 0 && first.plan.timing.click_to_prompt_ms < 10000, JSON.stringify(first.plan.timing));
    // The page's own times: the checks as it waited for them, and the signing guard (this wallet has no batched calls,
    // so its prompt came after the guard checked again), both inside the click's time to the wallet.
    const pt = first.plan.timing.page;
    assert.ok(Number.isInteger(pt.checks_ms) && Number.isInteger(pt.guard_ms), JSON.stringify(first.plan.timing));
    assert.ok(first.plan.timing.click_to_prompt_ms >= pt.checks_ms, JSON.stringify(first.plan.timing));
    assert.ok(Number.isInteger(first.plan.timing.steps.quote), 'each check\'s own time');
    console.log(`✔ one click: straight to the wallet (approval of USDC to AllowanceHolder, then the swap) in ${first.plan.timing.click_to_prompt_ms} ms; the trade shows as submitted`);

    // Only the terms on screen when the click began are traded on at once (#249 review, second pass). A preset clicked
    // with no preview on screen, waiting on the one still coming, shows it and asks for another click; so does a click
    // whose trade is edited while it waits, even with a fresh preview shown when it began.
    const trades = [];
    const onTrade = r => { if (r.method() === 'POST' && new URL(r.url()).pathname === '/v1/trading/trades') trades.push(r); };
    page.on('request', onTrade);
    // A fresh preview first, so no quiet refresh starts during the case; then every preview takes 1.5 s.
    const freshRead = page.waitForResponse(r => isPreview(r.request()));
    await page.$eval('#amount', e => e.dispatchEvent(new Event('input', { bubbles: true })));
    await freshRead;
    await page.locator('#plan', { hasText: /Buy \$100\.00 of 0x7a7a/ }).waitFor();
    await page.route('**/v1/trading/preview', async route => {
      const res = await route.fetch();
      const body = await res.json();
      await new Promise(r => setTimeout(r, 1500));
      await route.fulfill({ response: res, json: body });
    });
    const coming = page.waitForRequest(isPreview);
    await page.$eval('#amount', e => e.dispatchEvent(new Event('input', { bubbles: true })));
    await coming; // no preview on screen, one on its way
    // The main button waits for a preview of a buy; a preset doesn't.
    assert.equal(await page.$eval('#go', b => b.disabled), true);
    await page.locator('#presets button', { hasText: 'Buy $100' }).click();
    await page.locator('#trade-msg', { hasText: 'Click again to trade' }).waitFor();
    await page.locator('#plan', { hasText: /Buy \$100\.00 of 0x7a7a/ }).waitFor();
    await page.waitForTimeout(500);
    assert.equal(trades.length, 0, 'the preview that landed after the click is shown, not traded on');
    await page.unroute('**/v1/trading/preview');
    console.log('✔ a preset clicked with no preview on screen: the preview that lands is shown, and needs another click');

    let edit = 0;
    await page.route('**/v1/trading/preview', async route => {
      const res = await route.fetch();
      const body = await res.json();
      const n = edit++;
      if (n === 0) body.quoted_at = new Date(Date.now() - 21000).toISOString();
      if (n === 1) await new Promise(r => setTimeout(r, 1500));
      await route.fulfill({ response: res, json: body });
    });
    const read0 = page.waitForRequest(isPreview);
    await page.$eval('#amount', e => e.dispatchEvent(new Event('input', { bubbles: true })));
    await read0;
    await page.locator('#plan', { hasText: /Buy \$100\.00 of 0x7a7a/ }).waitFor();
    await page.mouse.move(11, 11);
    await page.waitForRequest(isPreview, { timeout: 5000 }); // a quiet refresh on its way, a fresh preview on screen
    await page.click('#go');
    await page.fill('#amount', '50'); // edited while the click waits
    await page.locator('#trade-msg', { hasText: 'Click again to trade' }).waitFor();
    await page.locator('#plan', { hasText: /Buy \$50\.00 of 0x7a7a/ }).waitFor();
    await page.waitForTimeout(500);
    assert.equal(trades.length, 0, 'the click doesn\'t carry the edited trade on the earlier preview');
    await page.unroute('**/v1/trading/preview');
    page.off('request', onTrade);
    await page.fill('#amount', '100');
    await page.locator('#plan', { hasText: /Buy \$100\.00 of 0x7a7a/ }).waitFor();
    console.log('✔ a trade edited while the click waits: shown again, and needs another click');

    // A sale edited while the click waits, whose new check then fails, isn't sent either: a sale goes ahead without its
    // check only as it was when the click began (#249 review, third pass). The page's background refresh says it's one.
    let sale = 0, refreshBody = null;
    await page.route('**/v1/trading/preview', async route => {
      const n = sale++;
      if (n >= 2) return route.fulfill({ status: 502, json: { error: 'upstream', message: '0x didn\'t answer' } });
      // The test wallet holds none of the token, so the sale's preview stands in: the buy's, as a sale.
      const res = await route.fetch({ postData: JSON.stringify({ ...route.request().postDataJSON(), side: 'buy', amount_usd: 100, acknowledge_risks: ['upgradeable'] }) });
      const body = await res.json();
      Object.assign(body, { side: 'sell', seen: { ...body.seen, side: 'sell' } });
      if (n === 0) body.quoted_at = new Date(Date.now() - 21000).toISOString();
      if (n === 1) { refreshBody = route.request().postDataJSON(); await new Promise(r => setTimeout(r, 1500)); }
      await route.fulfill({ response: res, json: body });
    });
    page.on('request', onTrade);
    const saleRead = page.waitForResponse(r => isPreview(r.request()));
    await page.selectOption('#side', 'sell');
    assert.equal((await saleRead).status(), 200);
    await page.waitForFunction(() => !document.getElementById('go').disabled);
    await page.mouse.move(12, 12);
    await page.waitForRequest(isPreview, { timeout: 5000 }); // the quiet refresh on its way
    await page.click('#go');
    await page.fill('#fraction', '10'); // edited while the click waits
    await page.locator('#trade-msg', { hasText: 'You changed this sale while it was being checked' }).waitFor();
    await page.waitForTimeout(500);
    assert.equal(trades.length, 0, 'the edited sale isn\'t sent without a check');
    assert.equal(refreshBody?.refresh, true, 'the background refresh is marked, so it doesn\'t take the capacity kept for exits');
    await page.unroute('**/v1/trading/preview');
    // A preset picked while a click waits on its own check is an edit too: "Sell 50%" while a 100% sale is being checked,
    // and that check fails, never sends the 100% (#249 review, fourth pass). The preview shown is too old to trade on and
    // its quiet refresh fails (which stops refreshes until the trade changes), so the click checks the sale itself.
    await page.fill('#fraction', '100');
    sale = 0;
    await page.route('**/v1/trading/preview', async route => {
      const n = sale++;
      if (n === 1) return route.fulfill({ status: 502, json: { error: 'upstream', message: '0x didn\'t answer' } });
      if (n >= 2) { await new Promise(r => setTimeout(r, 1500)); return route.fulfill({ status: 502, json: { error: 'upstream', message: '0x didn\'t answer' } }); }
      const res = await route.fetch({ postData: JSON.stringify({ ...route.request().postDataJSON(), side: 'buy', amount_usd: 100, acknowledge_risks: ['upgradeable'] }) });
      const body = await res.json();
      Object.assign(body, { side: 'sell', seen: { ...body.seen, side: 'sell' }, quoted_at: new Date(Date.now() - 35000).toISOString() });
      await route.fulfill({ response: res, json: body });
    });
    const quietFailed = page.waitForResponse(r => isPreview(r.request()) && r.status() === 502, { timeout: 10000 });
    await page.selectOption('#side', 'buy');
    await page.selectOption('#side', 'sell');
    await quietFailed;
    await page.waitForFunction(() => !document.getElementById('go').disabled);
    const beforeSale = trades.length;
    const ownCheck = page.waitForRequest(isPreview, { timeout: 5000 });
    await page.click('#go');
    await ownCheck; // the click's own check of the 100% sale, on its way
    await page.locator('#presets button', { hasText: 'Sell 50%' }).click();
    await page.waitForTimeout(4000);
    const fractions = trades.slice(beforeSale).map(r => r.postDataJSON()?.sell_fraction);
    assert.ok(!fractions.includes(1), `the waiting 100% sale isn't sent after "Sell 50%" (sent: ${JSON.stringify(fractions)})`);
    // And a check of the earlier fraction, landing after a preset, isn't shown as this sale's: "Sell 100%" while a 50%
    // sale is being checked checks the 100% sale itself, rather than showing the 50% check for a click to trade on.
    await page.unroute('**/v1/trading/preview');
    const checkedFractions = [];
    await page.route('**/v1/trading/preview', async route => {
      checkedFractions.push(route.request().postDataJSON()?.sell_fraction);
      await new Promise(r => setTimeout(r, 1500));
      const res = await route.fetch({ postData: JSON.stringify({ ...route.request().postDataJSON(), side: 'buy', amount_usd: 100, acknowledge_risks: ['upgradeable'] }) });
      const body = await res.json();
      Object.assign(body, { side: 'sell', seen: { ...body.seen, side: 'sell' } });
      await route.fulfill({ response: res, json: body });
    });
    const halfCheck = page.waitForRequest(r => isPreview(r) && r.postDataJSON()?.sell_fraction === 0.5, { timeout: 5000 });
    await page.fill('#fraction', '50');
    await halfCheck; // the 50% sale's check, on its way
    const before100 = trades.length;
    const wholeCheck = page.waitForRequest(r => isPreview(r) && r.postDataJSON()?.sell_fraction === 1, { timeout: 6000 }).catch(() => null);
    await page.locator('#presets button', { hasText: 'Sell 100%' }).click();
    assert.ok(await wholeCheck, `"Sell 100%" checks the 100% sale, not the 50% check landing meanwhile (checked: ${JSON.stringify(checkedFractions)})`);
    await page.locator('#trade-msg', { hasText: 'Click again to trade' }).waitFor();
    assert.equal(trades.length, before100, 'nothing is sent before the 100% sale is shown');
    await page.unroute('**/v1/trading/preview');
    page.off('request', onTrade);
    await page.fill('#fraction', '100');
    await page.selectOption('#side', 'buy');
    await page.locator('#ack').waitFor(); // the stand-in token check's high risk, confirmed again after the side switch
    await confirmRisks();
    await page.locator('#plan', { hasText: /Buy \$100\.00 of 0x7a7a/ }).waitFor();
    console.log('✔ a sale edited while the click waits, its new check failing: not sent, and needs another click');

    // BNB Chain: its own base assets; a wallet that doesn't have the chain is asked to add it.
    await page.selectOption('#chain', 'bsc');
    assert.deepEqual(await page.$$eval('#base option', o => o.map(x => x.textContent)), ['USDT', 'USDC', 'BNB', 'WBNB']);
    assert.equal(await page.inputValue('#base'), 'USDC', 'the asset picked on Base is kept where BNB Chain has it too');
    await page.selectOption('#base', 'USDT');
    await page.locator('#plan', { hasText: /Buy \$100\.00 of 0x7a7a.* with USDT on BNB Chain/ }).waitFor();
    await page.click('#go');
    await sentNow(4);
    const added = await page.evaluate(() => window.__added);
    assert.deepEqual(added.map(a => [a.chainId, a.chainName, a.nativeCurrency.symbol]), [['0x38', 'BNB Smart Chain', 'BNB']]);
    assert.equal(sent[2].to.toLowerCase(), '0x55d398326f99059ff775485246999027b3197955', 'USDT on BNB Chain approved');
    assert.equal(sent[3].to.toLowerCase(), AH);
    await page.locator('#trade-msg', { hasText: 'RektBull will confirm it onchain' }).waitFor();
    console.log('✔ BNB Chain: USDT, USDC, BNB and WBNB; a wallet without the chain is asked to add it; approve then swap');

    // Monad, one of the chains added by measured volume (docs/CHAINS.md): its own bases, the same checked plan,
    // and a protected-sending note that says what RektBull hasn't reviewed. Then back to BNB Chain for the presets.
    await page.selectOption('#chain', 'monad');
    assert.deepEqual(await page.$$eval('#base option', o => o.map(x => x.textContent)), ['USDC', 'USDT0', 'MON', 'WMON']);
    await page.selectOption('#base', 'USDC');
    await page.locator('#plan', { hasText: /Buy \$100\.00 of 0x7a7a.* with USDC on Monad/ }).waitFor();
    await page.locator('#p-note', { hasText: 'hasn\'t reviewed a private network for Monad' }).waitFor();
    await page.locator('#t-chart .msg', { hasText: 'Charts here cover Base, Ethereum, Arbitrum, BNB Chain, Solana so far.' }).waitFor();
    assert.equal(await page.locator('#t-chart .plot svg').count(), 0, 'no chart drawn from another network\'s candles');
    assert.equal(sent.length, 4, 'nothing sent by looking');
    await page.selectOption('#chain', 'bsc');
    await page.selectOption('#base', 'USDT');
    await page.locator('#plan', { hasText: /with USDT on BNB Chain/ }).waitFor();
    await page.locator('#t-chart h3', { hasText: 'Its price on BNB Chain' }).waitFor();
    await page.locator('#t-chart .plot svg').waitFor();
    assert.equal(chartReads.at(-1).c, 'bsc', 'read again for BNB Chain');
    console.log('✔ Monad: USDC, USDT0, MON and WMON; the checked plan; what protected sending there is and isn\'t');

    // Another network whose read fails: BNB Chain's chart goes as soon as the network changes, and the failure leaves
    // nothing of it behind (the same address there is another token).
    const tokenPageSvc = require('../../src/services/tokenPage');
    const realCandles = tokenPageSvc.candles;
    // First a read for Arbitrum that answers (no chart, with a note) only after the network has changed again, before
    // the next read starts: its note and source never show under Ethereum.
    let arbStarted; const arbRead = new Promise(r => { arbStarted = r; });
    tokenPageSvc.candles = async input => {
      if (input.chain === 'ethereum') throw new Error('stand-in outage');
      if (input.chain === 'arbitrum') { arbStarted(); await new Promise(r => setTimeout(r, 150)); return { ...input, candles: [], not_checked: 'stand-in Arbitrum note', source: 'stand-in Arbitrum source' }; }
      return realCandles(input);
    };
    await page.selectOption('#chain', 'arbitrum');
    assert.equal(await page.locator('#t-chart .plot svg').count(), 0, 'BNB Chain\'s candles are gone at once');
    assert.equal(await page.textContent('#t-chart .source'), '', 'and their source');
    await arbRead;
    await page.selectOption('#chain', 'ethereum');
    await page.waitForTimeout(300); // Arbitrum's answer arrives (at about 150 ms), before Ethereum's read starts (400 ms)
    assert.doesNotMatch(await page.textContent('#t-chart .msg'), /Arbitrum/, 'no note from the last network');
    assert.equal(await page.textContent('#t-chart .source'), '', 'no source from the last network');
    await page.locator('#t-chart h3', { hasText: 'Its price on Ethereum' }).waitFor();
    await page.locator('#t-chart .msg.bad').waitFor();
    assert.equal(await page.locator('#t-chart .plot svg').count(), 0, 'a failed read shows no other network\'s chart');
    tokenPageSvc.candles = realCandles;
    await page.selectOption('#chain', 'bsc');
    await page.selectOption('#base', 'USDT');
    await page.locator('#plan', { hasText: /with USDT on BNB Chain/ }).waitFor();
    await page.locator('#t-chart .plot svg').waitFor();
    console.log('✔ chart: a change of network takes the old chart off at once, and a failed read leaves none');

    // A preset is one click too: the amount is set and the trade goes to the wallet on the preview just shown.
    await page.locator('#presets button', { hasText: 'Buy $50' }).click();
    await sentNow(6);
    await page.locator('#trade-msg', { hasText: 'RektBull will confirm it onchain' }).waitFor();
    assert.equal(await page.inputValue('#amount'), '50');
    const { rows: [preset] } = await db.query('SELECT amount_usd, plan FROM trade_proposals ORDER BY created_at DESC LIMIT 1');
    assert.equal(Number(preset.amount_usd), 50);
    assert.equal(preset.plan.timing.previewed, true, 'traded on the preview shown, by its price');
    console.log('✔ presets: "Buy $50" sends a checked $50 buy to the wallet in one click');

    // The buttons are the user's own.
    await page.fill('#s-buys', '10, 20');
    await page.fill('#s-sells', '50, 100');
    await page.getByRole('button', { name: 'Save settings' }).click();
    await page.locator('#settings-msg', { hasText: 'Saved.' }).waitFor();
    await page.locator('#presets button', { hasText: 'Buy $10' }).waitFor();
    assert.deepEqual(await page.$$eval('#presets button', b => b.map(x => x.textContent)), ['Buy $10', 'Buy $20']);
    await page.selectOption('#side', 'sell');
    assert.deepEqual(await page.$$eval('#presets button', b => b.map(x => x.textContent)), ['Sell 50%', 'Sell 100%']);
    await page.selectOption('#side', 'buy');
    console.log('✔ settings: the one-click buttons are the user\'s own');

    // Protected sending: Base needs nothing; Ethereum adds Flashbots Protect in one click; BNB Chain offers two.
    await page.selectOption('#side', 'buy');
    await page.selectOption('#chain', 'base');
    await page.locator('#p-note', { hasText: 'no public mempool' }).waitFor();
    assert.equal(await page.locator('#p-networks button').count(), 0);
    await page.selectOption('#chain', 'ethereum');
    await page.getByRole('button', { name: 'Add Flashbots Protect to my wallet' }).waitFor();
    assert.match(await page.textContent('#p-fees'), /Fast: 1\.00 gwei priority fee/);
    await page.getByRole('button', { name: 'Add Flashbots Protect to my wallet' }).click();
    await page.locator('#p-msg', { hasText: 'Added.' }).waitFor();
    const fb = (await page.evaluate(() => window.__added)).at(-1);
    assert.deepEqual(fb, { chainId: '0x1', chainName: 'Flashbots Protect', rpcUrls: ['https://rpc.flashbots.net/fast'], nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, blockExplorerUrls: ['https://etherscan.io'] });
    assert.match(await page.textContent('#p-networks'), /Don't switch your wallet's network before a trade confirms/);
    await page.selectOption('#chain', 'bsc');
    await page.getByRole('button', { name: 'Add PancakeSwap MEV Guard to my wallet' }).waitFor();
    assert.equal(await page.locator('#p-networks button').count(), 2, 'PancakeSwap MEV Guard and 48 Club');
    console.log('✔ protected sending: nothing to add on Base; Flashbots Protect added in one click on Ethereum, with its caveats; two choices on BNB Chain');

    // Fast: the wallet is asked to send each step with the fee read from the chain.
    await page.selectOption('#s-speed', 'fast');
    await page.getByRole('button', { name: 'Save settings' }).click();
    await page.locator('#settings-msg', { hasText: 'Saved.' }).waitFor();
    await page.selectOption('#chain', 'base');
    await page.locator('#p-chain', { hasText: 'Base' }).waitFor();
    await page.fill('#amount', '20');
    await page.locator('#ack').waitFor(); // the stand-in token check's high risk, confirmed again after the side switch above
    await confirmRisks();
    await page.locator('#plan', { hasText: 'Buy $20.00' }).waitFor();
    // Sent one step at a time (as with a fee), the trade is checked whole first: a swap the guard refuses stops it
    // before the approval goes out.
    await page.evaluate(() => { window.__otherSettler = true; });
    await page.click('#go');
    await page.getByText(/registry doesn't name/).first().waitFor();
    assert.equal(sent.length, 6, 'not even the approval is sent when the swap would be refused');
    await page.evaluate(() => { window.__otherSettler = false; });
    // A network change while the guard reads 0x's registry voids the check: nothing is signed.
    await page.evaluate(() => { window.__moveOnCall = true; });
    await page.locator('#plan', { hasText: 'Buy $20.00' }).waitFor();
    await page.click('#go');
    await page.getByText(/changed network while RektBull was checking/).first().waitFor();
    assert.equal(sent.length, 6, 'nothing sent after a network change mid-check');
    await page.locator('#plan', { hasText: 'Buy $20.00' }).waitFor();
    await page.click('#go');
    await sentNow(8);
    assert.deepEqual(sent.slice(6).map(t => [t.maxPriorityFeePerGas, t.maxFeePerGas]), [['0x3b9aca00', '0x2cb417800'], ['0x3b9aca00', '0x2cb417800']], 'both steps carry the fee');
    await page.locator('#trade-msg', { hasText: 'RektBull will confirm it onchain' }).waitFor();
    console.log('✔ speed: with Fast saved, both steps of a trade go to the wallet with the fee read from the chain; the whole trade is checked before the first');
    // The wallet's chain is read again only after a registry read: a check that read nothing through the wallet (an
    // approval) waits on it once, not twice, before its step goes out.
    const checks = await page.evaluate(() => window.__checks);
    assert.ok(checks.some(c => c.calls === 0) && checks.some(c => c.calls > 0 && c.reads === 2), 'both kinds of check ran');
    assert.ok(checks.filter(c => c.calls === 0).every(c => c.reads === 1), 'no second chain read without a registry read');
    console.log('✔ the chain is read again only after a registry read');

    // A step after the trade's own one that stops (here 0x's registry names another Settler by the time the swap out of
    // VIRTUAL is checked, after a curve sale) doesn't drop the trade: it's submitted, and the page says what wasn't sent.
    const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
    const approve = new ethers.Interface(['function approve(address,uint256)']).encodeFunctionData('approve', [AH, 5n]);
    const swap0x = () => zeroexCall({ taker: wallet.address, sellToken: USDC, sellAmount: '5', buyToken: TOKEN, minBuyAmount: '1' });
    let submitted = null;
    await page.route('**/v1/trading/trades', r => r.request().method() !== 'POST' ? r.fallback() : r.fulfill({ json: {
      id: '00000000-0000-4000-8000-00000000c0de', chain: 'base', fees: { max_fee_per_gas: '0x2cb417800', max_priority_fee_per_gas: '0x3b9aca00' },
      calls: { chainId: '0x2105', confirm_step: 'swap', calls: [
        { step: 'approve', to: USDC, value: '0x0', data: approve }, { step: 'swap', to: AH, value: '0x0', data: swap0x() },
        { step: 'approve', to: USDC, value: '0x0', data: approve }, { step: 'from_virtual', to: AH, value: '0x0', data: swap0x() },
      ] } } }));
    await page.route('**/v1/trading/proposals/00000000-0000-4000-8000-00000000c0de', r => r.fulfill({ json: { id: '00000000-0000-4000-8000-00000000c0de', status: 'confirmed' } }));
    await page.route('**/v1/trading/proposals/*/submitted', r => { submitted = r.request().postDataJSON(); return r.fulfill({ json: { ok: true } }); });
    await page.evaluate(() => { window.__flipAt = window.__n + 3; }); // after the approval, the swap and the next approval
    await page.fill('#amount', '21');
    await page.locator('#plan', { hasText: 'Buy $21.00' }).waitFor();
    await page.click('#go');
    await page.locator('#trade-msg', { hasText: /next step, the swap out of VIRTUAL, wasn't sent/ }).waitFor();
    assert.match(await page.textContent('#trade-msg'), /An approval sent after the trade \(0x0000…0011\) went through and is still active/, 'the approval left behind is named');
    await page.locator('#trade-msg', { hasText: 'Trade confirmed onchain.' }).waitFor();
    assert.match(await page.textContent('#trade-msg'), /wasn't sent.*still active/, 'the note stays once the trade is confirmed');
    assert.equal(sent.length, 11, 'the approval, the trade and the next approval; not the refused swap');
    assert.equal(submitted.tx_hash, '0x' + String(10).padStart(64, '0'), 'the trade\'s own step is what\'s submitted');
    assert.deepEqual(Object.keys(submitted.step_hashes), ['approve', 'swap']);
    await page.evaluate(() => { window.__flipAt = 0; });
    // A step sent after the trade that fails onchain is reported as sent, with its hash: not as unsent.
    await page.evaluate(n => { window.__failHash = '0x' + String(n + 3).padStart(64, '0'); }, sent.length);
    await page.fill('#amount', '22');
    await page.locator('#plan', { hasText: 'Buy $22.00' }).waitFor();
    await page.click('#go');
    await page.locator('#trade-msg', { hasText: /next step, an approval \(0x0000…0014\), was sent, but a step of this trade failed onchain/ }).waitFor();
    const failedMsg = await page.textContent('#trade-msg');
    assert.match(failedMsg, /If that approval went through after all/);
    assert.doesNotMatch(failedMsg, /went through and is still active/, 'a failed approval isn\'t called active');
    assert.equal(sent.length, 14, 'the approval, the trade and the next approval; nothing after the failed one');
    assert.equal(submitted.tx_hash, '0x' + String(13).padStart(64, '0'));
    await page.evaluate(() => { window.__failHash = null; });
    // A registry read the wallet never answers, after the trade's own step, stops the run at its deadline: the trade is
    // still submitted, never left waiting with the page.
    await page.evaluate(() => { window.__hangAt = window.__n + 3; });
    await page.fill('#amount', '23');
    await page.locator('#plan', { hasText: 'Buy $23.00' }).waitFor();
    await page.click('#go');
    await page.locator('#trade-msg', { hasText: /next step, the swap out of VIRTUAL, wasn't sent: .*couldn't confirm/ }).waitFor({ timeout: 30000 });
    assert.equal(sent.length, 17, 'the approval, the trade and the next approval; not the swap left unchecked');
    assert.equal(submitted.tx_hash, '0x' + String(16).padStart(64, '0'), 'the trade is submitted');
    assert.deepEqual(Object.keys(submitted.step_hashes), ['approve', 'swap']);
    await page.evaluate(() => { window.__hangAt = 0; });
    // A wallet that stops answering the check's last read (its chain, read again after the registry's) stops the run at
    // the check's own deadline: here the whole trade's check, so nothing is sent.
    await page.evaluate(() => { window.__hangChainAfterCall = true; window.__callSeen = false; });
    await page.fill('#amount', '24');
    await page.locator('#plan', { hasText: 'Buy $24.00' }).waitFor();
    await page.click('#go');
    await page.locator('#trade-msg', { hasText: /Your wallet didn't answer while RektBull was checking this/ }).waitFor({ timeout: 40000 });
    assert.equal(sent.length, 17, 'nothing sent');
    await page.evaluate(() => { window.__hangChainAfterCall = false; });
    await page.unroute('**/v1/trading/trades');
    await page.unroute('**/v1/trading/proposals/*/submitted');
    await page.unroute('**/v1/trading/proposals/00000000-0000-4000-8000-00000000c0de');
    console.log('✔ a step after the trade\'s own that stops doesn\'t drop the trade: it\'s submitted, and the page says what wasn\'t sent');

    sent.splice(2, 15); // the rest of this test counts from the first trade

    await page.fill('#l-day', '25000');
    assert.equal(await page.isVisible('#confirm-wrap'), true, 'above the defaults asks for confirmation');
    assert.match(await page.textContent('#worst'), /At most \$25,000 a day/);
    await page.getByRole('button', { name: 'Save limits from my wallet' }).click();
    await page.getByText('Type 25000 in the box').waitFor();
    assert.equal(sent.length, 2, 'nothing sent without the confirmation');
    await page.fill('#l-confirm', '25000');
    await page.getByRole('button', { name: 'Save limits from my wallet' }).click();
    await page.getByText('Limits saved onchain').waitFor();
    assert.equal(sent.length, 3);
    const call = new ethers.Interface(['function setLimits(uint128,uint128,uint32,uint64)']).decodeFunctionData('setLimits', sent[2].data);
    assert.equal(call[0], 500n * 10n ** 8n);
    assert.equal(call[1], 25000n * 10n ** 8n);
    console.log('✔ limits: $25,000/day needs the typed confirmation, then the wallet is asked to sign setLimits on the router');

    // Automatic trading: test tokens, and the steps that need limits first.
    await page.getByRole('button', { name: 'Get 1,000 test tUSDC' }).click();
    await page.getByText('1,000 more test tUSDC').waitFor();
    assert.equal(sent.length, 4);
    assert.equal(sent[3].to.toLowerCase(), require('../../src/trade/networks').network(84532).tokens.tUSDC.address, 'mint on the test tUSDC');
    await page.getByRole('button', { name: 'Let the router trade my tokens' }).click();
    await page.getByText('Save your limits first').waitFor();
    await page.getByRole('button', { name: 'Sign the permission' }).click();
    await page.getByText('Set your trading limits on the router first').waitFor();
    assert.equal(sent.length, 4, 'nothing approved or signed without limits onchain');
    assert.match(await page.textContent('#smart-status'), /plain account/);
    console.log('✔ automatic trading: test tokens; approvals and the permission wait for limits onchain');

    // Coinbase Smart Wallet: the setup goes out from the wallet; linking checks it onchain.
    await page.selectOption('#w-type', 'coinbase');
    assert.equal(await page.isVisible('#grant'), false, 'MetaMask-only steps are hidden');
    await page.fill('#l-day', '10000');
    await page.getByRole('button', { name: 'Set up from my wallet' }).click();
    await page.getByText('Setup sent').waitFor();
    const cbCalls = sent.slice(4);
    assert.equal(cbCalls.length, 4, 'limits, operator, and a spend permission per test token');
    const net = require('../../src/trade/networks').network(84532);
    assert.equal(cbCalls[0].to.toLowerCase(), net.router);
    assert.equal(cbCalls[2].to.toLowerCase(), net.spendPermissionManager);
    await page.getByRole('button', { name: 'Link my wallet' }).click();
    await page.locator('#limits-msg', { hasText: /not approved with Coinbase|name RektBull/ }).waitFor(); // the stand-in wallet sent nothing for real
    console.log('✔ Coinbase: one setup batch from the wallet (limits, operator, spend permissions to the router); linking is checked onchain');

    // Safe: setup transactions to submit from the Safe; linking checks ownership onchain.
    await page.selectOption('#w-type', 'safe');
    await page.fill('#safe-addr', '0x' + '42'.repeat(20));
    await page.getByRole('button', { name: "Get my Safe's setup transactions" }).click();
    await page.getByText('Enable the RektBull Safe Module').waitFor();
    assert.equal(await page.locator('#safe-calls li').count(), 5, 'enable module, two approvals, limits, session');
    await page.getByRole('button', { name: 'Link my Safe' }).click();
    await page.locator('#limits-msg', { hasText: /not a Safe on this network|not an owner/ }).waitFor();
    console.log('✔ Safe: the setup transactions are listed; linking someone else\'s Safe is refused');

    // "Stop all automatic trading": RektBull's plan, then each call from the wallet, and the Safe's own step listed,
    // with MetaMask selected (the Safe's setup panel hidden).
    await page.selectOption('#w-type', 'metamask');
    const before = sent.length;
    await page.getByRole('button', { name: 'Stop all automatic trading' }).click();
    await page.locator('#limits-msg', { hasText: 'RektBull\'s key can\'t trade for you there any more' }).waitFor();
    assert.deepEqual(stops, [{ wallet: wallet.address.toLowerCase(), chainId: 84532 }]);
    const n84532 = require('../../src/trade/networks').network(84532);
    assert.deepEqual(sent.slice(before).map(t => t.to.toLowerCase()), [n84532.router, n84532.mm.NonceEnforcer.toLowerCase(), n84532.safeModule], 'the router\'s revoke, MetaMask\'s nonce, the Safe\'s session: each from the wallet');
    assert.ok(sent.slice(before).every(t => t.from.toLowerCase() === wallet.address.toLowerCase()));
    await page.locator('#limits-msg', { hasText: 'submit the step listed below from the Safe itself' }).waitFor();
    await page.locator('#limits-msg', { hasText: 'You also had automatic trading on network 8453' }).waitFor();
    assert.ok(await page.locator('#stop-calls li', { hasText: 'Submit from the Safe itself' }).isVisible(), 'the Safe\'s step is shown with MetaMask selected');
    console.log('✔ stop: RektBull stops, the wallet ends the delegations and the Safe\'s session onchain, the Safe\'s own step is shown, and the other network is named');
    // A Safe the wallet no longer owns, its session still live: not finished, and a current owner sends the step.
    ownerLeft = true;
    await page.getByRole('button', { name: 'Stop all automatic trading' }).click();
    await page.locator('#limits-msg.bad', { hasText: 'Not finished on' }).waitFor();
    assert.match(await page.textContent('#limits-msg'), /One of its current owners must send the step listed below from their own wallet; until then RektBull's key can still trade for it\./);
    assert.ok(await page.locator('#stop-calls li', { hasText: 'one of its current owners sends this from their own wallet' }).isVisible());
    assert.doesNotMatch(await page.textContent('#limits-msg'), /can't trade for you there any more/);
    console.log('✔ stop: a Safe whose session only another owner can end is shown as not finished');

    await page.setViewportSize({ width: 375, height: 800 });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    assert.equal(overflow, false, 'no sideways scroll at phone width');
    await page.screenshot({ path: process.env.SCREENSHOT || '/tmp/rektbull-trade.png', fullPage: true });
    console.log('✔ phone width: no sideways scroll');

    assert.deepEqual(errors.filter(e => !/Failed to load resource/.test(e)), [], 'no page errors');
    console.log('all passed');
  } catch (err) {
    console.error('FAILED:', err.message, errors);
    await page.screenshot({ path: '/tmp/rektbull-trade-failed.png', fullPage: true }).catch(() => {});
    process.exitCode = 1;
  } finally {
    await browser.close();
    server.close();
    await db.getPool().end();
  }
})();
