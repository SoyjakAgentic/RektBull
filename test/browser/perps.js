/**
 * The Perps page (Hyperliquid) in a real Chromium: sign in, approve a
 * trading key made in the browser, place an order signed by that key, then
 * turn automatic trading on with limits, copy a trader, and stop both. The wallet is a
 * stand-in that signs with a test key; Hyperliquid is a stand-in that
 * records what it's sent, with market data recorded from its info API
 * (test/fixtures/hyperliquid). Needs a database:
 *
 *   TEST_DATABASE_URL=postgres://… node test/browser/perps.js [screenshot.png]
 *
 * Not part of `npm test` (it needs a browser). Exits non-zero on failure.
 */
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { ethers } = require('ethers');

const DB = process.env.TEST_DATABASE_URL;
if (!DB) { console.error('set TEST_DATABASE_URL'); process.exit(1); }
const { fakeKms, RING, WRAP_KEY } = require('../helpers/fakeKms');
const BUILDER = '0x' + 'b1'.repeat(20);
Object.assign(process.env, {
  DATABASE_URL: DB, JWT_SECRET: 'test', NEW_WALLET_CHECK_CHAINS: '', HL_ENABLED: 'true', HL_NETWORK: 'testnet',
  HL_AUTO_ENABLED: 'true', HL_COPY_ENABLED: 'true', KMS_HL_AGENT_KEY_RING: RING, KMS_AGENT_WRAP_KEY: WRAP_KEY, HL_WEIGHT_PER_MINUTE: '100000', HL_BUILDER_ADDRESS: BUILDER, HL_BUILDER_FEE_TENTHS_BPS: '10', HL_HIP3_DEXES: 'xyz',
});
const fixture = name => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'hyperliquid', `${name}.json`), 'utf8'));

(async () => {
  const db = require('../../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../../src/config/migrate').migrate();
  require('../../src/providers/llama').protocols = async () => [];
  await require('../../src/signer/ledger').resetForTests(); // the signing service's own records (role "all" here)
  // The browser's requests carry no country, so Hyperliquid's own region list would refuse them: clear it here.
  await require('../../src/compliance/regions').set('hyperliquid', [], { wallet: '0xtest', reason: 'tests run from no country' });
  await require('../../src/compliance/regions').set('hyperliquid_auto', [], { wallet: '0xtest', reason: 'tests run from no country' });
  const H = require('../../public/hl-core.js');

  // The stand-in Hyperliquid: approvals are remembered, so the page sees what it approved.
  const sent = [];
  const agents = [];
  let feeApproved = 0;
  const candleReads = [];
  // Candles for the chart: 120 of the size asked, around BTC's price in the fixtures.
  const candles = ({ coin, interval, startTime }) => {
    candleReads.push(`${coin}:${interval}`);
    const sec = { '1m': 60, '5m': 300, '15m': 900, '1h': 3600, '4h': 14400, '1d': 86400 }[interval] * 1000;
    return Array.from({ length: 120 }, (_, i) => {
      const o = 65000 + 300 * Math.sin(i / 9); const c = 65000 + 300 * Math.sin((i + 1) / 9);
      return { t: startTime + i * sec, T: startTime + (i + 1) * sec - 1, s: coin, i: interval, o: String(o), c: String(c), h: String(Math.max(o, c) + 40), l: String(Math.min(o, c) - 40), v: '12.5', n: 30 };
    });
  };
  const hl = require('../../src/providers/hyperliquid');
  hl.setTransport(async (p, body) => {
    // Only the chart's reads (120 candles) get candles: the protection steps below check what happens with none, and
    // their own reads ask for a day or so.
    const SIZE_MS = { '1m': 60e3, '5m': 300e3, '15m': 900e3, '1h': 3600e3, '4h': 14400e3, '1d': 86400e3 };
    if (body.type === 'candleSnapshot' && body.req.endTime - body.req.startTime >= 100 * SIZE_MS[body.req.interval]) return candles(body.req);
    if (p === '/exchange') {
      sent.push(body);
      const a = body.action;
      if (a.type === 'approveAgent') {
        const [name, , until] = a.agentName.split(' ');
        const i = agents.findIndex(x => x.name === name);
        if (i >= 0) agents.splice(i, 1);
        agents.push({ name, address: a.agentAddress, validUntil: Number(until) });
      }
      if (a.type === 'approveBuilderFee') feeApproved = Math.round(Number(a.maxFeeRate.replace('%', '')) * 1000);
      if (a.type === 'order') return { status: 'ok', response: { type: 'order', data: { statuses: a.orders.map(() => ({ filled: { totalSz: '0.00076', avgPx: '65400', oid: 7 } })) } } };
      return { status: 'ok', response: { type: 'default' } };
    }
    if (body.dex === 'xyz') {
      // A HIP-3 dex (XYZ, margined in USDC): one stock market, its own margin.
      return {
        metaAndAssetCtxs: [{ collateralToken: 0, marginTables: [], universe: [{ name: 'xyz:XYZ100', szDecimals: 4, maxLeverage: 30, growthMode: 'enabled', deployerFeeScale: '1.0' }, { name: 'xyz:TSLA', szDecimals: 3, maxLeverage: 10, deployerFeeScale: '1.0' }] },
          [{ markPx: '20000', oraclePx: '20001', prevDayPx: '19800', funding: '0.00001', openInterest: '1000', dayNtlVlm: '30000000' }, { markPx: '400', oraclePx: '400.2', prevDayPx: '395', funding: '0.00001', openInterest: '90000', dayNtlVlm: '40000000' }]],
        clearinghouseState: { marginSummary: { accountValue: '0', totalMarginUsed: '0' }, withdrawable: '0', assetPositions: [] },
        frontendOpenOrders: [],
      }[body.type];
    }
    return {
      perpDexs: [null, { name: 'xyz', fullName: 'XYZ', deployer: '0x' + '88'.repeat(20), oracleUpdater: null }],
      metaAndAssetCtxs: fixture('metaAndAssetCtxs'), clearinghouseState: fixture('clearinghouseState'), frontendOpenOrders: fixture('frontendOpenOrders'),
      extraAgents: agents, maxBuilderFee: feeApproved, candleSnapshot: [],
      userRole: agents.some(a => a.address === body.user) ? { role: 'agent', data: { user: wallet.address.toLowerCase() } } : { role: 'missing' },
      portfolio: [['perpMonth', { accountValueHistory: [], pnlHistory: [[1, '0.0'], [2, '1234.5']], vlm: '50000' }]],
    }[body.type];
  });

  // The trade service's part: making the agent keys the page asks for, in a stand-in for Google Cloud KMS.
  const agentKeys = require('../../src/hyperliquid/agentKeys');
  agentKeys.setClientForTests(fakeKms());
  const making = setInterval(() => agentKeys.provision().catch(() => {}), 300);
  const server = require('../../src/app').createApp().listen(0);
  const url = `http://127.0.0.1:${server.address().port}`;
  const wallet = ethers.Wallet.createRandom();
  const { chromium } = require('playwright');
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
  await page.exposeFunction('__sign', async hex => wallet.signMessage(ethers.getBytes(hex)));
  await page.exposeFunction('__signTyped', async json => {
    const t = JSON.parse(json);
    const { EIP712Domain, ...types } = t.types;
    return wallet.signTypedData(t.domain, types, t.message);
  });
  await page.addInitScript(addr => {
    const provider = {
      request: async ({ method, params }) => {
        if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [addr];
        if (method === 'eth_chainId') return '0xa4b1';
        if (method === 'personal_sign') return window.__sign(params[0]);
        if (method === 'eth_signTypedData_v4') return window.__signTyped(params[1]);
        throw new Error('stand-in wallet: ' + method);
      },
    };
    window.addEventListener('eip6963:requestProvider', () => window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: { info: { uuid: 'test', name: 'Test Wallet' }, provider } })));
    window.confirm = m => { (window.__confirms = window.__confirms || []).push(m); return true; };
  }, wallet.address);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });

  try {
    await page.goto(url + '/perps');
    await page.locator('#markets tr td button').first().waitFor();
    assert.match(await page.textContent('#markets-msg'), /Hyperliquid's info API/);
    await page.getByRole('button', { name: 'Connect Test Wallet' }).click();
    await page.getByRole('button', { name: 'Sign in with this wallet' }).click();
    await page.getByText('Signed in.').waitFor();
    console.log('✔ markets shown; signed in');

    // The chart: BTC's candles from Hyperliquid's info API, with the user's entry on it and their liquidation price
    // (far above these candles) on the top edge.
    await page.locator('#hl-chart .plot rect.body').first().waitFor();
    assert.ok(await page.locator('#hl-chart .plot rect.body').count() >= 100);
    assert.match(await page.textContent('#hl-chart h3'), /BTC on Hyperliquid/);
    assert.match(await page.textContent('#hl-chart .source'), /Hyperliquid's info API \(candleSnapshot/);
    await page.locator('#hl-chart .lvl.entry', { hasText: 'Your short entry 65,045.3' }).waitFor();
    assert.match(await page.textContent('#hl-chart .lvl.liq'), /^Liquidation 30,557,000 ↑$/);
    assert.equal(await page.locator('#hl-chart .lvl.liq.off').count(), 1, 'a line beyond the candles sits on the edge');
    assert.match(await page.getAttribute('#hl-chart .plot', 'aria-label'), /Marked: Your short entry at 65,045\.3, Liquidation at 30,557,000/);
    await page.click('#hl-chart [data-size="5m"]');
    await page.waitForFunction(() => document.querySelector('#hl-chart [data-size="5m"]').getAttribute('aria-pressed') === 'true');
    await page.locator('#hl-chart .axis-x span').first().waitFor();
    await page.waitForFunction(() => /min|:/.test(document.querySelector('#hl-chart .axis-x span').textContent));
    assert.ok(candleReads.includes('BTC:5m'), 'a size picked reads that size');
    // Another market: its own candles and the user's own entry there; then back to BTC for the order below.
    await page.locator('#markets button', { hasText: /^ETH$/ }).first().click();
    await page.locator('#hl-chart .lvl.entry', { hasText: 'Your short entry 1,820.8' }).waitFor();
    assert.ok(candleReads.includes('ETH:5m'));
    await page.locator('#markets button', { hasText: /^BTC$/ }).first().click();
    await page.locator('#hl-chart .lvl.entry', { hasText: 'Your short entry 65,045.3' }).waitFor();
    console.log('✔ chart drawn with the user\'s entry and liquidation price; sizes switch');

    // The trading key: made in the browser, approved by the wallet, kept only in this browser.
    await page.locator('#setup-card').waitFor();
    await page.click('#agent-approve');
    await page.locator('#setup-msg', { hasText: 'Approved' }).waitFor();
    const approve = sent.find(s => s.action.type === 'approveAgent');
    assert.equal(H.recoverUser(approve.action, approve.signature), wallet.address.toLowerCase(), 'the wallet signed the approval');
    const stored = await page.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith('rb_hl_agent:')));
    assert.equal(stored.length, 1);
    console.log('✔ trading key approved and kept in the browser');

    // The fee, approved once.
    await page.click('#fee-approve');
    await page.waitForFunction(() => /^Approved:/.test(document.getElementById('fee-status').textContent));
    assert.equal(sent.at(-1).action.type, 'approveBuilderFee');
    console.log('✔ fee approved');

    // A market order: signed by the browser's key, with RektBull's builder code.
    await page.locator('#order-card').waitFor();
    await page.fill('#o-usd', '50');
    await page.locator('#o-plan', { hasText: 'RektBull\'s fee' }).waitFor();
    await page.click('#o-go');
    await page.waitForFunction(() => { const t = document.getElementById('order-msg').textContent; return t && !/^Signing/.test(t); });
    assert.match(await page.textContent('#order-msg'), /Filled/);
    const order = sent.find(s => s.action.type === 'order');
    assert.deepEqual(order.action.builder, { b: BUILDER, f: 10 });
    const agent = await page.evaluate(k => JSON.parse(localStorage.getItem(k)).address, stored[0]);
    assert.equal(H.recoverL1(order.action, order.signature, { nonce: order.nonce, mainnet: false, expiresAfter: order.expiresAfter }), agent.toLowerCase(), 'signed by the browser\'s key');
    console.log('✔ market order signed in the browser and sent with the fee');

    // HIP-3: XYZ's markets in the list with their tag and facts; its own margin; USDC moved there by the wallet, to itself;
    // an order on xyz:TSLA with RektBull's fee.
    await page.selectOption('#m-group', 'hip3');
    await page.locator('#markets tr', { hasText: 'xyz:TSLA' }).waitFor();
    assert.equal(await page.locator('#markets tr', { hasText: 'BTC' }).count(), 0, 'only HIP-3 markets');
    assert.match(await page.textContent('#markets tr:has-text("xyz:TSLA")'), /HIP-3 · XYZ/);
    assert.match(await page.textContent('#m-hip3-note'), /run by their deployer, who sets their prices/);
    await page.locator('#markets tr', { hasText: 'xyz:TSLA' }).getByRole('button', { name: 'xyz:TSLA' }).click();
    assert.match(await page.textContent('#o-market-facts'), /A HIP-3 market run by XYZ.*sets its prices.*2× Hyperliquid's usual.*Open to RektBull's automatic trading, under its market rules \(for a stock, its price elsewhere and its market hours\)/);
    await page.locator('#dex-margins').waitFor({ state: 'visible' });
    assert.match(await page.textContent('#dex-list'), /XYZ · \$0\.00 in its margin/);
    await page.fill('#mv-amount', '25');
    await page.selectOption('#mv-from', '');
    await page.selectOption('#mv-to', 'xyz');
    await page.click('#mv-send');
    await page.locator('#mv-msg', { hasText: 'Moved 25 USDC to XYZ' }).waitFor();
    const mv = sent.find(s => s.action.type === 'sendAsset');
    assert.deepEqual([mv.action.destination, mv.action.sourceDex, mv.action.destinationDex, mv.action.amount, mv.action.fromSubAccount], [wallet.address.toLowerCase(), '', 'xyz', '25', '']);
    assert.equal(H.recoverUser(mv.action, mv.signature), wallet.address.toLowerCase(), 'the wallet signed the move');
    await page.fill('#o-usd', '50');
    await page.locator('#o-plan', { hasText: 'RektBull\'s fee' }).waitFor();
    const beforeHip3 = sent.length;
    await page.click('#o-go');
    await page.waitForFunction(() => { const t = document.getElementById('order-msg').textContent; return t && !/^Signing/.test(t); });
    const hip3Order = sent.slice(beforeHip3).find(s => s.action.type === 'order');
    assert.equal(hip3Order.action.orders[0].a, 110001, 'xyz:TSLA: 100000 + dex 1 × 10000 + index 1');
    assert.deepEqual(hip3Order.action.builder, { b: BUILDER, f: 10 });
    await page.selectOption('#m-group', 'all');
    await page.locator('#markets tr', { hasText: 'BTC' }).first().getByRole('button', { name: 'BTC' }).click();
    console.log('✔ HIP-3: XYZ\'s markets and facts, USDC moved to its margin by the wallet to itself, an order on xyz:TSLA with the fee');

    // Market alerts, for everyone; and the positions checked against the rules, with a fix to sign.
    await page.locator('#alerts-msg', { hasText: 'As of' }).waitFor();
    assert.ok(await page.locator('#m-alerts li').count() >= 1);
    await page.locator('#protect-list .alert', { hasText: 'no stop-loss' }).first().waitFor();
    const fix = page.locator('#protect-list .alert', { hasText: 'no stop-loss' }).first();
    assert.match(await fix.textContent(), /RektBull's fee on this fix: 0\.05% of what fills.*your own orders carry 0\.01%/);
    assert.match(await fix.textContent(), /5%, as a typical move couldn't be read/, 'with no candles, the fallback, and it says so');
    const before = sent.length;
    // After sending, the card checks the positions again (GET /v1/hyperliquid/protect); its result must stay shown.
    const rechecked = page.waitForResponse(r => new URL(r.url()).pathname === '/v1/hyperliquid/protect' && r.request().method() === 'GET');
    await fix.getByRole('button', { name: 'Review and sign with the trading key' }).click();
    const result = page.locator('#protect-msg', { hasText: 'the stop-loss is on the book' }).or(page.locator('#protect-msg', { hasText: 'filled' }));
    await result.waitFor();
    await rechecked;
    await page.waitForTimeout(300); // the page draws the recheck once its body is read
    assert.equal(await result.count(), 1, 'the fix\'s result is still shown after the recheck');
    const [feeUp, stopOrder] = sent.slice(before);
    assert.deepEqual([feeUp.action.type, feeUp.action.maxFeeRate], ['approveBuilderFee', '0.05%'], 'the wallet approved the proposal fee once');
    assert.deepEqual(stopOrder.action.builder, { b: BUILDER, f: 50 });
    assert.ok(stopOrder.action.orders.every(o => o.r === true && o.t.trigger?.tpsl === 'sl'), 'a reduce-only stop-loss');
    assert.equal(H.recoverL1(stopOrder.action, stopOrder.signature, { nonce: stopOrder.nonce, mainnet: false, expiresAfter: stopOrder.expiresAfter }), agent.toLowerCase(), 'signed by the browser\'s key');
    const { rows: [used] } = await db.query('SELECT kind FROM hl_proposals WHERE acted_at IS NOT NULL');
    assert.equal(used.kind, 'no_stop');
    await page.waitForFunction(() => /fixes from a RektBull proposal carry 0\.05%/.test(document.getElementById('fee-status').textContent));
    console.log('✔ market alerts shown; a stop-loss from a proposal signed in the browser, with the 0.05% proposal fee');

    // Entry proposals: off by default; offered, a signal is sized for this account and signed here with the trading key.
    await page.locator('#entries-mode', { hasText: 'Off' }).waitFor();
    const adminSettings = require('../../src/admin/settings');
    await adminSettings.set('forecasts', { hyperliquid: true, hyperliquid_proposals: true }, { wallet: '0xadmin', action: 'forecasts', reason: 'browser test' });
    await adminSettings.fresh();
    const { rows: [sol] } = await db.query(`INSERT INTO hl_signals (coin, asset, rule, side, entry_px, stop_px, tp_px, stop_pct, funding_hourly_pct, facts, offered)
      VALUES ('SOL', 5, 'breakout', 'long', 71.919, 69.04, 77.67, 4, 0.001, $1, true) RETURNING id`,
    [JSON.stringify([{ text: 'The last hour closed above the previous 24 hours\' high', source: 'Hyperliquid\'s candles (info API)' }])]);
    // The scorecard is cached a minute (public, max-age=60): read past the browser's copy, as a user would a minute later.
    await page.route('**/v1/hyperliquid/entries', route => route.continue()); // a route turns Playwright's HTTP cache off
    await page.evaluate(() => window.RB.state.hlEntries.load());
    await page.locator('#entries-mode', { hasText: 'Offered' }).waitFor();
    await page.locator('#entries-optin-wrap').waitFor({ state: 'visible' });
    await page.check('#entries-optin');
    const review = page.getByRole('button', { name: 'Review, sized for my account' });
    await review.waitFor();
    const beforeEntry = sent.length;
    await review.click();
    await page.locator('#entries-msg', { hasText: 'SOL: filled' }).waitFor();
    const [lev, bracketOrder] = sent.slice(beforeEntry);
    assert.deepEqual(lev.action, { type: 'updateLeverage', asset: 5, isCross: false, leverage: 10 }, 'isolated, 10x');
    assert.deepEqual([bracketOrder.action.grouping, bracketOrder.action.builder.f, bracketOrder.action.orders.map(o => [o.r, o.t.limit ? 'ioc' : o.t.trigger.tpsl])],
      ['normalTpsl', 50, [[false, 'ioc'], [true, 'sl'], [true, 'tp']]], 'the bracket, with the proposal fee');
    assert.equal(H.recoverL1(bracketOrder.action, bracketOrder.signature, { nonce: bracketOrder.nonce, mainnet: false, expiresAfter: bracketOrder.expiresAfter }), agent.toLowerCase(), 'signed by the browser\'s key');
    assert.ok((await db.query('SELECT acted_at FROM hl_proposals WHERE kind = $1', ['entry'])).rows[0].acted_at);
    void sol;
    console.log('✔ entry proposals: off by default; offered, opted in, sized for the account and signed as a bracket with the proposal fee');

    // Automatic trading: the section says what's enforced where, then the wallet approves RektBull's agent with limits.
    await page.locator('#auto-card').waitFor();
    assert.match(await page.textContent('#auto-rb'), /not onchain/);
    assert.match(await page.textContent('#auto-lose'), /margin in your Hyperliquid account/);
    await page.fill('#a-trade', '200');
    await page.fill('#a-day', '400');
    await page.fill('#a-lev', '2');
    await page.fill('#a-markets', 'btc, eth');
    // The market risks: off unless ticked, each with its notice; ticked here, and confirmed once more, naming it.
    assert.match(await page.textContent('#a-optins'), /Thin markets\..*can be pushed by a few traders.*Markets priced only by their exchange\..*Stocks outside market hours\./);
    assert.equal(await page.isChecked('#a-opt-thin'), false);
    await page.check('#a-opt-thin');
    await page.click('#auto-grant');
    await page.locator('#auto-status', { hasText: 'On until' }).waitFor();
    assert.match(await page.textContent('#auto-status'), /\$200 a trade and \$400 opened in 24 hours.*up to 2x, BTC, ETH/);
    const grant = sent.filter(s => s.action.type === 'approveAgent').at(-1);
    const { rows: [key] } = await db.query(`SELECT * FROM hl_agent_keys WHERE status = 'granted'`);
    assert.equal(grant.action.agentAddress, key.address, 'the account\'s own key, made for it');
    assert.match(grant.action.agentName, /^rektbull-auto valid_until \d+$/);
    // Approving costs nothing beyond the fees on fills: no AI credits, no pass, nothing to agree to first.
    assert.ok(!(await page.evaluate(() => window.__confirms)).some(m => /AI credits/.test(m)), 'no charge to agree to');
    const { rows: [paid] } = await db.query(`SELECT terms, opt_ins, terms_delivered_at FROM hl_auto_grants WHERE status = 'active'`);
    assert.ok((await page.evaluate(() => window.__confirms)).some(m => /You're choosing to let automatic trading open in:.*Thin markets/s.test(m)), 'the risk confirmed first');
    // The terms the wallet signed, with the signing service: these limits and the one risk chosen.
    assert.deepEqual([paid.terms.maxTradeUsd, paid.terms.maxDayUsd, paid.terms.maxLeverage, paid.terms.markets, paid.terms.thinMarkets, paid.terms.exchangePriced], [200, 400, 2, 'BTC,ETH', true, false]);
    assert.ok(paid.terms_delivered_at);
    const ledger = require('../../src/signer/ledger');
    assert.equal((await ledger.terms(key.address)).terms.thinMarkets, true);
    assert.match(await page.textContent('#auto-terms-note'), /Your terms are with RektBull's signing service/);
    // Changing the risks later: untick, sign again; the signing service keeps the newer terms.
    assert.equal(await page.isChecked('#t-opt-thin'), true);
    await page.uncheck('#t-opt-thin');
    await page.click('#auto-terms-sign');
    await page.locator('#auto-msg', { hasText: 'Your new terms are signed' }).waitFor();
    assert.equal((await ledger.terms(key.address)).terms.thinMarkets, false);
    if (process.argv[2]) await page.screenshot({ path: process.argv[2], fullPage: true });
    console.log('✔ automatic trading approved with limits');

    // Copy a trader: look them up, then start; the wallet approves RektBull's fees on the trades it decides first.
    const trader = '0x' + '5a'.repeat(20);
    await page.locator('#copy-card').waitFor();
    assert.match(await page.textContent('#copy-rb'), /not onchain/);
    assert.match(await page.textContent('#copy-fee'), /0\.05% of what fills to open, 0\.1% to close at a profit, nothing at a loss/);
    await page.fill('#c-leader', trader);
    await page.click('#c-look');
    await page.locator('#c-profile', { hasText: 'Account value' }).waitFor();
    assert.match(await page.textContent('#c-profile'), /month: \$1,234\.5/);
    await page.fill('#c-trade', '50');
    await page.fill('#c-lev', '2');
    await page.fill('#c-sl', '5');
    await page.click('#c-start');
    await page.locator('#copy-msg', { hasText: 'Copying' }).waitFor();
    assert.equal(sent.filter(s => s.action.type === 'approveBuilderFee').at(-1).action.maxFeeRate, '0.1%', 'the approval is for the most a copy may carry');
    // The page says "Copying" and then reloads the list, so wait for the row.
    await page.locator('#copy-follows', { hasText: /\$50 a copy, up to 2x, stop 5%/ }).waitFor();
    page.once('dialog', d => d.accept());
    await page.getByRole('button', { name: 'Stop', exact: true }).click();
    await page.locator('#copy-msg', { hasText: 'Stopped' }).waitFor();
    console.log('✔ a trader copied, with the fee approval first, and stopped');

    // Stop: RektBull stops, and the wallet signs a replacement so Hyperliquid drops the agent.
    await page.click('#auto-revoke');
    await page.locator('#auto-msg', { hasText: 'Stopped' }).waitFor();
    const repl = sent.filter(s => s.action.type === 'approveAgent').at(-1);
    assert.equal(repl.action.agentName.split(' ')[0], 'rektbull-auto');
    assert.notEqual(repl.action.agentAddress, key.address);
    const { rows: [g] } = await db.query('SELECT status FROM hl_auto_grants');
    assert.equal(g.status, 'revoked');
    console.log('✔ automatic trading stopped, and the agent replaced on Hyperliquid');

    assert.ok(sent.every(s => ['approveAgent', 'approveBuilderFee', 'order', 'updateLeverage'].includes(s.action.type)
      || (s.action.type === 'sendAsset' && s.action.destination === wallet.address.toLowerCase())), 'nothing else was ever sent (the one move: the user\'s own USDC, to themselves)');
    assert.deepEqual(errors, []);
    console.log('ok: the Perps page, manual and automatic');
  } finally {
    await browser.close();
    server.close();
    clearInterval(making);
    await db.getPool().end();
    await require('../../src/signer/ledger').end();
  }
})().catch(err => { console.error(err); process.exit(1); });
