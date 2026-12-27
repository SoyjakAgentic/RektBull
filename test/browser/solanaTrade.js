/**
 * A Solana buy on /trade in a real Chromium, signed in with a Solana wallet.
 * The wallet is a stand-in registered through the Wallet Standard; it records
 * the transaction it's asked to sign and answers with a signature. Jupiter,
 * the RPC, prices and RektBull's other checks are stand-ins, with Jupiter's
 * answer recorded from mainnet (test/fixtures/jupiter). Needs a database:
 *
 *   TEST_DATABASE_URL=postgres://… node test/browser/solanaTrade.js [screenshot.png]
 *
 * Not part of `npm test` (it needs a browser). Exits non-zero on failure.
 */
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const DB = process.env.TEST_DATABASE_URL;
if (!DB) { console.error('set TEST_DATABASE_URL'); process.exit(1); }
const FEE_WALLET = '29d2S7vB453rNYFdR5Ycwt7y9haRT5fwVwL9zTmBhfV2';
Object.assign(process.env, { DATABASE_URL: DB, JWT_SECRET: 'test', NEW_WALLET_CHECK_CHAINS: '', TRADING_ENABLED: 'true', SWAP_FEE_WALLET_SOLANA: FEE_WALLET });
const USER = 'GmaDrppBC7P5ARKV8g3djiwP89vz1jLK23V2GBjuAEGB';
const PUMP = '3QkTHofooopp7XkBDqjRDC2k1mbkG1d1QTdU8NDRpump';
const SIGNATURE = '5'.repeat(88);

(async () => {
  const db = require('../../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../../src/config/migrate').migrate();

  // The outside world, as stand-ins.
  const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'jupiter', 'buy-pump.json'), 'utf8'));
  require('../../src/providers/jupiter').setTransport(async p => (p === '/build' ? fixture : { outAmount: '9600000' }));
  const k = require('@solana/kit');
  const tables = Object.fromEntries(Object.entries(fixture.addressesByLookupTableAddress).map(([t, list]) => [t, { owner: 'AddressLookupTab1e1111111111111111111111111', data: [Buffer.concat([Buffer.alloc(56), ...list.map(a => Buffer.from(k.getAddressEncoder().encode(k.address(a))))]).toString('base64'), 'base64'] }]));
  const tokenData = n => { const d = Buffer.alloc(165); d.writeBigUInt64LE(BigInt(n), 64); return [d.toString('base64'), 'base64']; };
  require('../../src/providers/rpc').solanaRpc = async (method, params) => {
    if (method === 'getBalance') return { value: 5_000_000 };
    if (method === 'getMultipleAccounts') return { value: params[0].map(a => (tables[a] ? tables[a] : a === PUMP ? { owner: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb' } : a === USER ? { lamports: 1_000_000_000 } : null)) };
    if (method === 'simulateTransaction') return { value: { err: null, unitsConsumed: 90000, accounts: [{ data: tokenData(349604509500) }] } };
    if (method === 'getRecentPrioritizationFees') return [];
    if (method === 'getSignaturesForAddress') return [{ signature: 'x' }];
    throw new Error(`unexpected ${method}`);
  };
  require('../../src/providers/prices').basePrice = async () => 100;
  require('../../src/services/dueDiligence').quickCheck = async () => ({ verdict: 'low', flags: [] });
  require('../../src/services/launches').forTrade = async () => ({ young: true, risk: 'ok', detail: 'no bundle found (stand-in)', flags: [] });
  // The coin's chart (docs/CHARTS.md): its main pool from DexScreener, 24 hourly candles from GeckoTerminal; the mint as given.
  const POOL = 'PooLAbCdEfGhJkLmNpQrStUvWxYz123456789abcdef';
  const chartReads = [];
  require('../../src/providers/dexscreener').market = async (c, t) => { assert.equal(t, PUMP); return { source: 'DexScreener', main_pair: { dex: 'pumpswap', address: POOL, quote: 'SOL' } }; };
  require('../../src/providers/geckoterminal').candles = async (c, pool, t, size) => {
    chartReads.push({ c, pool, t, size });
    const now = Math.floor(Date.now() / 1000);
    return Array.from({ length: 24 }, (_, i) => [now - (24 - i) * 3600, 0.001, 0.0011, 0.0009, 0.00105, 100 + i]);
  };

  const { rows: [acct] } = await db.query('INSERT INTO accounts (solana_wallet) VALUES ($1) RETURNING id, wallet, solana_wallet', [USER]);
  const token = require('../../src/auth/siwe').issueToken(acct);
  const app = require('../../src/app').createApp().listen(0);
  const base = `http://127.0.0.1:${app.address().port}`;
  const { chromium } = require('playwright');
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(([t, w, sig]) => {
    sessionStorage.setItem('rb_token', t); sessionStorage.setItem('rb_wallet', w); sessionStorage.setItem('rb_kind', 'solana');
    const account = { address: w, publicKey: new Uint8Array(32), chains: ['solana:mainnet'], features: [] };
    const A = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
    const fromB58 = s => { let n = 0n; for (const c of s) n = n * 58n + BigInt(A.indexOf(c)); const out = []; while (n > 0n) { out.unshift(Number(n & 255n)); n >>= 8n; } return new Uint8Array(out); };
    window.signed = [];
    const wallet = {
      version: '1.0.0', name: 'Test Solana', icon: 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"/>', chains: ['solana:mainnet'], accounts: [],
      features: {
        'standard:connect': { version: '1.0.0', connect: async () => ({ accounts: [account] }) },
        'solana:signMessage': { version: '1.0.0', signMessage: async () => { throw new Error('not in this test'); } },
        'solana:signAndSendTransaction': { version: '1.0.0', signAndSendTransaction: async input => { window.signed.push({ chain: input.chain, account: input.account.address, bytes: Array.from(input.transaction) }); return [{ signature: fromB58(sig) }]; } },
      },
    };
    const register = api => api.register(wallet);
    window.addEventListener('wallet-standard:app-ready', e => register(e.detail));
    window.dispatchEvent(new CustomEvent('wallet-standard:register-wallet', { detail: register }));
  }, [token, USER, SIGNATURE]);

  try {
    await page.goto(`${base}/trade?chain=solana&token=${PUMP}&amount=1`);
    await page.click('#wallets button:has-text("Test Solana")');
    await page.locator('#trade-card').waitFor();
    assert.equal(await page.inputValue('#chain'), 'solana');
    assert.equal(await page.inputValue('#base'), 'SOL');
    assert.ok(await page.locator('#limits-card').isHidden(), 'no EVM wallet: no automatic trading card');
    // The preview: every check, and the fee as a SOL transfer.
    await page.locator('#plan li').first().waitFor();
    const plan = await page.textContent('#plan');
    assert.match(plan, /Buy \$1\.00 of 3QkTHofooopp/);
    assert.match(plan, /Pump\.fun, through Jupiter's Router/);
    assert.match(plan, /selling straight back loses 4\.0%/);
    assert.match(plan, /RektBull fee: 0\.0001 SOL \(1%\), a SOL transfer to RektBull in the same transaction as the buy/);
    await page.locator('#t-chart h3', { hasText: 'Its price on Solana' }).waitFor();
    await page.locator('#t-chart .plot svg rect').first().waitFor();
    assert.deepEqual(chartReads.at(-1), { c: 'solana', pool: POOL, t: PUMP, size: '1h' }, 'the coin\'s main pool, the mint as given');
    assert.equal(await page.getAttribute('#token-link', 'href'), `/token?chain=solana&token=${PUMP}`, 'its token page, the mint as given');
    if (process.argv[2]) await page.screenshot({ path: process.argv[2], fullPage: false });

    // One click: the wallet gets one transaction, for this account's wallet, on Solana mainnet.
    await page.click('#go');
    await page.waitForFunction(() => /Sent:/.test(document.getElementById('trade-msg').textContent));
    const signed = await page.evaluate(() => window.signed);
    assert.equal(signed.length, 1);
    assert.equal(signed[0].chain, 'solana:mainnet');
    assert.equal(signed[0].account, USER);
    const msg = k.getCompiledTransactionMessageDecoder().decode(k.getTransactionDecoder().decode(Uint8Array.from(signed[0].bytes)).messageBytes);
    assert.equal(msg.staticAccounts[0], USER, 'the user pays');
    const { rows: [row] } = await db.query('SELECT status, tx_hash, wallet FROM trade_proposals');
    assert.deepEqual([row.status, row.tx_hash, row.wallet], ['submitted', SIGNATURE, USER]);
    console.log('ok: a Solana buy previewed, signed in the wallet as one transaction, and recorded');

    // Snipe now isn't kept fresh in the background: each of its previews starts the checks it skipped, and their
    // alert, which a timer mustn't do for a coin the user may not buy (#249 review). Here its preview is 21 s old and
    // the page is in use: no preview follows it.
    await page.goto(`${base}/trade?chain=solana&token=${PUMP}&amount=1&side=buy&snipe=1`);
    await page.click('#wallets button:has-text("Test Solana")');
    const previews = [];
    await page.route('**/v1/trading/preview', async route => {
      previews.push(route.request().postDataJSON());
      const res = await route.fetch().catch(() => null);
      if (!res) return; // the page closed under it
      const body = await res.json();
      if (body.quoted_at) body.quoted_at = new Date(Date.now() - 21000).toISOString();
      await route.fulfill({ response: res, json: body }).catch(() => {});
    });
    const confirmed = page.waitForResponse(r => new URL(r.url()).pathname === '/v1/trading/preview' && r.request().postDataJSON()?.acknowledge_risks === true);
    await page.locator('#ack').check();
    assert.equal((await confirmed).status(), 200, 'the confirmed snipe is previewed');
    await page.locator('#plan', { hasText: 'Snipe now' }).waitFor();
    const asked = previews.length;
    assert.ok(previews.at(-1).snipe && previews.at(-1).acknowledge_risks, 'the confirmed snipe was previewed');
    for (let n = 0; n < 4; n++) { await page.mouse.move(10 + n, 10); await page.waitForTimeout(800); }
    assert.equal(previews.length, asked, 'no quiet refresh of a Snipe now preview');
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    assert.deepEqual(errors, []);
    console.log('ok: Snipe now: its preview isn\'t checked again quietly in the background');
  } finally {
    await browser.close();
    app.close();
    await db.getPool().end();
  }
})().catch(err => { console.error(err); process.exit(1); });
