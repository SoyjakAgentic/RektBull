/**
 * GMX automatic trading on the GMX page, in a real Chromium (docs/GMX.md, "Automatic trading"): the card says what GMX
 * enforces, what RektBull's signing service enforces (not onchain and not by GMX), the most a user can lose, the fee and
 * the gas; thin markets only after their risk notice; the wallet signs the terms for the key RektBull made and sends one
 * transaction to GMX's SubaccountRouter, which funds the key's gas from the wallet (never RektBull's); exact USDC and
 * WETH approvals to GMX's Router; a GMX follow made automatic; a Hyperliquid trader copied onto GMX; stopping, then
 * removing the key. The wallet signs for real (ethers) and records what it's asked to send; GMX's API, Arbitrum,
 * Hyperliquid and the signing service are stand-ins. Needs a database:
 *
 *   TEST_DATABASE_URL=postgres://… node test/browser/gmxAuto.js
 *
 * Not part of `npm test` (it needs a browser). Exits non-zero on failure.
 */
const assert = require('node:assert/strict');
const { ethers } = require('ethers');

const DB = process.env.TEST_DATABASE_URL;
if (!DB) { console.error('set TEST_DATABASE_URL'); process.exit(1); }
const RECEIVER = '0x' + 'b1'.repeat(20);
const AUTO_FEE = '0x' + 'b2'.repeat(20);
Object.assign(process.env, {
  DATABASE_URL: DB, JWT_SECRET: 'test', NEW_WALLET_CHECK_CHAINS: '', GMX_ENABLED: 'true', GMX_UI_FEE_RECEIVER: RECEIVER, GMX_UI_FEE_TENTHS_BPS: '10',
  GMX_AUTO_ENABLED: 'true', GMX_AUTO_UI_FEE_RECEIVER: AUTO_FEE,
  HL_ENABLED: 'true', HL_NETWORK: 'testnet', HL_COPY_ENABLED: 'true', HL_WEIGHT_PER_MINUTE: '100000', HL_AUTO_HIP3_DEXES: '',
});

(async () => {
  const db = require('../../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../../src/config/migrate').migrate();
  // The browser's requests carry no country, so GMX's own region lists would refuse: clear them here.
  for (const r of ['gmx', 'gmx_auto']) await require('../../src/compliance/regions').set(r, [], { wallet: '0xtest', reason: 'tests run from no country' });

  const wallet = ethers.Wallet.createRandom();
  const U = wallet.address.toLowerCase();
  const KEY = ethers.Wallet.createRandom().address.toLowerCase(); // the key the signing service makes for the grant
  const LEADER = ethers.Wallet.createRandom().address.toLowerCase(); // a Hyperliquid trader
  const GMX_TRADER = ethers.Wallet.createRandom().address.toLowerCase();
  const { C, chainState } = require('../helpers/gmxChain').install({ U, RECEIVER });
  chainState.uints[C.uiFeeFactorKey(AUTO_FEE)] = 5n * 10n ** 26n;

  /* The signing service: it makes the key and keeps the terms (checked here as the trade service checks them). */
  const signerClient = require('../../src/signer/client');
  const terms = [];
  signerClient.gmxMakeKey = async () => ({ address: ethers.getAddress(KEY) });
  signerClient.gmxSendTerms = async t => { terms.push(t); return { ok: true }; };
  signerClient.gmxShredKey = async () => ({ ok: true });
  // GMX's record of the key: listed once the wallet's approval "confirms".
  const S = require('../../src/gmx/subaccount');
  const onGmx = { listed: false, expires_at: 0, max_count: 0, count: 0, top_up: 0n, disabled: false };
  S.status = async () => onGmx;
  /* Hyperliquid: the trader holds nothing yet. */
  const hl = require('../../src/providers/hyperliquid');
  hl._reset();
  hl.setTransport(async (_p, body) => {
    if (body.type === 'clearinghouseState') return { marginSummary: { accountValue: '1000', totalMarginUsed: '0', totalNtlPos: '0' }, withdrawable: '0', assetPositions: [], time: Date.now() };
    throw new Error(`no stand-in for ${body.type}`);
  });

  const server = require('../../src/app').createApp().listen(0);
  const url = `http://127.0.0.1:${server.address().port}`;
  const { chromium } = require('playwright');
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
  await page.exposeFunction('__sign', async hex => wallet.signMessage(ethers.getBytes(hex)));
  await page.exposeFunction('__signTyped', async json => {
    const td = JSON.parse(json);
    const { EIP712Domain, ...types } = td.types; // eslint-disable-line no-unused-vars
    return wallet.signTypedData(td.domain, types, td.message);
  });
  const bundles = [];
  await page.exposeFunction('__bundle', async json => {
    const b = JSON.parse(json);
    bundles.push(b);
    for (const c of b.calls) {
      if (c.to.toLowerCase() === S.SUBACCOUNT_ROUTER) {
        const d = S.ROUTER.parseTransaction({ data: c.data, value: BigInt(c.value) });
        if (d.name === 'multicall') {
          const inner = d.args[0].map(x => S.ROUTER.parseTransaction({ data: x }));
          const exp = inner.find(x => x.name === 'setSubaccountExpiresAt');
          const max = inner.find(x => x.name === 'setMaxAllowedSubaccountActionCount');
          Object.assign(onGmx, { listed: true, expires_at: Number(exp.args[2]), max_count: Number(max.args[2]) });
        }
        if (d.name === 'removeSubaccount') Object.assign(onGmx, { listed: false });
      }
      if (c.to.toLowerCase() === C.ADDRESSES.usdc || c.to.toLowerCase() === C.ADDRESSES.weth) {
        const d = C.ERC20.parseTransaction({ data: c.data });
        if (c.to.toLowerCase() === C.ADDRESSES.usdc) chainState.allowance = d.args[1]; else chainState.wethAllowance = d.args[1];
      }
    }
  });
  await page.addInitScript(addr => {
    let chainId = '0x1';
    window.__confirms = [];
    const provider = {
      request: async ({ method, params }) => {
        if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [addr];
        if (method === 'eth_chainId') return chainId;
        if (method === 'wallet_switchEthereumChain') { chainId = params[0].chainId; return null; }
        if (method === 'personal_sign') return window.__sign(params[0]);
        if (method === 'eth_signTypedData_v4') return window.__signTyped(params[1]);
        if (method === 'wallet_sendCalls') { await window.__bundle(JSON.stringify(params[0])); return { id: 'bundle-' + Date.now() }; }
        if (method === 'wallet_getCallsStatus') return { status: 200, receipts: [{ transactionHash: '0x' + 'b1'.repeat(32) }] };
        throw new Error('stand-in wallet: ' + method);
      },
    };
    window.addEventListener('eip6963:requestProvider', () => window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: { info: { uuid: 'test', name: 'Test Wallet' }, provider } })));
    window.confirm = text => { window.__confirms.push(text); return true; };
  }, wallet.address);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));

  try {
    await page.goto(url + '/gmx');
    await page.locator('#markets tr td button', { hasText: 'ETH' }).waitFor();
    await page.getByRole('button', { name: 'Connect Test Wallet' }).click();
    await page.getByRole('button', { name: 'Sign in with this wallet' }).click();
    await page.getByText('Signed in.').waitFor();
    await page.locator('#auto-card').waitFor();
    // The terms come from their own read, after the card shows: wait for them, not just the card.
    await page.locator('#auto-terms', { hasText: 'What GMX enforces' }).waitFor();
    const said = await page.textContent('#auto-terms');
    assert.match(said, /What GMX enforces: GMX's own contracts let the key place, change and cancel orders only for your account/);
    assert.match(said, /What RektBull enforces, not onchain: .*enforced by RektBull's signing service, not onchain and not by GMX/);
    assert.match(said, /The most you can lose: The most you can lose is the margin in your GMX positions plus the USDC and WETH you approved to GMX's Router/);
    assert.match(said, /Gas: The approval sends the key a little ETH/);
    assert.match(said, /RektBull's fee: Automatic orders carry RektBull's automatic-order fee on GMX, 0.05%/);
    assert.match(await page.textContent('#a-thin-notice'), /less than \$1,000,000 of liquidity/);
    console.log('✔ the card says what GMX enforces, what RektBull does (not onchain), the most you can lose, the fee and the gas');

    // Approve: thin markets ticked, so the risk notice is asked first; then the terms signed and one transaction sent.
    await page.fill('#a-trade', '100');
    await page.fill('#a-day', '300');
    await page.fill('#a-lev', '4');
    await page.fill('#a-days', '7');
    await page.fill('#a-markets', 'ETH');
    await page.check('#a-thin');
    await page.click('#a-go');
    await page.locator('#a-status', { hasText: 'On until' }).waitFor({ timeout: 15000 });
    const confirms = await page.evaluate(() => window.__confirms);
    assert.match(confirms[0], /thin markets:[\s\S]*less than \$1,000,000 of liquidity[\s\S]*The most you can lose/);
    assert.equal(terms.length, 1);
    assert.equal(terms[0].terms.subaccount.toLowerCase(), KEY);
    assert.deepEqual([terms[0].terms.maxTradeUsd, terms[0].terms.maxDayUsd, terms[0].terms.maxLeverage, terms[0].terms.thinMarkets], [100, 300, 4, true]);
    assert.match(terms[0].terms.markets, /^0x[0-9a-f]{40}$/, 'ETH: the one ETH market with USDC collateral');
    const add = bundles.at(-1);
    assert.equal(add.chainId, '0xa4b1');
    assert.equal(add.calls.length, 1);
    assert.equal(add.calls[0].to.toLowerCase(), S.SUBACCOUNT_ROUTER);
    const steps = S.ROUTER.decodeFunctionData('multicall', add.calls[0].data)[0].map(x => S.ROUTER.parseTransaction({ data: x }));
    assert.deepEqual(steps.map(x => x.name), ['sendNativeToken', 'addSubaccount', 'setSubaccountExpiresAt', 'setMaxAllowedSubaccountActionCount', 'setSubaccountAutoTopUpAmount']);
    assert.equal(steps[0].args[0].toLowerCase(), KEY, 'the gas goes to the key only');
    assert.equal(BigInt(add.calls[0].value), steps[0].args[1], 'from the wallet\'s own ETH, in its own transaction');
    assert.equal(steps[0].args[1], ethers.parseEther('0.003'));
    assert.match(await page.textContent('#a-status'), /up to \$100 a trade and \$300 in 24 hours, 4× at most, 1 market, thin markets included/);
    console.log('✔ approved: thin markets after their notice; terms signed for RektBull\'s key; one transaction from the wallet adds and funds it on GMX');

    // Exact approvals to GMX's Router: USDC for collateral, WETH for the key's top-ups.
    await page.locator('#a-funds', { hasText: 'Your wallet holds 1000 USDC' }).waitFor();
    await page.fill('#a-usdc', '250');
    await page.fill('#a-weth', '0.01');
    await page.click('#a-approve');
    await page.locator('#a-msg', { hasText: 'Approved.' }).waitFor();
    const ap = bundles.at(-1).calls.map(c => [c.to.toLowerCase(), ...C.ERC20.parseTransaction({ data: c.data }).args.map(String)]);
    assert.deepEqual(ap, [[C.ADDRESSES.usdc, ethers.getAddress(C.ADDRESSES.router), '250000000'], [C.ADDRESSES.weth, ethers.getAddress(C.ADDRESSES.router), '10000000000000000']]);
    await page.locator('#a-funds', { hasText: '250 approved' }).waitFor();
    // The typed digits are cut to 6 decimals before they become a number, so nothing rounds up (#259 review):
    // 0.0049999999999999999 would be 0.005 as a number.
    await page.fill('#a-usdc', '250.0000009');
    await page.fill('#a-weth', '0.0049999999999999999');
    const sent = bundles.length;
    await page.evaluate(() => { document.getElementById('a-msg').textContent = ''; }); // the first "Approved." is gone
    await page.click('#a-approve');
    await page.locator('#a-msg', { hasText: 'Approved.' }).waitFor();
    assert.equal(bundles.length, sent + 1);
    const cut = bundles.at(-1).calls.map(c => C.ERC20.parseTransaction({ data: c.data }).args.map(String)[1]);
    assert.deepEqual(cut, ['250000000', '4999000000000000']);
    // An exponent would round as it's read, so it's refused before anything is registered or sent.
    await page.fill('#a-weth', '4.9999999999999999e-3');
    await page.click('#a-approve');
    await page.locator('#a-msg', { hasText: 'Type each amount as a plain number' }).waitFor();
    assert.equal(bundles.length, sent + 1, 'nothing sent');
    console.log('✔ exact USDC and WETH approvals to GMX\'s Router, never unlimited');

    // A GMX trader followed automatically, then back to one tap.
    await page.fill('#c-leader', GMX_TRADER);
    await page.check('#c-auto');
    await page.click('#c-go');
    await page.locator('#c-follows', { hasText: 'automatically' }).waitFor();
    await page.getByRole('button', { name: 'make one tap' }).click();
    await page.locator('#c-follows', { hasText: 'one tap each' }).waitFor();
    const { rows: [gf] } = await db.query('SELECT automatic FROM gmx_copy_follows WHERE leader = $1', [GMX_TRADER]);
    assert.equal(gf.automatic, false);
    console.log('✔ a GMX trader copied automatically, then one tap each again');

    // A Hyperliquid trader copied onto GMX.
    await page.locator('#hlcopy-card').waitFor();
    assert.match(await page.textContent('#h-terms'), /not onchain and not by GMX/);
    await page.fill('#h-leader', LEADER);
    await page.fill('#h-trade', '50');
    await page.click('#h-go');
    await page.locator('#h-follows', { hasText: 'Copying' }).waitFor();
    const { rows: [hf] } = await db.query('SELECT venue, trade_usd FROM hl_copy_follows WHERE leader = $1', [LEADER]);
    assert.deepEqual([hf.venue, Number(hf.trade_usd)], ['gmx', 50]);
    console.log('✔ a Hyperliquid trader copied onto GMX');

    // Stop: never refused; then the key removed on GMX, from the wallet.
    await page.click('#a-stop');
    await page.locator('#a-msg', { hasText: 'The key is removed on GMX' }).waitFor({ timeout: 15000 });
    const rm = S.ROUTER.parseTransaction({ data: bundles.at(-1).calls[0].data });
    assert.deepEqual([rm.name, rm.args[0].toLowerCase()], ['removeSubaccount', KEY]);
    const { rows: [g] } = await db.query('SELECT status FROM gmx_auto_grants');
    assert.equal(g.status, 'ended');
    assert.equal(await page.isVisible('#auto-setup'), true, 'it can be approved again');
    console.log('✔ stopped, and the key removed on GMX by the wallet');

    assert.deepEqual(errors, []);
    console.log('all gmx automatic trading checks passed');
  } finally {
    await browser.close();
    server.close();
    await db.getPool().end();
  }
})().catch(err => { console.error('✘', err); process.exit(1); });
