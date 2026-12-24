/**
 * A Solana buy on /trade with the user's tip, in a real Chromium: the tip set in the page's settings, shown in the
 * preview, signed (only signed) by a stand-in Wallet Standard wallet that can sign without sending, sent by RektBull
 * to Jito, then the usual way after the grace period. The wallet's key is a fresh test-only Ed25519 key, so the
 * server's check of the signature is the real one; Jupiter's answer is the recorded mainnet one
 * (test/fixtures/jupiter) with that key as the taker. Jito, the RPC, prices and RektBull's other checks are stand-ins.
 * Needs a database:
 *
 *   TEST_DATABASE_URL=postgres://… node test/browser/solanaTip.js [screenshot.png]
 *
 * Not part of `npm test` (it needs a browser). Exits non-zero on failure.
 */
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const DB = process.env.TEST_DATABASE_URL;
if (!DB) { console.error('set TEST_DATABASE_URL'); process.exit(1); }
const FEE_WALLET = '29d2S7vB453rNYFdR5Ycwt7y9haRT5fwVwL9zTmBhfV2';
Object.assign(process.env, {
  DATABASE_URL: DB, JWT_SECRET: 'test', NEW_WALLET_CHECK_CHAINS: '', TRADING_ENABLED: 'true', SWAP_FEE_WALLET_SOLANA: FEE_WALLET,
  SOLANA_JITO_URL: 'https://jito.test', HELIUS_SENDER_URL: '', PRIVATE_SEND_GRACE_MS: '400',
});
const RECORDED_TAKER = 'GmaDrppBC7P5ARKV8g3djiwP89vz1jLK23V2GBjuAEGB';
const PUMP = '3QkTHofooopp7XkBDqjRDC2k1mbkG1d1QTdU8NDRpump';

(async () => {
  const base58 = require('../../src/lib/base58');
  // A test-only key: the wallet's, so its signature is checked for real.
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(12);
  const USER = base58.encode(raw);

  const db = require('../../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../../src/config/migrate').migrate();

  // The outside world, as stand-ins.
  // The recorded route, retaken by the test key: its address, and its token accounts' (each derived from it), in the
  // recorded taker's place.
  const solana = require('../../src/trade/solana');
  let recorded = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'jupiter', 'buy-pump.json'), 'utf8');
  const atas = [];
  (function walk(v) {
    if (Array.isArray(v)) return v.forEach(walk);
    if (!v || typeof v !== 'object') return;
    if (v.programId === solana.P.ata && v.accounts) atas.push({ at: v.accounts[1].pubkey, mint: v.accounts[3].pubkey, program: v.accounts[5].pubkey });
    Object.values(v).forEach(walk);
  })(JSON.parse(recorded));
  assert.ok(atas.length, 'the recorded route makes its token accounts');
  for (const a of atas) {
    assert.equal(a.at, await solana.ata(RECORDED_TAKER, a.program, a.mint), 'a token account of the recorded taker');
    recorded = recorded.split(a.at).join(await solana.ata(USER, a.program, a.mint));
  }
  const fixture = JSON.parse(recorded.split(RECORDED_TAKER).join(USER));
  require('../../src/providers/jupiter').setTransport(async p => (p === '/build' ? fixture : { outAmount: '9600000' }));
  const k = require('@solana/kit');
  const tables = Object.fromEntries(Object.entries(fixture.addressesByLookupTableAddress).map(([t, list]) => [t, { owner: 'AddressLookupTab1e1111111111111111111111111', data: [Buffer.concat([Buffer.alloc(56), ...list.map(a => Buffer.from(k.getAddressEncoder().encode(k.address(a))))]).toString('base64'), 'base64'] }]));
  const tokenData = n => { const d = Buffer.alloc(165); d.writeBigUInt64LE(BigInt(n), 64); return [d.toString('base64'), 'base64']; };
  const usual = [];
  require('../../src/providers/rpc').solanaRpc = async (method, params) => {
    if (method === 'getBalance') return { value: 5_000_000 };
    if (method === 'getMultipleAccounts') return { value: params[0].map(a => (tables[a] ? tables[a] : a === PUMP ? { owner: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb' } : a === USER ? { lamports: 1_000_000_000 } : null)) };
    if (method === 'simulateTransaction') return { value: { err: null, unitsConsumed: 90000, accounts: [{ data: tokenData(349604509500) }] } };
    if (method === 'getRecentPrioritizationFees') return [];
    if (method === 'getSignaturesForAddress') return [{ signature: 'x' }];
    if (method === 'sendTransaction') { usual.push(params[0]); return 'sig'; }
    if (method === 'getSignatureStatuses') return { value: [null] };
    throw new Error(`unexpected ${method}`);
  };
  const jito = [];
  const privateSend = require('../../src/trade/privateSend');
  privateSend._setTransport(async (url, body) => { jito.push({ url, body }); return { jsonrpc: '2.0', id: 1, result: 'accepted' }; });
  require('../../src/providers/prices').basePrice = async () => 100;
  require('../../src/services/dueDiligence').quickCheck = async () => ({ verdict: 'low', flags: [] });
  require('../../src/services/launches').forTrade = async () => ({ young: true, risk: 'ok', detail: 'no bundle found (stand-in)', flags: [] });

  const { rows: [acct] } = await db.query('INSERT INTO accounts (solana_wallet) VALUES ($1) RETURNING id, wallet, solana_wallet', [USER]);
  const token = require('../../src/auth/siwe').issueToken(acct);
  // The Trade desk's chart isn't what this test is about: no candles read (docs/CHARTS.md).
  require('../../src/services/tokenPage').candles = async ({ chain, token, size }) => ({ chain, token, size, candles: [], not_checked: 'not read in this test', source: 'GeckoTerminal' });
  const app = require('../../src/app').createApp().listen(0);
  const base = `http://127.0.0.1:${app.address().port}`;
  const { chromium } = require('playwright');
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  // The wallet signs here, in Node, with the test key: [1 signature][64-byte signature][message].
  const asked = [];
  await page.exposeFunction('rbTestSign', bytes => {
    const wire = Buffer.from(bytes);
    asked.push(wire.toString('base64'));
    assert.equal(wire[0], 1, 'one signer: the wallet');
    crypto.sign(null, wire.subarray(65), privateKey).copy(wire, 1);
    return Array.from(wire);
  });
  await page.addInitScript(([t, w, key]) => {
    sessionStorage.setItem('rb_token', t); sessionStorage.setItem('rb_wallet', w); sessionStorage.setItem('rb_kind', 'solana');
    const account = { address: w, publicKey: Uint8Array.from(key), chains: ['solana:mainnet'], features: [] };
    window.sentByWallet = 0;
    const wallet = {
      version: '1.0.0', name: 'Test Solana', icon: 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"/>', chains: ['solana:mainnet'], accounts: [],
      features: {
        'standard:connect': { version: '1.0.0', connect: async () => ({ accounts: [account] }) },
        'solana:signMessage': { version: '1.0.0', signMessage: async () => { throw new Error('not in this test'); } },
        'solana:signTransaction': { version: '1.0.0', signTransaction: async input => [{ signedTransaction: Uint8Array.from(await window.rbTestSign(Array.from(input.transaction))) }] },
        // Only a trade without a tip is the wallet's own to send.
        'solana:signAndSendTransaction': { version: '1.0.0', signAndSendTransaction: async input => {
          window.sentByWallet++;
          const signed = Uint8Array.from(await window.rbTestSign(Array.from(input.transaction)));
          window.walletSent = Array.from(signed);
          return [{ signature: signed.subarray(1, 65) }];
        } },
      },
    };
    const register = api => api.register(wallet);
    window.addEventListener('wallet-standard:app-ready', e => register(e.detail));
    window.dispatchEvent(new CustomEvent('wallet-standard:register-wallet', { detail: register }));
  }, [token, USER, Array.from(raw)]);

  try {
    await page.goto(`${base}/trade?chain=solana&token=${PUMP}&amount=1`);
    await page.click('#wallets button:has-text("Test Solana")');
    await page.locator('#settings-card').waitFor();
    await page.waitForFunction(() => document.getElementById('s-max').value !== ''); // the saved settings are in the form
    // The setting: 0.0001 SOL to Jito.
    await page.fill('#s-tip', '0.0001');
    await page.selectOption('#s-tip-route', 'jito');
    await page.click('#s-save');
    await page.waitForFunction(() => /Saved/.test(document.getElementById('settings-msg').textContent));
    const { rows: [s] } = await db.query('SELECT send_tip_lamports, send_tip_route FROM trade_settings');
    assert.deepEqual([Number(s.send_tip_lamports), s.send_tip_route], [100_000, 'jito']);

    // The preview shows the tip, where it goes and that it's never RektBull's.
    await page.waitForFunction(() => /Your tip: 0\.0001 SOL/.test(document.getElementById('plan').textContent));
    const plan = await page.textContent('#plan');
    assert.match(plan, /Your tip: 0\.0001 SOL \(about \$0\.01\): Jito 0\.0001 SOL\. Jito gets your tip, .* never to RektBull/);
    assert.match(plan, /RektBull fee: 0\.0001 SOL \(1%\)/);
    if (process.argv[2]) await page.screenshot({ path: process.argv[2], fullPage: false });

    await page.click('#go');
    await page.waitForFunction(() => /Sent:/.test(document.getElementById('trade-msg').textContent));
    assert.equal(asked.length, 1, 'the wallet was asked to sign once');
    assert.equal(await page.evaluate(() => window.sentByWallet), 0, 'the wallet sent nothing itself');
    const msg = k.getCompiledTransactionMessageDecoder().decode(k.getTransactionDecoder().decode(Buffer.from(asked[0], 'base64')).messageBytes);
    assert.equal(msg.staticAccounts[0], USER, 'the user pays');
    const tipTo = new Set(privateSend.JITO_TIP_ACCOUNTS);
    assert.ok(msg.staticAccounts.some(a => tipTo.has(a)), 'a Jito tip account is in the transaction itself');
    assert.equal(jito.length, 1, 'sent to Jito');
    assert.match(jito[0].url, /^https:\/\/jito\.test\//);

    // After the grace period the page asks for the same transaction to go the usual way too.
    for (let i = 0; i < 50 && !usual.length; i++) await new Promise(r => setTimeout(r, 100));
    assert.equal(usual.length, 1, 'sent the usual way after the grace period');
    assert.equal(usual[0], jito[0].body.params[0], 'the same signed transaction');
    // The server records it as sent the usual way too only once that send has answered, just after the stand-in RPC saw
    // it (src/trade/proposals.js, usualLate), so it's waited for, not read once: on a busy machine the read can come first.
    const sentVia = async () => (await db.query('SELECT status, tx_hash, wallet, sent_via FROM trade_proposals')).rows[0];
    let row = await sentVia();
    for (let i = 0; i < 50 && row.sent_via !== 'jito+public'; i++) { await new Promise(r => setTimeout(r, 100)); row = await sentVia(); }
    assert.deepEqual([row.status, row.wallet, row.sent_via], ['submitted', USER, 'jito+public']);
    assert.equal(row.tx_hash, base58.encode(Buffer.from(usual[0], 'base64').subarray(1, 65)));

    // The tip changed elsewhere (another device; or an API that slips one in): shown again first, then, since it isn't the
    // tip saved in this browser, the page asks before the wallet: declined, nothing is signed or sent (#207 review).
    await db.query('UPDATE trade_settings SET send_tip_lamports = 200000');
    await page.click('#go');
    await page.waitForFunction(() => /tip changed since|Click again/.test(document.getElementById('trade-msg').textContent));
    await page.waitForFunction(() => /Your tip: 0\.0002 SOL/.test(document.getElementById('plan').textContent));
    const asks = [];
    let agree = false;
    page.on('dialog', d => { asks.push(d.message()); return agree ? d.accept() : d.dismiss(); });
    const sentBefore = await page.evaluate(() => window.sentByWallet);
    const clickUntil = async re => {
      // A preview past its 28 seconds is checked again first (one more click).
      for (let i = 0; i < 3; i++) {
        await page.click('#go');
        await page.waitForFunction(r => new RegExp(r).test(document.getElementById('trade-msg').textContent) || /Click again/.test(document.getElementById('trade-msg').textContent), re.source);
        if (re.test(await page.textContent('#trade-msg'))) return;
      }
      throw new Error(`never: ${re}`);
    };
    await clickUntil(/saved in this browser is 0\.0001 SOL to Jito/);
    assert.match(asks.at(-1), /saved in this browser is 0\.0001 SOL to Jito[\s\S]*Send this trade without a tip instead/);
    assert.equal(asked.length, 1, 'the wallet wasn\'t asked to sign the changed tip');
    assert.equal(await page.evaluate(() => window.sentByWallet), sentBefore, 'nor to send anything');
    const { rows: [last] } = await db.query('SELECT status FROM trade_proposals ORDER BY created_at DESC LIMIT 1');
    assert.equal(last.status, 'cancelled', 'not signed: nothing left waiting');
    // Agreed: the same trade without a tip, which the wallet sends itself; a trade (a sale too) is never stuck on a tip.
    agree = true;
    const jitoBefore = jito.length;
    await clickUntil(/Sent:/);
    assert.equal(asked.length, 2, 'signed once more: the wallet\'s own send');
    assert.equal(await page.evaluate(() => window.sentByWallet), sentBefore + 1, 'the wallet sent it');
    assert.equal(jito.length, jitoBefore, 'nothing to Jito');
    const walletSent = Buffer.from(await page.evaluate(() => window.walletSent));
    const plain = k.getCompiledTransactionMessageDecoder().decode(k.getTransactionDecoder().decode(walletSent).messageBytes);
    assert.ok(!plain.staticAccounts.some(a => tipTo.has(a) || privateSend.SENDER_TIP_ACCOUNTS.includes(a)), 'no tip in it');
    const { rows: [untipped] } = await db.query('SELECT status, calls, sent_via FROM trade_proposals ORDER BY created_at DESC LIMIT 1');
    assert.equal(untipped.status, 'submitted');
    assert.equal(untipped.calls.private ?? null, null, 'prepared without a tip');
    assert.deepEqual(errors, []);
    console.log('ok: a Solana buy with the user\'s tip, set in the page, signed in the wallet, sent to Jito, then the usual way; a tip not saved here is asked about first: declined, refused before the wallet; agreed, sent without a tip');
  } finally {
    await browser.close();
    app.close();
    await db.getPool().end();
  }
})().catch(err => { console.error(err); process.exit(1); });
