/**
 * The Aster page in a real Chromium: markets, sign in, a trading key made in the browser and approved by the wallet
 * (perps only, never withdrawals), RektBull's fee approved, a market order signed by that key and sent with the fee,
 * a position closed (reduce-only), and the key ended. The wallet is a stand-in that signs with a test key; Aster is a
 * stand-in that remembers approvals and records what it's sent. Needs a database:
 *
 *   TEST_DATABASE_URL=postgres://… node test/browser/asterPage.js
 *
 * Not part of `npm test` (it needs a browser). Exits non-zero on failure.
 */
const assert = require('node:assert/strict');
const { ethers } = require('ethers');

const DB = process.env.TEST_DATABASE_URL;
if (!DB) { console.error('set TEST_DATABASE_URL'); process.exit(1); }
const BUILDER = '0x' + 'b1'.repeat(20);
Object.assign(process.env, { DATABASE_URL: DB, JWT_SECRET: 'test', NEW_WALLET_CHECK_CHAINS: '', ASTER_ENABLED: 'true', ASTER_BUILDER_ADDRESS: BUILDER, ASTER_BUILDER_FEE_RATE: '0.0001' });

(async () => {
  const db = require('../../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../../src/config/migrate').migrate();
  // The browser's requests carry no country, so Aster's own region list would refuse them: clear it here.
  await require('../../src/compliance/regions').set('aster', [], { wallet: '0xtest', reason: 'tests run from no country' });
  const A = require('../../public/aster-core.js');

  // The stand-in Aster.
  const sent = [];
  const agents = []; const builders = [];
  let position = null;
  const form = s => Object.fromEntries(s.split('&').map(p => p.split('=')));
  require('../../src/providers/aster').setTransport(async ({ method, path, query, body }) => {
    const ok = data => ({ status: 200, data });
    if (path === '/fapi/v3/exchangeInfo') return ok({ symbols: [{ symbol: 'BTCUSDT', baseAsset: 'BTC', quoteAsset: 'USDT', contractType: 'PERPETUAL', status: 'TRADING', filters: [{ filterType: 'LOT_SIZE', stepSize: '0.001', minQty: '0.001' }, { filterType: 'MARKET_LOT_SIZE', stepSize: '0.001' }, { filterType: 'PRICE_FILTER', tickSize: '0.1' }, { filterType: 'MIN_NOTIONAL', notional: '5' }] }] });
    if (path === '/fapi/v3/ticker/24hr') return ok([{ symbol: 'BTCUSDT', lastPrice: '65000', priceChangePercent: '1.2', quoteVolume: '900000000' }]);
    if (path === '/fapi/v3/premiumIndex') return ok([{ symbol: 'BTCUSDT', markPrice: '65000', lastFundingRate: '0.0001' }]);
    const p = form(query || body);
    sent.push({ method, path, p, signed: query || body });
    if (path === '/fapi/v3/approveAgent') { agents.push({ agentAddress: p.agentAddress, agentName: p.agentName, canWithdraw: false }); return ok({ code: 200, msg: 'success' }); }
    if (path === '/fapi/v3/approveBuilder') { builders.push({ builderAddress: p.builder, maxFeeRate: p.maxFeeRate }); return ok({ code: 200, msg: 'success' }); }
    if (path === '/fapi/v3/agent' && method === 'DELETE') { agents.splice(0); return ok({ code: 200, msg: 'success' }); }
    if (path === '/fapi/v3/agent') return agents.some(a => a.agentAddress === p.signer) ? ok(agents) : { status: 400, data: { code: -1000, msg: 'signer not authorized' } };
    if (path === '/fapi/v3/builder') return ok(builders);
    if (path === '/fapi/v3/balance') return ok([{ asset: 'USDT', balance: '500', availableBalance: '450', crossUnPnl: '0' }]);
    if (path === '/fapi/v3/positionRisk') return ok(position ? [position] : []);
    if (path === '/fapi/v3/openOrders') return ok([]);
    if (path === '/fapi/v3/marginType') return { status: 400, data: { code: -4046, msg: 'No need to change margin type.' } };
    if (path === '/fapi/v3/leverage') return ok({ leverage: Number(p.leverage), symbol: p.symbol });
    if (path === '/fapi/v3/order') {
      if (p.reduceOnly === 'true') position = null;
      else position = { symbol: 'BTCUSDT', positionAmt: p.quantity, entryPrice: '65000', markPrice: '65000', unRealizedProfit: '0', liquidationPrice: '50000', leverage: '3', marginType: 'isolated' };
      return ok({ orderId: 7, symbol: 'BTCUSDT', side: p.side, origQty: p.quantity, avgPrice: '65000', status: 'FILLED' });
    }
    return { status: 400, data: { code: -1, msg: 'unexpected ' + path } };
  });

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
    let chainId = '0xa4b1';
    window.__chains = [];
    const provider = {
      request: async ({ method, params }) => {
        if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [addr];
        if (method === 'eth_chainId') return chainId;
        if (method === 'wallet_switchEthereumChain') { chainId = params[0].chainId; window.__chains.push(chainId); return null; }
        if (method === 'personal_sign') return window.__sign(params[0]);
        if (method === 'eth_signTypedData_v4') return window.__signTyped(params[1]);
        throw new Error('stand-in wallet: ' + method);
      },
    };
    window.addEventListener('eip6963:requestProvider', () => window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: { info: { uuid: 'test', name: 'Test Wallet' }, provider } })));
    window.confirm = () => true;
  }, wallet.address);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));

  try {
    await page.goto(url + '/aster');
    await page.locator('#markets tr td button', { hasText: 'BTC' }).waitFor();
    assert.match(await page.textContent('#markets-msg'), /Aster's futures API/);
    await page.getByRole('button', { name: 'Connect Test Wallet' }).click();
    await page.getByRole('button', { name: 'Sign in with this wallet' }).click();
    await page.getByText('Signed in.').waitFor();
    console.log('✔ markets shown; signed in');

    // The trading key: made here, approved by the wallet for perps only, on BNB Chain's id.
    await page.locator('#setup-card').waitFor();
    await page.click('#agent-approve');
    await page.locator('#setup-msg', { hasText: 'Approved' }).waitFor();
    const approve = sent.find(s => s.path === '/fapi/v3/approveAgent');
    assert.deepEqual([approve.p.canWithdraw, approve.p.canSpotTrade, approve.p.canPerpTrade, approve.p.signatureChainId], ['false', 'false', 'true', '56']);
    assert.equal(A.recoverUser('ApproveAgent', approve.p), wallet.address.toLowerCase(), 'the wallet signed it');
    assert.deepEqual(await page.evaluate(() => window.__chains), ['0x38'], 'the wallet was switched to BNB Chain to sign');
    const stored = await page.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith('rb_aster_agent:')));
    assert.equal(stored.length, 1);
    const agentAddr = await page.evaluate(k => JSON.parse(localStorage.getItem(k)).address.toLowerCase(), stored[0]);
    assert.equal(approve.p.agentAddress, agentAddr);
    await page.locator('#agent-status', { hasText: 'can\'t withdraw' }).waitFor();
    console.log('✔ trading key approved (perps only, never withdrawals) and kept in the browser');

    // The fee, approved once; until then an opening order is refused by the page.
    await page.fill('#o-usd', '50');
    await page.click('#o-go');
    await page.locator('#order-msg', { hasText: 'less than one step of BTC' }).waitFor();
    await page.fill('#o-usd', '200');
    await page.click('#o-go');
    await page.locator('#order-msg', { hasText: 'Approve RektBull\'s fee first' }).waitFor();
    await page.click('#fee-approve');
    await page.locator('#fee-status', { hasText: 'Approved: at most 0.01% of each fill' }).waitFor();
    assert.deepEqual([sent.at(-1 - sent.slice().reverse().findIndex(s => s.path === '/fapi/v3/approveBuilder')).p.builder], [BUILDER]);
    console.log('✔ fee approved');

    // A market order, signed by the browser's key, with RektBull's builder and rate.
    await page.locator('#o-plan', { hasText: 'RektBull\'s fee: 0.01%' }).waitFor();
    await page.click('#o-go');
    await page.locator('#order-msg', { hasText: 'Filled' }).waitFor();
    const order = sent.find(s => s.path === '/fapi/v3/order');
    assert.deepEqual([order.p.symbol, order.p.side, order.p.type, order.p.quantity, order.p.builder, order.p.feeRate], ['BTCUSDT', 'BUY', 'MARKET', '0.003', BUILDER, '0.0001']);
    const [msg, sig] = order.signed.split('&signature=');
    const t = A.agentTypedData(msg);
    assert.equal(ethers.verifyTypedData(t.domain, t.types, t.message, sig).toLowerCase(), agentAddr, 'signed by the browser\'s key');
    assert.ok(sent.some(s => s.path === '/fapi/v3/leverage' && s.p.leverage === '3'), 'leverage set first');
    console.log('✔ market order signed in the browser and sent with the fee');

    // The position, closed reduce-only.
    await page.locator('#positions button', { hasText: 'Close' }).click();
    await page.locator('#account-msg', { hasText: 'Closed BTCUSDT' }).waitFor();
    const closeOrder = sent.filter(s => s.path === '/fapi/v3/order').at(-1);
    assert.deepEqual([closeOrder.p.side, closeOrder.p.reduceOnly, closeOrder.p.quantity], ['SELL', 'true', '0.003']);
    console.log('✔ position closed with a reduce-only order');

    // Ended: revoked by the wallet, and gone from the browser.
    await page.click('#agent-revoke');
    await page.locator('#setup-msg', { hasText: 'ended and removed' }).waitFor();
    assert.equal(sent.at(-1).path, '/fapi/v3/agent');
    assert.equal(sent.at(-1).method, 'DELETE');
    assert.equal(await page.evaluate(k => localStorage.getItem(k), stored[0]), null);
    assert.equal(await page.isHidden('#order-card'), true);
    console.log('✔ trading key ended');

    // Phone width: no sideways scroll.
    await page.setViewportSize({ width: 375, height: 800 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), true);
    console.log('✔ phone width: no sideways scroll');
    assert.deepEqual(errors, []);
    console.log('all passed');
  } finally {
    await browser.close();
    server.close();
    await db.getPool().end();
  }
})().catch(err => { console.error(err); process.exit(1); });
