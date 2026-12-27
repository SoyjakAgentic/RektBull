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
const { fakeKms, WRAP_KEY } = require('../helpers/fakeKms');
const IPS = '203.0.113.7';
Object.assign(process.env, {
  DATABASE_URL: DB, JWT_SECRET: 'test', NEW_WALLET_CHECK_CHAINS: '', ASTER_ENABLED: 'true', ASTER_BUILDER_ADDRESS: BUILDER, ASTER_BUILDER_FEE_RATE: '0.0001',
  ASTER_AUTO_ENABLED: 'true', ASTER_AGENT_IP_WHITELIST: IPS, KMS_AGENT_WRAP_KEY: WRAP_KEY, HL_COPY_ENABLED: 'true', HL_NETWORK: 'testnet',
});

(async () => {
  const db = require('../../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../../src/config/migrate').migrate();
  // The browser's requests carry no country, so Aster's own region list would refuse them: clear it here.
  for (const v of ['aster', 'aster_auto']) await require('../../src/compliance/regions').set(v, [], { wallet: '0xtest', reason: 'tests run from no country' });
  // The account's own Aster key is made by the signing service (in-process, under a stand-in KMS) when the trade service
  // passes by: here every half second.
  const ledger = require('../../src/signer/ledger');
  await ledger.resetForTests();
  require('../../src/signer/keystore').setClientForTests(fakeKms());
  const agentKeys = require('../../src/aster/agentKeys');
  const making = setInterval(() => agentKeys.provision().catch(() => {}), 500);
  // The trader being copied, on the stand-in Hyperliquid: nothing open yet.
  require('../../src/providers/hyperliquid').setTransport(async (_p, b) => (b.type === 'clearinghouseState' ? { marginSummary: { accountValue: '1000' }, assetPositions: [] } : null));
  const A = require('../../public/aster-core.js');

  // The stand-in Aster.
  const sent = [];
  // The wallet approved RektBull's builder before, at a lower rate than this server's: raising it is UpdateBuilder.
  const agents = []; const builders = [{ builderAddress: BUILDER, maxFeeRate: '0.00005' }];
  let position = null;
  const klineReads = [];
  const form = s => Object.fromEntries(s.split('&').map(p => p.split('=')));
  require('../../src/providers/aster').setTransport(async ({ method, path, query, body }) => {
    const ok = data => ({ status: 200, data });
    if (path === '/fapi/v3/exchangeInfo') return ok({ symbols: [{ symbol: 'BTCUSDT', baseAsset: 'BTC', quoteAsset: 'USDT', contractType: 'PERPETUAL', status: 'TRADING', filters: [{ filterType: 'LOT_SIZE', stepSize: '0.001', minQty: '0.001' }, { filterType: 'MARKET_LOT_SIZE', stepSize: '0.001' }, { filterType: 'PRICE_FILTER', tickSize: '0.1' }, { filterType: 'MIN_NOTIONAL', notional: '5' }] }] });
    if (path === '/fapi/v3/ticker/24hr') return ok([{ symbol: 'BTCUSDT', lastPrice: '65000', priceChangePercent: '1.2', quoteVolume: '900000000' }]);
    if (path === '/fapi/v3/premiumIndex') return ok([{ symbol: 'BTCUSDT', markPrice: '65000', lastFundingRate: '0.0001' }]);
    if (path.startsWith('/fapi/v3/klines?')) {
      // The chart's candles: 120 of the size asked, around 65,000; [open time, o, h, l, c, volume, close time, quote volume, …].
      const q = new URLSearchParams(path.split('?')[1]);
      klineReads.push(`${q.get('symbol')}:${q.get('interval')}:${q.get('limit')}`);
      const sec = { '1m': 60, '5m': 300, '15m': 900, '1h': 3600, '4h': 14400, '1d': 86400 }[q.get('interval')] * 1000;
      const start = Math.floor(Date.now() / sec) * sec - 119 * sec;
      return ok(Array.from({ length: 120 }, (_, i) => {
        const o = 65000 + 200 * Math.sin(i / 7); const c = 65000 + 200 * Math.sin((i + 1) / 7);
        return [start + i * sec, String(o), String(Math.max(o, c) + 30), String(Math.min(o, c) - 30), String(c), '3.1', start + (i + 1) * sec - 1, '201500.5', 40, '1.5', '97500', '0'];
      }));
    }
    const p = form(query || body);
    sent.push({ method, path, p, signed: query || body });
    if (path === '/fapi/v3/approveAgent') { agents.push({ agentAddress: p.agentAddress.toLowerCase(), agentName: p.agentName, ipWhitelist: p.ipWhitelist, canWithdraw: false }); return ok({ code: 200, msg: 'success' }); }
    if (path === '/fapi/v3/approveBuilder') { builders.push({ builderAddress: p.builder, maxFeeRate: p.maxFeeRate }); return ok({ code: 200, msg: 'success' }); }
    if (path === '/fapi/v3/updateBuilder') { builders.forEach(b => { if (b.builderAddress === p.builder) b.maxFeeRate = p.maxFeeRate; }); return ok({ code: 200, msg: 'success' }); }
    if (path === '/fapi/v3/agent' && method === 'DELETE') { agents.splice(0, agents.length, ...agents.filter(a => a.agentAddress !== String(p.agentAddress).toLowerCase())); return ok({ code: 200, msg: 'success' }); }
    if (path === '/fapi/v3/agent') return agents.some(a => a.agentAddress === String(p.signer).toLowerCase()) ? ok(agents) : { status: 400, data: { code: -1000, msg: 'signer not authorized' } };
    if (path === '/fapi/v3/builder') return ok(builders);
    if (path === '/fapi/v3/balance') return ok([{ asset: 'USDT', balance: '500', availableBalance: '450', crossUnPnl: '0' }]);
    if (path === '/fapi/v3/positionRisk') return ok(position ? [position] : []);
    // With a position, its stop-loss (placed on Aster itself): the chart draws it.
    if (path === '/fapi/v3/openOrders') return ok(position ? [{ symbol: 'BTCUSDT', orderId: 9, side: 'SELL', type: 'STOP_MARKET', price: '0', stopPrice: '64900', origQty: position.positionAmt, reduceOnly: true, closePosition: false }] : []);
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
    // The earlier, lower approval can still be removed here, not only raised.
    await page.locator('#fee-status', { hasText: 'Your earlier approval (at most 0.005% of each fill)' }).waitFor();
    assert.equal(await page.isVisible('#fee-revoke'), true, 'an approval below today\'s rate can still be removed');
    await page.click('#fee-approve');
    await page.locator('#fee-status', { hasText: 'Approved: at most 0.01% of each fill' }).waitFor();
    const raise = sent.filter(s => s.path === '/fapi/v3/updateBuilder').at(-1);
    assert.deepEqual([raise.p.builder, raise.p.maxFeeRate], [BUILDER, '0.0001'], 'the earlier, lower approval raised with UpdateBuilder');
    assert.equal(sent.filter(s => s.path === '/fapi/v3/approveBuilder').length, 0, 'not a second ApproveBuilder');
    console.log('✔ fee approved (an earlier, lower approval raised)');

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

    // The chart: the market picked for the order, from Aster's klines, with the new position's entry and stop-loss
    // on the candles and its liquidation price (below them) on the bottom edge.
    await page.locator('#aster-chart .plot rect.body').first().waitFor();
    assert.ok(await page.locator('#aster-chart .plot rect.body').count() >= 100);
    assert.match(await page.textContent('#aster-chart h3'), /BTC on Aster/);
    assert.match(await page.textContent('#aster-chart .source'), /Aster's futures API \(klines/);
    assert.ok(klineReads.includes('BTCUSDT:1h:120'), 'one read of 120 hourly candles');
    await page.locator('#aster-chart .lvl.entry', { hasText: 'Your long entry 65,000' }).waitFor({ timeout: 40000 });
    assert.equal(await page.textContent('#aster-chart .lvl.stop'), 'Stop-loss 64,900');
    assert.equal(await page.locator('#aster-chart .lvl.stop.off').count(), 0, 'the stop-loss is within the candles: drawn on them');
    assert.equal(await page.textContent('#aster-chart .lvl.liq.off'), 'Liquidation 50,000 ↓');
    await page.hover('#aster-chart .plot');
    assert.match(await page.textContent('#aster-chart .tip'), /close [\d,.]+ · \$201,501 traded/);
    console.log('✔ chart drawn with the position\'s entry, stop-loss and liquidation price');

    // The position, closed reduce-only.
    await page.locator('#positions button', { hasText: 'Close' }).click();
    await page.locator('#account-msg', { hasText: 'Closed BTCUSDT' }).waitFor();
    const closeOrder = sent.filter(s => s.path === '/fapi/v3/order').at(-1);
    assert.deepEqual([closeOrder.p.side, closeOrder.p.reduceOnly, closeOrder.p.quantity], ['SELL', 'true', '0.003']);
    console.log('✔ position closed with a reduce-only order');

    // Automatic trading: the account's own key, made for it, approved with terms the wallet signs, locked to RektBull's
    // address; what's enforced where.
    await page.locator('#auto-card').waitFor();
    assert.match(await page.textContent('#auto-terms'), /not onchain and not by Aster/);
    assert.match(await page.textContent('#auto-terms'), /margin in your Aster account/);
    await page.fill('#a-trade', '100'); await page.fill('#a-day', '300'); await page.fill('#a-lev', '3');
    // A market risk to opt into, with its notice, asked once more before it's taken.
    assert.match(await page.textContent('#a-optins'), /Thin markets\..*less than \$5,000,000 in 24 hours/);
    await page.check('#a-opt-thin');
    await page.evaluate(() => { window.__asked = []; window.confirm = m => { window.__asked.push(m); return true; }; });
    await page.click('#a-grant');
    await page.locator('#a-status', { hasText: 'On until' }).waitFor();
    assert.match((await page.evaluate(() => window.__asked)).join('\n'), /Thin markets: .*margin in your Aster account/s);
    assert.match(await page.textContent('#a-status'), /you chose: Thin markets/);
    // Changed while the key is on, without approving it again: off at once; back on, asked once more.
    assert.equal(await page.isVisible('#a-risks-save'), true);
    assert.equal(await page.isVisible('#a-grant'), false);
    await page.uncheck('#a-opt-thin');
    await page.click('#a-risks-save');
    await page.locator('#a-msg', { hasText: 'takes no market risks' }).waitFor();
    // The message comes first, then the page reads the grant again: wait for the status to show it.
    await page.waitForFunction(() => /On until/.test(document.getElementById('a-status').textContent) && !/you chose/.test(document.getElementById('a-status').textContent));
    await page.evaluate(() => { window.__asked = []; });
    await page.check('#a-opt-thin');
    await page.click('#a-risks-save');
    await page.locator('#a-status', { hasText: 'you chose: Thin markets' }).waitFor();
    assert.match((await page.evaluate(() => window.__asked)).join('\n'), /Thin markets: /);
    const { rows: [ownKey] } = await db.query(`SELECT address FROM aster_agent_keys WHERE status = 'granted'`);
    const grantReq = sent.filter(s => s.path === '/fapi/v3/approveAgent').at(-1);
    assert.deepEqual([grantReq.p.agentAddress.toLowerCase(), grantReq.p.agentName, grantReq.p.ipWhitelist, grantReq.p.canWithdraw], [ownKey.address, 'rektbull-auto', IPS, 'false']);
    // The terms the wallet signed are with the signing service: the latest, thin markets on.
    const { rows: [held] } = await db.query('SELECT terms FROM signer.aster_terms WHERE agent = $1', [ownKey.address]);
    assert.deepEqual([held.terms.maxTradeUsd, held.terms.maxDayUsd, held.terms.maxLeverage, held.terms.thinMarkets], [100, 300, 3, true]);
    assert.equal(A.recoverUser('ApproveAgent', grantReq.p), wallet.address.toLowerCase(), 'the wallet signed it');
    // The fees on the trades RektBull decides: the earlier 0.01% approval raised to 0.10% (UpdateBuilder).
    await page.click('#a-fee');
    await page.locator('#a-msg', { hasText: 'Fees approved.' }).waitFor();
    assert.equal(sent.filter(s => s.path === '/fapi/v3/updateBuilder').at(-1).p.maxFeeRate, '0.001');
    console.log('✔ automatic trading approved: the account\'s own key and its signed terms, perps only, locked to RektBull\'s address; its fees approved');

    // Copying a Hyperliquid trader onto Aster.
    await page.locator('#copy-card').waitFor();
    const leaderAddr = ethers.Wallet.createRandom().address;
    await page.fill('#c-leader', leaderAddr);
    await page.click('#c-go');
    await page.locator('#c-msg', { hasText: 'onto Aster' }).waitFor();
    await page.locator('#c-follows', { hasText: 'Copying' }).waitFor();
    assert.match(await page.textContent('#c-terms'), /USDT perpetual on Aster/);
    await page.locator('#c-follows button', { hasText: 'Stop' }).first().click();
    await page.locator('#c-msg', { hasText: 'Stopped copying' }).waitFor();
    console.log('✔ a Hyperliquid trader copied onto Aster, then stopped');

    // Stopping automatic trading, with the wallet's removal of RektBull's key.
    // The removal itself, not the last call: the page reloads its overview at once, and the server's read of the keys
    // on Aster (GET /fapi/v3/agent) can land before this line on a slow machine (#206's CI).
    const removals = () => sent.filter(s => s.path === '/fapi/v3/agent' && s.method === 'DELETE');
    const before = removals().length;
    await page.click('#a-revoke');
    await page.locator('#a-msg', { hasText: 'removed from your Aster account' }).waitFor();
    assert.equal(removals().length, before + 1, 'one removal sent');
    assert.equal(removals().at(-1).p.agentAddress.toLowerCase(), ownKey.address);
    console.log('✔ automatic trading stopped, RektBull\'s key removed');

    // Ended: revoked by the wallet, and gone from the browser.
    await page.click('#agent-revoke');
    await page.locator('#setup-msg', { hasText: 'ended and removed' }).waitFor();
    assert.equal(removals().length, before + 2, 'the trading key\'s removal sent too');
    const ended = removals().at(-1).p.agentAddress;
    assert.match(String(ended), /^0x[0-9a-f]{40}$/);
    assert.notEqual(ended.toLowerCase(), ownKey.address, 'this time the browser\'s own key');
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
    clearInterval(making);
    await browser.close();
    server.close();
    await ledger.end();
    await db.getPool().end();
  }
})().catch(err => { console.error(err); process.exit(1); });
