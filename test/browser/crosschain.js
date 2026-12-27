/**
 * Drives the Trade page's cross-chain card in a real browser (Playwright's Chromium) with a stand-in wallet, against
 * a test server whose Relay answers with a real quote (test/fixtures/crosschain, rewritten to the test wallet) and
 * whose simulation always passes. Checks the plan shows the provider, RektBull's 0.5% and each check with its
 * source; that the wallet is asked for exactly Relay's approval and deposit; that the swap is followed until it
 * arrives; that a quote paying anyone else is refused on the page; and no page errors, at phone width too.
 *
 *   TEST_DATABASE_URL=postgres://… node test/browser/crosschain.js
 *
 * Not part of `npm test` (it needs a browser). Exits non-zero on failure.
 */
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { ethers } = require('ethers');

const DB = process.env.TEST_DATABASE_URL;
if (!DB) { console.error('set TEST_DATABASE_URL'); process.exit(1); }
const FEE = '0x999999cf1046e68e36e1aa2e0e07105eddd1f08e';
const DEPOSITORY = '0x4cd00e387622c35bddb9b4c962c136462338bc31';
const USDC_BASE = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
Object.assign(process.env, { DATABASE_URL: DB, JWT_SECRET: 'test', SWAP_FEE_WALLET_EVM: FEE, RELAY_API_KEY: 'test' });

(async () => {
  const db = require('../../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../../src/config/migrate').migrate();
  const wallet = ethers.Wallet.createRandom();
  const me = wallet.address.toLowerCase();
  const raw = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'crosschain', 'relay_base_usdc_to_arbitrum_eth.json'), 'utf8')
    .split('d8da6bf26964af9d7eed9e03e53415d37aa96045').join(me.slice(2)); // in the JSON and in the deposit's calldata
  let tamper = false;
  let delivered = false;
  require('../../src/providers/relay').setTransport(async (method, p) => {
    if (p === '/quote/v3') { const q = JSON.parse(raw); if (tamper) q.details.recipient = '0x000000000000000000000000000000000000dead'; return q; }
    if (p === '/intents/status/v3') return delivered ? { status: 'success', txHashes: ['0x' + 'cd'.repeat(32)] } : { status: 'pending' };
    throw new Error(`unexpected Relay call ${p}`);
  });
  require('../../src/providers/lifi').setTransport(async () => { throw new Error('LI.FI has no route here (test)'); });
  const rpc = require('../../src/providers/rpc');
  rpc.evmRpc = async (chain, method, params) => {
    if (method === 'eth_simulateV1') return [{ calls: params[0].blockStateCalls[0].calls.map(() => ({ status: '0x1' })) }];
    if (method === 'eth_call') return '0x' + '00'.repeat(128); // the automatic-trading card's limits read: none set
    throw new Error(`unexpected RPC ${method}`);
  };
  const { createApp } = require('../../src/app');
  const server = createApp().listen(0);
  const url = `http://127.0.0.1:${server.address().port}`;

  const { chromium } = require('playwright');
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const sent = [];
  await page.exposeFunction('__sign', async hex => wallet.signMessage(ethers.getBytes(hex)));
  await page.exposeFunction('__sent', tx => { sent.push(tx); return '0x' + String(sent.length).padStart(64, '0'); });
  await page.addInitScript(addr => {
    let chainId = '0x1';
    const provider = {
      request: async ({ method, params }) => {
        if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [addr];
        if (method === 'eth_chainId') return chainId;
        if (method === 'wallet_switchEthereumChain') { chainId = params[0].chainId; return null; }
        if (method === 'personal_sign') return window.__sign(params[0]);
        if (method === 'wallet_sendCalls') throw Object.assign(new Error('Method not supported'), { code: 4200 });
        if (method === 'eth_sendTransaction') return window.__sent({ ...params[0], chainId });
        if (method === 'eth_getTransactionReceipt') return { status: '0x1' };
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
    await page.locator('#xc-card').waitFor();
    assert.match(await page.textContent('#xc-fee-note'), /RektBull's fee is 0\.5% of what you send/);
    assert.deepEqual(await page.$$eval('#xc-from-chain option', o => o.map(x => x.value)), ['ethereum', 'base', 'arbitrum', 'optimism', 'polygon', 'bsc', 'solana']);
    console.log('✔ the card: seven chains, the fee stated up front');

    await page.selectOption('#xc-from-chain', 'base');
    await page.selectOption('#xc-from-token', 'USDC');
    await page.selectOption('#xc-to-chain', 'arbitrum');
    await page.selectOption('#xc-to-token', 'ETH');
    await page.fill('#xc-amount', '100');
    await page.click('#xc-quote');
    await page.locator('#xc-plan', { hasText: 'Through Relay' }).waitFor();
    const plan = await page.textContent('#xc-plan');
    assert.match(plan, /You send 100 USDC on Base/);
    assert.match(plan, /You receive about 0\.05\d+ ETH on Arbitrum/);
    assert.match(plan, new RegExp(`at your own wallet ${wallet.address.slice(0, 6)}`, 'i'));
    assert.match(plan, /RektBull 0\.5% \(\$0\.5\)/);
    assert.match(plan, /Relay quote \(fees\.app\)/, 'each check names its source');
    assert.match(plan, /eth_simulateV1/);
    assert.match(plan, /LI\.FI: LI\.FI couldn't quote it/);
    assert.equal(sent.length, 0, 'nothing is sent before the click');
    console.log('✔ the plan: Relay, what arrives at the user\'s own wallet, RektBull\'s 0.5%, each check with its source');

    await page.click('#xc-go');
    for (let i = 0; i < 100 && sent.length < 2; i++) await page.waitForTimeout(100);
    assert.equal(sent.length, 2);
    assert.equal(sent[0].to.toLowerCase(), USDC_BASE, 'first Relay\'s approval');
    assert.deepEqual(new ethers.Interface(['function approve(address,uint256)']).decodeFunctionData('approve', sent[0].data).map(String), [ethers.getAddress(DEPOSITORY), '100000000']);
    assert.equal(sent[1].to.toLowerCase(), DEPOSITORY, 'then the deposit, to Relay\'s Depository');
    assert.ok(sent.every(t => t.chainId === '0x2105'), 'on Base');
    await page.locator('#xc-msg', { hasText: 'this page follows it' }).waitFor();
    const { rows: [row] } = await db.query('SELECT status, tx_hash, recipient FROM crosschain_swaps');
    assert.equal(row.status, 'submitted'); assert.equal(row.recipient, me);
    delivered = true;
    await page.locator('#xc-msg', { hasText: 'Arrived on Arbitrum' }).waitFor({ timeout: 20000 });
    assert.match(await page.textContent('#xc-history'), /Base → Arbitrum: USDC → 0\.05\d+ ETH via Relay, arrived/);
    console.log('✔ the swap: Relay\'s approval and deposit, sent by the wallet, followed until it arrived');

    tamper = true;
    await page.click('#xc-quote');
    await page.locator('#xc-msg', { hasText: 'not your own wallet' }).waitFor();
    assert.equal(await page.isVisible('#xc-go'), false, 'nothing to send');
    console.log('✔ a quote paying anyone else: refused, with why');

    await page.setViewportSize({ width: 375, height: 800 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false, 'no sideways scroll at phone width');
    await page.locator('#xc-card').screenshot({ path: process.env.SCREENSHOT || '/tmp/rektbull-crosschain.png' });
    console.log('✔ phone width: no sideways scroll');

    assert.deepEqual(errors.filter(e => !/Failed to load resource/.test(e)), [], 'no page errors');
    console.log('ok: cross-chain swaps on the Trade page');
  } catch (err) {
    console.error('FAILED:', err.message, errors);
    await page.screenshot({ path: '/tmp/rektbull-crosschain-failed.png', fullPage: true }).catch(() => {});
    process.exitCode = 1;
  } finally {
    await browser.close();
    server.close();
    await db.getPool().end();
  }
})();
