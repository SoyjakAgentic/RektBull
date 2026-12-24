/**
 * The GMX page in a real Chromium: GMX's markets, sign in, open a long with a stop-loss (an exact USDC approval to
 * GMX's Router, then one multicall to GMX's ExchangeRouter, sent by the wallet on Arbitrum), the position shown with
 * its profit, a close, and a cancel. The wallet is a stand-in that records what it's asked to send; GMX's API and
 * Arbitrum are stand-ins too (test/helpers/gmxChain.js). Needs a database:
 *
 *   TEST_DATABASE_URL=postgres://… node test/browser/gmxPage.js
 *
 * Not part of `npm test` (it needs a browser). Exits non-zero on failure.
 */
const assert = require('node:assert/strict');
const { ethers } = require('ethers');

const DB = process.env.TEST_DATABASE_URL;
if (!DB) { console.error('set TEST_DATABASE_URL'); process.exit(1); }
const RECEIVER = '0x' + 'b1'.repeat(20);
Object.assign(process.env, { DATABASE_URL: DB, JWT_SECRET: 'test', NEW_WALLET_CHECK_CHAINS: '', GMX_ENABLED: 'true', GMX_UI_FEE_RECEIVER: RECEIVER, GMX_UI_FEE_TENTHS_BPS: '10' });

(async () => {
  const db = require('../../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../../src/config/migrate').migrate();
  // The browser's requests carry no country, so GMX's own region list would refuse an open: clear it here.
  await require('../../src/compliance/regions').set('gmx', [], { wallet: '0xtest', reason: 'tests run from no country' });

  const wallet = ethers.Wallet.createRandom();
  const U = wallet.address.toLowerCase();
  const { C, chainState, position, order, ETH_MARKET } = require('../helpers/gmxChain').install({ U, RECEIVER });

  const server = require('../../src/app').createApp().listen(0);
  const url = `http://127.0.0.1:${server.address().port}`;
  const { chromium } = require('playwright');
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
  await page.exposeFunction('__sign', async hex => wallet.signMessage(ethers.getBytes(hex)));
  const bundles = [];
  // What the wallet is asked to send; a market order "executes" as GMX's keepers would, so the next read shows it.
  await page.exposeFunction('__bundle', async json => {
    const b = JSON.parse(json);
    bundles.push(b);
    const last = b.calls.at(-1);
    if (last.to.toLowerCase() !== C.ADDRESSES.exchangeRouter) return;
    const d = C.EXCHANGE_ROUTER.parseTransaction({ data: last.data });
    if (d.name !== 'multicall') return;
    const created = d.args[0].map(x => C.EXCHANGE_ROUTER.parseTransaction({ data: x })).filter(x => x.name === 'createOrder').map(x => x.args[0]);
    for (const o of created) {
      if (Number(o.orderType) === C.ORDER_TYPE.MarketIncrease) chainState.positions = [position({ sizeUsd: o.numbers.sizeDeltaUsd, tokens: o.numbers.sizeDeltaUsd / (2000n * 10n ** 12n), collateral: o.numbers.initialCollateralDeltaAmount })];
      if (Number(o.orderType) === C.ORDER_TYPE.StopLossDecrease) chainState.orders = [order('0x' + 'ab'.repeat(32), { trigger: o.numbers.triggerPrice })];
      if (Number(o.orderType) === C.ORDER_TYPE.MarketDecrease) chainState.positions = [];
    }
  });
  await page.addInitScript(addr => {
    let chainId = '0x1';
    window.__chains = [];
    const provider = {
      request: async ({ method, params }) => {
        if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [addr];
        if (method === 'eth_chainId') return chainId;
        if (method === 'wallet_switchEthereumChain') { chainId = params[0].chainId; window.__chains.push(chainId); return null; }
        if (method === 'personal_sign') return window.__sign(params[0]);
        if (method === 'wallet_sendCalls') { await window.__bundle(JSON.stringify(params[0])); return { id: 'bundle-' + Date.now() }; }
        if (method === 'wallet_getCallsStatus') return { status: 200, receipts: [{ transactionHash: '0x' + 'b1'.repeat(32) }] };
        throw new Error('stand-in wallet: ' + method);
      },
    };
    window.addEventListener('eip6963:requestProvider', () => window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: { info: { uuid: 'test', name: 'Test Wallet' }, provider } })));
    window.confirm = () => true;
    window.prompt = () => '1700';
  }, wallet.address);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));

  try {
    await page.goto(url + '/gmx');
    await page.locator('#markets tr td button', { hasText: 'ETH' }).waitFor();
    assert.match(await page.textContent('#markets-msg'), /2 markets with USDC collateral, from GMX's API/);
    assert.equal(await page.locator('#markets tr').count(), 2, 'unlisted, swap-only and non-USDC markets are left out');
    await page.getByRole('button', { name: 'Connect Test Wallet' }).click();
    await page.getByRole('button', { name: 'Sign in with this wallet' }).click();
    await page.getByText('Signed in.').waitFor();
    await page.locator('#positions', { hasText: 'No GMX positions' }).waitFor();
    assert.match(await page.textContent('#balance'), /1,000 USDC and 0.1 ETH on Arbitrum/);
    console.log('✔ markets shown; signed in; the account read');

    // Open a 5× long with 20 USDC and a stop-loss: an exact approval, then the order, on Arbitrum.
    await page.selectOption('#o-market', ETH_MARKET);
    await page.fill('#o-collateral', '20');
    await page.fill('#o-lev', '5');
    await page.fill('#o-sl', '1800');
    await page.locator('#o-plan', { hasText: 'about $100.00 of position on 20 USDC (5×)' }).waitFor();
    assert.match(await page.textContent('#o-plan'), /RektBull's fee: at most 0.01% of the size/);
    await page.click('#o-go');
    await page.locator('#order-msg', { hasText: 'Sent: a 5× long on ETH' }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.__chains), ['0xa4b1'], 'the wallet was switched to Arbitrum');
    const open = bundles[0];
    assert.equal(open.chainId, '0xa4b1');
    assert.equal(open.calls.length, 2);
    const approve = C.ERC20.parseTransaction({ data: open.calls[0].data });
    assert.deepEqual([open.calls[0].to.toLowerCase(), approve.args[0].toLowerCase(), approve.args[1]], [C.ADDRESSES.usdc, C.ADDRESSES.router, 20000000n], 'exactly 20 USDC, to GMX\'s Router');
    const steps = C.EXCHANGE_ROUTER.decodeFunctionData('multicall', open.calls[1].data)[0].map(x => C.EXCHANGE_ROUTER.parseTransaction({ data: x }));
    assert.deepEqual(steps.map(s => s.name), ['sendWnt', 'sendTokens', 'createOrder', 'sendWnt', 'createOrder']);
    for (const s of steps.filter(x => x.name === 'createOrder')) {
      assert.deepEqual([s.args[0].addresses.receiver.toLowerCase(), s.args[0].addresses.uiFeeReceiver.toLowerCase()], [U, RECEIVER]);
    }
    console.log('✔ opened: an exact USDC approval to GMX\'s Router, then the order and its stop-loss, paying only the wallet');

    // The position and its stop-loss, read back; then a take-profit, a cancel and a close.
    await page.locator('#positions', { hasText: 'long' }).waitFor({ timeout: 15000 });
    assert.match(await page.textContent('#positions'), /\$100/);
    await page.locator('#orders', { hasText: 'StopLossDecrease' }).waitFor();
    // The chart: ETH's candles at GMX's oracle prices, with the position's entry on them and its stop-loss (below
    // them) on the bottom edge.
    await page.locator('#gmx-chart .plot rect.body').first().waitFor();
    assert.ok(await page.locator('#gmx-chart .plot rect.body').count() >= 100);
    assert.match(await page.textContent('#gmx-chart h3'), /ETH on GMX/);
    assert.match(await page.textContent('#gmx-chart .source'), /GMX's oracle prices/);
    await page.locator('#gmx-chart .lvl.entry', { hasText: 'Your long entry 2,000' }).waitFor({ timeout: 40000 });
    assert.equal(await page.textContent('#gmx-chart .lvl.stop.off'), 'Stop-loss (long) 1,800 ↓');
    await page.hover('#gmx-chart .plot');
    assert.doesNotMatch(await page.textContent('#gmx-chart .tip'), /traded/, 'GMX gives no volume');
    console.log('✔ chart drawn at GMX\'s oracle prices, with the position\'s entry and stop-loss');
    await page.getByRole('button', { name: 'Cancel' }).click();
    await page.locator('#account-msg', { hasText: 'Cancelled' }).waitFor();
    const cancel = C.EXCHANGE_ROUTER.parseTransaction({ data: bundles.at(-1).calls[0].data });
    assert.deepEqual([cancel.name, cancel.args[0]], ['cancelOrder', '0x' + 'ab'.repeat(32)]);
    await page.getByRole('button', { name: 'Close', exact: true }).click();
    await page.locator('#account-msg', { hasText: 'Sent. GMX\'s keepers close it' }).waitFor();
    const close = C.EXCHANGE_ROUTER.decodeFunctionData('multicall', bundles.at(-1).calls[0].data)[0].map(x => C.EXCHANGE_ROUTER.parseTransaction({ data: x }));
    assert.equal(Number(close[1].args[0].orderType), C.ORDER_TYPE.MarketDecrease);
    await page.locator('#positions', { hasText: 'No GMX positions' }).waitFor({ timeout: 15000 });
    console.log('✔ the stop-loss cancelled and the position closed, each sent by the wallet');

    // Paused: opening is refused with the reason, before the wallet is asked anything.
    await require('../../src/admin/services').set('gmx', 'paused', { wallet: '0xtest', reason: 'test' });
    const before = bundles.length;
    await page.click('#o-go');
    await page.locator('#order-msg', { hasText: 'paused' }).waitFor();
    assert.equal(bundles.length, before);
    console.log('✔ paused: opening refused before the wallet is asked');

    assert.deepEqual(errors, []);
    console.log('all gmx page checks passed');
  } finally {
    await browser.close();
    server.close();
    await db.getPool().end();
  }
})().catch(err => { console.error('✘', err); process.exit(1); });
