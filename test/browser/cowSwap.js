/**
 * Drives the Trade page's CoW Swap card in a real browser (Playwright's Chromium) with a stand-in wallet that really
 * signs, against a test server whose CoW order book answers with a real quote (test/fixtures/cow, rewritten to what
 * was asked) and whose Trade desk checks pass. Checks the plan shows RektBull's 1% partner fee, the network cost and
 * each check with its source; that the wallet approves exactly the amount sold to CoW's vault relayer, then signs an
 * order paying its own wallet; that the order is followed until it fills; that a cancel is a signature too; that a
 * quote paying anyone else is refused on the page; and no page errors, at phone width too.
 *
 *   TEST_DATABASE_URL=postgres://… node test/browser/cowSwap.js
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
const USDC_BASE = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const TOKEN = '0x' + 'ab'.repeat(20);
Object.assign(process.env, { DATABASE_URL: DB, JWT_SECRET: 'test', SWAP_FEE_WALLET_EVM: FEE, SWAP_FEE_BPS: '100', TRADING_ENABLED: 'true' });

(async () => {
  const db = require('../../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../../src/config/migrate').migrate();
  const wallet = ethers.Wallet.createRandom();
  const me = wallet.address.toLowerCase();
  const cow = require('../../src/trade/cow');
  let tamper = false;
  let status = 'open';
  const posted = [];
  require('../../src/providers/cow').setTransport(async (method, p, { body } = {}) => {
    if (p.endsWith('/quote')) {
      const q = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'cow', 'quote_base_usdc_weth.json'), 'utf8'));
      Object.assign(q.quote, { sellToken: body.sellToken, buyToken: body.buyToken, receiver: tamper ? '0x000000000000000000000000000000000000dead' : body.receiver,
        appData: body.appData, appDataHash: body.appDataHash, sellAmount: String(BigInt(body.sellAmountBeforeFee) - 2771n), validTo: Math.floor(Date.now() / 1000) + 1200 });
      return q;
    }
    if (method === 'POST' && p.endsWith('/orders')) { posted.push(body); return cow.uidOf({ chain: 'base', wallet: body.from, order_data: { ...body, appData: body.appDataHash } }); }
    if (method === 'GET' && /\/orders\/0x/.test(p)) return status === 'fulfilled' ? { status, executedSellAmount: '100000000', executedBuyAmount: '58900000000000000' } : { status };
    if (p.endsWith('/trades')) return [{ txHash: '0x' + 'cd'.repeat(32) }];
    if (method === 'DELETE') { status = 'cancelled'; return 'Cancelled'; }
    throw new Error(`unexpected CoW call ${method} ${p}`);
  });
  const rules = require('../../src/trade/rules');
  rules.prepare = async () => ({ checks: [{ check: 'token_risk', ok: true, detail: 'verdict low', source: 'GoPlus, RektBull' }], quote: { sellAmount: 100000000n, buyAmount: 59000000000000000n, taxBps: 0 } }); // 0x's quote for the same buy (CoW's price is held to it)
  const ERC20 = new ethers.Interface(['function balanceOf(address) view returns (uint256)', 'function allowance(address,address) view returns (uint256)', 'function decimals() view returns (uint8)', 'function symbol() view returns (string)']);
  const allowances = {}; // token -> what the wallet approved CoW's vault relayer for
  const rpc = require('../../src/providers/rpc');
  rpc.evmRpc = async (chain, method, params) => {
    if (method === 'eth_getCode') return [cow.SETTLEMENT, cow.VAULT_RELAYER].includes(params[0].toLowerCase()) ? '0x6080604052' : '0x';
    if (method === 'eth_call') {
      let fn;
      try { fn = ERC20.parseTransaction({ data: params[0].data }).name; } catch { return '0x' + '00'.repeat(128); } // the automatic-trading card's limits read: none set
      if (fn === 'balanceOf') return ethers.toBeHex(params[0].to.toLowerCase() === TOKEN ? 10n ** 21n : 10n ** 9n, 32);
      if (fn === 'allowance') return ethers.toBeHex(allowances[params[0].to.toLowerCase()] || 0n, 32);
      if (fn === 'decimals') return ethers.toBeHex(18n, 32);
      if (fn === 'symbol') return ERC20.encodeFunctionResult('symbol', ['RUG']);
    }
    throw new Error(`unexpected RPC ${method}`);
  };
  const { createApp } = require('../../src/app');
  const server = createApp().listen(0);
  const url = `http://127.0.0.1:${server.address().port}`;

  const { chromium } = require('playwright');
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const sent = [];
  const typed = [];
  await page.exposeFunction('__sign', async hex => wallet.signMessage(ethers.getBytes(hex)));
  await page.exposeFunction('__signTyped', async json => {
    const t = JSON.parse(json);
    typed.push(t);
    const { EIP712Domain, ...types } = t.types;
    return wallet.signTypedData(t.domain, types, t.message);
  });
  await page.exposeFunction('__sent', tx => {
    sent.push(tx);
    allowances[tx.to.toLowerCase()] = new ethers.Interface(['function approve(address,uint256)']).decodeFunctionData('approve', tx.data)[1];
    return '0x' + String(sent.length).padStart(64, '0');
  });
  await page.addInitScript(addr => {
    let chainId = '0x1';
    const provider = {
      request: async ({ method, params }) => {
        if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [addr];
        if (method === 'eth_chainId') return chainId;
        if (method === 'wallet_switchEthereumChain') { chainId = params[0].chainId; return null; }
        if (method === 'personal_sign') return window.__sign(params[0]);
        if (method === 'eth_signTypedData_v4') return window.__signTyped(params[1]);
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
    await page.locator('#cow-card').waitFor();
    assert.match(await page.textContent('#cow-fee-note'), /RektBull's fee is 1% of the trade, a CoW partner fee taken only if your order fills/);
    assert.deepEqual(await page.$$eval('#cow-chain option', o => o.map(x => x.value)), ['ethereum', 'base', 'arbitrum', 'bsc', 'polygon', 'avalanche', 'robinhood']);
    console.log('✔ the card: CoW\'s seven Trade desk chains, the fee stated up front');

    await page.selectOption('#cow-chain', 'base');
    await page.selectOption('#cow-base', 'USDC');
    await page.fill('#cow-token', TOKEN);
    await page.fill('#cow-amount', '100');
    await page.click('#cow-quote');
    await page.locator('#cow-plan', { hasText: 'Buy with $100 of USDC on Base' }).waitFor();
    const plan = await page.textContent('#cow-plan');
    assert.match(plan, /You get about 0\.0588\d* RUG, and at least 0\.0582\d* \(your 1% slippage\)/);
    assert.match(plan, new RegExp(`at your own wallet ${wallet.address.slice(0, 6)}`, 'i'));
    assert.match(plan, /RektBull 1% \(\$1, a CoW partner fee, taken by CoW at settlement only if the order fills\)/);
    assert.match(plan, /network 0\.002771 USDC/);
    assert.match(plan, /approves exactly 100 USDC for CoW's vault relayer/);
    assert.match(plan, /\(GoPlus, RektBull\)/, 'each check names its source');
    assert.match(plan, /the order's appData/);
    assert.equal(sent.length + typed.length, 0, 'nothing is sent or signed before the click');
    console.log('✔ the plan: what arrives at the user\'s own wallet, RektBull\'s 1% partner fee, the network cost, each check with its source');

    await page.click('#cow-go');
    await page.locator('#cow-msg', { hasText: 'Order placed' }).waitFor();
    assert.equal(sent.length, 1, 'one transaction: the approval');
    assert.equal(sent[0].to.toLowerCase(), USDC_BASE);
    assert.deepEqual(new ethers.Interface(['function approve(address,uint256)']).decodeFunctionData('approve', sent[0].data).map(String), [ethers.getAddress(cow.VAULT_RELAYER), '100000000']);
    assert.equal(sent[0].chainId, '0x2105', 'on Base');
    assert.equal(typed.length, 1);
    assert.equal(typed[0].primaryType, 'Order');
    assert.equal(typed[0].domain.verifyingContract, cow.SETTLEMENT);
    assert.equal(typed[0].message.receiver, me, 'the order pays the user\'s own wallet');
    assert.equal(posted.length, 1);
    assert.deepEqual(JSON.parse(posted[0].appData).metadata.partnerFee, { volumeBps: 100, recipient: FEE });
    assert.equal(ethers.verifyTypedData(typed[0].domain, cow.ORDER_TYPES, typed[0].message, posted[0].signature).toLowerCase(), me);
    await page.locator('#cow-history', { hasText: 'waiting for a solver' }).waitFor();
    console.log('✔ the order: an exact approval to CoW\'s vault relayer, then a signed order paying the user\'s own wallet, placed with RektBull\'s partner fee');

    status = 'fulfilled';
    await db.query('UPDATE cow_orders SET checked_at = NULL');
    await page.locator('#cow-msg', { hasText: 'Filled: 0.0589 RUG arrived in your wallet' }).waitFor({ timeout: 20000 });
    assert.match(await page.textContent('#cow-history'), /Base: Buy RUG with 100 USDC, filled \(0\.0589 RUG\)/);
    console.log('✔ followed until filled');

    // A sale, then cancelled: the cancellation is a signature too.
    status = 'open';
    await page.selectOption('#cow-side', 'sell');
    await page.fill('#cow-fraction', '50');
    await page.click('#cow-quote');
    await page.locator('#cow-plan', { hasText: 'Sell 500 RUG for USDC on Base' }).waitFor();
    // 0x can't price this sale here, so the comparison is shown as not run, not ticked; the sale still goes ahead.
    await page.locator('#cow-plan li.risk', { hasText: 'Not checked: CoW\'s price couldn\'t be compared with 0x\'s' }).waitFor();
    await page.click('#cow-go');
    await page.locator('#cow-msg', { hasText: 'Order placed' }).waitFor();
    assert.equal(sent.length, 2, 'one more transaction: the token\'s own approval');
    assert.equal(sent[1].to.toLowerCase(), TOKEN);
    assert.deepEqual(new ethers.Interface(['function approve(address,uint256)']).decodeFunctionData('approve', sent[1].data).map(String), [ethers.getAddress(cow.VAULT_RELAYER), String(500n * 10n ** 18n)]);
    await page.locator('#cow-history').getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.locator('#cow-msg', { hasText: 'Cancelled: nothing was sold' }).waitFor();
    assert.equal(typed.at(-1).primaryType, 'OrderCancellations');
    assert.match(await page.textContent('#cow-history'), /Sell 500 RUG for USDC, cancelled/);
    console.log('✔ a sale: half the holding, approved exactly, placed, and cancelled with a signature');

    tamper = true;
    await page.click('#cow-quote');
    await page.locator('#cow-msg', { hasText: 'not your own wallet' }).waitFor();
    assert.equal(await page.isVisible('#cow-go'), false, 'nothing to sign');
    console.log('✔ a quote paying anyone else: refused, with why');

    await page.setViewportSize({ width: 375, height: 800 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false, 'no sideways scroll at phone width');
    await page.locator('#cow-card').screenshot({ path: process.env.SCREENSHOT || '/tmp/rektbull-cow.png' });
    console.log('✔ phone width: no sideways scroll');

    assert.deepEqual(errors.filter(e => !/Failed to load resource/.test(e)), [], 'no page errors');
    console.log('ok: CoW Swap on the Trade page');
  } catch (err) {
    console.error('FAILED:', err.message, errors);
    await page.screenshot({ path: '/tmp/rektbull-cow-failed.png', fullPage: true }).catch(() => {});
    process.exitCode = 1;
  } finally {
    await browser.close();
    server.close();
    await db.getPool().end();
  }
})();
