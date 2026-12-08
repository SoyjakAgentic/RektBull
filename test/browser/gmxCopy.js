/**
 * GMX traders on the GMX page, in a real Chromium: RektBull's board of GMX traders (from GMX's indexer, a stand-in),
 * following the top one, their open read from GMX's contracts (stand-ins) and shown, and a one-tap copy the wallet
 * sends: an exact USDC approval to GMX's Router, then the same market and side with the follow's collateral, capped
 * leverage and stop-loss, paying only the wallet. Then the trader's close, and "Close mine". Needs a database:
 *
 *   TEST_DATABASE_URL=postgres://… node test/browser/gmxCopy.js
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
  await require('../../src/compliance/regions').set('gmx', [], { wallet: '0xtest', reason: 'tests run from no country' });

  const wallet = ethers.Wallet.createRandom();
  const U = wallet.address.toLowerCase();
  const L = '0x' + 'a1'.repeat(20); // the top trader
  const { C, gmxApi, chainState, position, ETH_MARKET, BTC_MARKET, e30 } = require('../helpers/gmxChain').install({ U, RECEIVER });
  const E30 = 10n ** 30n;
  const d30 = n => (BigInt(n) * E30).toString();
  gmxApi.setSquidTransport(async (_url, body) => (body.query.includes('periodAccountStats')
    ? { status: 200, data: { data: { periodAccountStats: [{ id: ethers.getAddress(L), closedCount: 40, wins: 30, losses: 10, maxCapital: d30(20000), volume: d30(900000), realizedPnl: d30(5000), realizedFees: d30(300), realizedSwapFees: '0', realizedPriceImpact: '0', realizedSwapImpact: '0', positiveFundingFeesUsd: '0', startUnrealizedPnl: '0', startUnrealizedFees: '0' }] } } }
    : { status: 200, data: { data: { positions: [] } } }));

  const server = require('../../src/app').createApp().listen(0);
  const url = `http://127.0.0.1:${server.address().port}`;
  const { chromium } = require('playwright');
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
  await page.exposeFunction('__sign', async hex => wallet.signMessage(ethers.getBytes(hex)));
  const bundles = [];
  await page.exposeFunction('__bundle', async json => { bundles.push(JSON.parse(json)); });
  await page.addInitScript(addr => {
    let chainId = '0x1';
    const provider = {
      request: async ({ method, params }) => {
        if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [addr];
        if (method === 'eth_chainId') return chainId;
        if (method === 'wallet_switchEthereumChain') { chainId = params[0].chainId; return null; }
        if (method === 'personal_sign') return window.__sign(params[0]);
        if (method === 'wallet_sendCalls') { await window.__bundle(JSON.stringify(params[0])); return { id: 'bundle-' + Date.now() }; }
        if (method === 'wallet_getCallsStatus') return { status: 200, receipts: [{ transactionHash: '0x' + 'b1'.repeat(32) }] };
        throw new Error('stand-in wallet: ' + method);
      },
    };
    window.addEventListener('eip6963:requestProvider', () => window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: { info: { uuid: 'test', name: 'Test Wallet' }, provider } })));
    window.confirm = () => true;
  }, wallet.address);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const copy = require('../../src/gmx/copy');
  const read = async () => { await db.query('UPDATE gmx_copy_leaders SET checked_at = NULL'); await copy.tick(); };

  try {
    await page.goto(url + '/gmx');
    await page.locator('#t-list tr', { hasText: '$4,700' }).waitFor();
    assert.match(await page.textContent('#t-list'), /Consistent/);
    assert.match(await page.textContent('#t-src'), /GMX's indexer/);
    // Not signed in: Follow fills the trader in and asks to sign in first.
    await page.locator('#t-list').getByRole('button', { name: 'Follow' }).click();
    await page.locator('#connect-msg', { hasText: 'Sign in with your wallet to follow this trader' }).waitFor();
    console.log('✔ the board of GMX traders, from GMX\'s indexer; Follow asks to sign in first');

    await page.getByRole('button', { name: 'Connect Test Wallet' }).click();
    await page.getByRole('button', { name: 'Sign in with this wallet' }).click();
    await page.getByText('Signed in.').waitFor();
    await page.locator('#copy-card').waitFor();
    assert.equal(await page.inputValue('#c-leader'), L, 'the trader picked before signing in is filled in');
    await page.fill('#c-lev', '4');
    await page.click('#c-go');
    await page.locator('#c-form-msg', { hasText: 'Following GMX top #1 (7d)' }).waitFor();
    await page.locator('#c-follows', { hasText: '4×' }).waitFor();
    console.log('✔ followed, with a 4× cap and the default stop-loss and limit');

    // The trader's first read (an ETH long they held already), then a 10× BTC short they open.
    chainState.accounts[L] = [position({ account: L, at: 1764000000n })];
    await read();
    chainState.accounts[L] = [
      position({ account: L, at: 1764000000n }),
      position({ account: L, market: BTC_MARKET, isLong: false, sizeUsd: 10000n * e30, tokens: 16666667n, collateral: 1000n * 10n ** 6n, at: BigInt(Math.floor(Date.now() / 1000) + 5) }),
    ];
    await read();
    const { rows: [sig] } = await db.query(`SELECT id FROM gmx_copy_signals WHERE kind = 'open'`);
    await page.goto(`${url}/gmx?signal=${sig.id}#copy-card`);
    await page.locator('#c-signals tr.hl', { hasText: 'Opened a short on BTC at 10×' }).waitFor();
    // Arriving from an alert, the wallet is connected again (the sign-in is kept); until then the page says to.
    await page.locator('#c-signals').getByRole('button', { name: 'Copy' }).click();
    await page.locator('#c-msg', { hasText: 'Connect your wallet first' }).waitFor();
    assert.equal(bundles.length, 0);
    await page.getByRole('button', { name: 'Connect Test Wallet' }).click();
    assert.equal(await page.locator('#c-signals tr').count(), 1, 'what the trader held before is not a signal');

    chainState.allowance = 0n;
    await page.locator('#c-signals').getByRole('button', { name: 'Copy' }).click();
    await page.locator('#c-msg', { hasText: 'Sent: a 4× short on BTC' }).waitFor();
    const b = bundles.at(-1);
    assert.equal(b.chainId, '0xa4b1');
    const approve = C.ERC20.parseTransaction({ data: b.calls[0].data });
    assert.deepEqual([b.calls[0].to.toLowerCase(), approve.args[0].toLowerCase(), approve.args[1]], [C.ADDRESSES.usdc, C.ADDRESSES.router, 20000000n], 'exactly 20 USDC, to GMX\'s Router');
    const created = C.EXCHANGE_ROUTER.decodeFunctionData('multicall', b.calls[1].data)[0].map(x => C.EXCHANGE_ROUTER.parseTransaction({ data: x })).filter(x => x.name === 'createOrder').map(x => x.args[0]);
    assert.equal(created.length, 2, 'the order and its stop-loss');
    for (const o of created) assert.deepEqual([o.addresses.receiver.toLowerCase(), o.addresses.uiFeeReceiver.toLowerCase(), o.addresses.market.toLowerCase(), o.isLong], [U, RECEIVER, BTC_MARKET, false]);
    assert.equal(created[0].numbers.sizeDeltaUsd, 80n * e30, '20 USDC at the 4× cap (the trader used 10×)');
    console.log('✔ one tap: the wallet sent the copy, an exact approval then the order with its stop-loss, paying only the wallet');

    // The trader closes the ETH long they held before following: copying a close closes the user's own long.
    chainState.positions = [position()];
    chainState.accounts[L] = chainState.accounts[L].slice(1);
    await read();
    await page.reload();
    await page.getByRole('button', { name: 'Connect Test Wallet' }).click();
    await page.locator('#c-signals').getByRole('button', { name: 'Close mine' }).click();
    await page.locator('#c-msg', { hasText: 'Sent: closing your long on ETH' }).waitFor();
    const close = C.EXCHANGE_ROUTER.decodeFunctionData('multicall', bundles.at(-1).calls[0].data)[0].map(x => C.EXCHANGE_ROUTER.parseTransaction({ data: x }));
    assert.deepEqual([Number(close[1].args[0].orderType), close[1].args[0].addresses.market.toLowerCase()], [C.ORDER_TYPE.MarketDecrease, ETH_MARKET]);
    console.log('✔ the trader\'s close: "Close mine" closed the user\'s own long, sent by the wallet');

    assert.deepEqual(errors, []);
    console.log('all gmx copy checks passed');
  } finally {
    await browser.close();
    server.close();
    await db.getPool().end();
  }
})().catch(err => { console.error('✘', err); process.exit(1); });
