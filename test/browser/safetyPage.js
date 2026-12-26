/**
 * Drives /safety in a real browser (Playwright's Chromium) with a stand-in
 * wallet injected as an EIP-6963 provider, against a test server with the
 * token checks and the AI faked. Needs a database:
 *
 *   TEST_DATABASE_URL=postgres://… node test/browser/safetyPage.js
 *
 * Not part of `npm test` (it needs a browser). Exits non-zero on failure.
 */
const assert = require('node:assert/strict');

/**
 * Run in the page: what sticks out past the right of the screen, leaving out what scrolls inside its own box
 * (the top menu scrolls in one line on phones); that box is still checked itself.
 */
const sticksOut = () => [...document.querySelectorAll('body *')].filter(e => {
  if (e.getBoundingClientRect().right <= window.innerWidth + 0.5) return false;
  for (let p = e.parentElement; p && p !== document.body; p = p.parentElement) if (/auto|scroll|hidden|clip/.test(getComputedStyle(p).overflowX)) return false;
  return true;
}).map(e => `${e.tagName.toLowerCase()}${e.id ? '#' + e.id : ''}${e.className ? '.' + String(e.className).replace(/ /g, '.') : ''}`);
const { ethers } = require('ethers');

const DB = process.env.TEST_DATABASE_URL;
if (!DB) { console.error('set TEST_DATABASE_URL'); process.exit(1); }
const TOKEN = '0x' + '7a'.repeat(20);
const USDC_BASE = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const TREASURY = '0x' + 'ee'.repeat(20);
const MNEMONIC = ethers.Mnemonic.fromPhrase('test test test test test test test test test test test junk');

Object.assign(process.env, {
  DATABASE_URL: DB, JWT_SECRET: 'test', PAYMENT_CHAINS: 'base', NEW_WALLET_CHECK_CHAINS: '',
  TELEGRAM_BOT_TOKEN: '1:x', TELEGRAM_BOT_USERNAME: 'RektBullTestBot', TELEGRAM_WEBHOOK_SECRET: 'hook', RESEND_API_KEY: 're_x',
  VAPID_PUBLIC_KEY: 'BNbxGYNMhEIi9zrneh7mqV4oUanjLUK3m-mYZBc62frMKrEoMk88r3Lk596T0ck9xlT-4AxH6aGoN4zbHk1cAPw', VAPID_PRIVATE_KEY: 'test-only',
  CRYPTO_DEPOSIT_XPUB: ethers.HDNodeWallet.fromMnemonic(MNEMONIC, "m/44'/60'/0'/0").neuter().extendedKey,
  TOPUP_TREASURY_EVM: TREASURY,
});

(async () => {
  const db = require('../../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../../src/config/migrate').migrate();

  const scan = {
    chain: 'base', token: TOKEN, checked_at: new Date().toISOString(), verdict: 'high',
    flags: [
      { id: 'upgradeable', severity: 'high', title: 'Its code can be replaced (a proxy)', evidence: 'Implementation now: 0xabc', source: 'RPC' },
      { id: 'power_mint', severity: 'medium', title: 'The owner can create new tokens', evidence: 'Functions in the verified source: mint.', source: 'verified ABI' },
    ],
    disagreements: ['The sell tax differs: 1% by 0x, 5% by GoPlus.'],
    not_checked: [{ check: 'goplus', reason: 'GoPlus: timeout' }],
    note: 'Each flag names its source.',
  };
  const dd = require('../../src/services/dueDiligence');
  let failNext = false;
  dd.quickCheck = async () => { if (failNext) { failNext = false; throw new Error('provider down'); } return scan; };
  dd.fullReport = async () => ({
    ...scan,
    report_markdown: '## Verdict\n**High risk**: its code can be replaced.\n\n- The owner can mint\n- <img src=x onerror="window.__xss=1">\n\nThis is an automated check of known patterns, not financial advice or proof of safety.',
    market: { source: 'DexScreener', pairs: 3, liquidity_usd_total: 120000, volume_24h_usd: 45000, first_pair_created_at: new Date(Date.now() - 12 * 86400000).toISOString(), token_name: 'Test Token', token_symbol: 'TEST' },
    written_by: 'test-model',
  });
  require('../../src/ai/claude').available = () => true;
  // Alert transports: stand-ins that record what would be sent.
  const transports = require('../../src/alerts/transports');
  const outbox = { telegram: [], email: [] };
  transports.telegram.send = async (chatId, m) => { outbox.telegram.push({ chatId, ...m }); };
  transports.email.send = async m => { outbox.email.push(m); };

  const credits = require('../../src/payments/credits');

  const { createApp } = require('../../src/app');
  const server = createApp().listen(0);
  const url = `http://127.0.0.1:${server.address().port}`;

  const wallet = ethers.Wallet.createRandom();
  const { chromium } = require('playwright');
  const browser = await chromium.launch();
  const page = await browser.newPage();
  page.on('dialog', d => d.accept());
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
        if (method === 'eth_sendTransaction') return window.__sent({ ...params[0], chainId });
        if (method === 'wallet_sendCalls') { for (const c of params[0].calls) window.__sent({ ...c, chainId, batch: true }); return { id: 'batch-1' }; }
        throw new Error('stand-in wallet: ' + method);
      },
    };
    window.addEventListener('eip6963:requestProvider', () => window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: { info: { uuid: 'test', name: 'Test Wallet' }, provider } })));
  }, wallet.address);

  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  const msg = () => page.textContent('#check-msg');

  try {
    // By default the report is free, paused and hidden (the owner, 22 November 2026): its button isn't shown.
    await page.goto(url + '/safety');
    await page.locator('#quick').waitFor();
    assert.equal(await page.isVisible('#report'), false, 'a hidden check\'s button isn\'t shown');
    // Paused but shown: the button says so and is off.
    await require('../../src/admin/services').set('token_report', 'paused', { wallet: '0xadmin', reason: 'shown, paused' });
    await require('../../src/admin/settings').fresh();
    await page.goto(url + '/safety');
    await page.getByText('· paused for now').waitFor();
    assert.equal(await page.isDisabled('#report'), true, 'a paused check\'s button is off');
    console.log('✔ the token report: hidden by default; paused and shown, its button off');
    // The rest of this test is the paid path an admin can put back: priced at $3 and switched on.
    const settingsMod = require('../../src/admin/settings');
    await settingsMod.set('price:token_report', { price_cents: 300 }, { wallet: '0xadmin', action: 'price', reason: 'test the paid path' });
    await require('../../src/admin/services').set('token_report', 'on', { wallet: '0xadmin', reason: 'test the paid path' });
    await settingsMod.fresh();
    await page.goto(url + '/safety');
    await page.getByText('· 1 point or $0.25').waitFor();
    await page.getByText('· $3.00 (in Safety Pro\'s AI allowance)').waitFor();
    assert.equal(await page.isDisabled('#report'), false);
    assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('.card')).borderTopWidth), '1px', 'the stylesheet loaded and parsed');

    // Not signed in: no free checks, and the page says how to get them.
    await page.selectOption('#chain', 'base');
    await page.fill('#token', TOKEN);
    await page.getByRole('button', { name: /Quick check/ }).click();
    await page.locator('#check-msg', { hasText: 'Sign in with your wallet below (free): you get 30 free points a month, and this costs 1.' }).waitFor();
    console.log('✔ signed out: prices shown; a check asks to sign in for the free ones');

    await page.getByRole('button', { name: 'Connect Test Wallet' }).click();
    await page.getByRole('button', { name: 'Sign in with this wallet' }).click();
    await page.getByText('Signed in.').waitFor();
    await page.locator('#points-left', { hasText: '30 of 30' }).waitFor();
    assert.equal(await page.textContent('#balance'), '$0.00');
    console.log('✔ sign in: credits $0.00, 30 of 30 free points');

    await page.getByRole('button', { name: /Quick check/ }).click();
    await page.getByText('What we found', { exact: true }).waitFor();
    const result = await page.textContent('#result');
    assert.match(result, /High risk/);
    assert.match(result, /Its code can be replaced \(a proxy\).*Source: RPC/s);
    assert.match(result, /The owner can create new tokens.*Source: verified ABI/s);
    assert.match(result, /Where sources disagree.*The sell tax differs/s);
    assert.match(result, /What we couldn't check.*goplus: GoPlus: timeout/s);
    assert.match(result, /Paid with 1 free point, charged because it completed/);
    await page.locator('#points-left', { hasText: '29 of 30' }).waitFor();
    console.log('✔ quick check: verdict, every flag with its source, disagreements, what couldn\'t be checked; one free use spent');

    failNext = true;
    await page.getByRole('button', { name: /Quick check/ }).click();
    await page.locator('#check-msg', { hasText: 'you weren\'t charged' }).waitFor();
    await page.locator('#points-left', { hasText: '29 of 30' }).waitFor();
    console.log('✔ a failed check: "you weren\'t charged", and the point is given back');

    // Out of free points: the nudge to Safety Pro.
    const acct = (await db.query('SELECT id FROM accounts WHERE wallet = $1', [wallet.address.toLowerCase()])).rows[0];
    await db.query(`UPDATE period_usage SET used = allowance WHERE subject = $1 AND key = 'points'`, [`account:${acct.id}`]);
    await page.getByRole('button', { name: /Quick check/ }).click();
    await page.locator('#check-msg', { hasText: "You've used this month's free points. Safety Pro covers it, and every other Safety desk check, for $9.00 for 30 days. Or pay $0.25 from credits (you have $0.00)." }).waitFor();
    await db.query(`UPDATE period_usage SET used = 1 WHERE subject = $1 AND key = 'points'`, [`account:${acct.id}`]);
    console.log('✔ out of free points: the message offers Safety Pro, or paying from credits');

    await page.getByRole('button', { name: /Full report/ }).click();
    await page.locator('#check-msg', { hasText: 'Token due diligence report costs $3.00 from credits (you have $0.00). Safety Pro\'s AI allowance covers it, and resets every 30 days.' }).waitFor();
    console.log('✔ report without credits: says what it costs and what you have');

    // Top up: a deposit address, sent from the wallet as a USDC transfer on Base.
    await page.fill('#t-amount', '10');
    await page.getByRole('button', { name: 'Get a deposit address' }).click();
    await page.getByText('Waiting for your payment').waitFor();
    const depositTo = (await page.textContent('#deposit-address')).trim();
    assert.equal(depositTo, ethers.HDNodeWallet.fromMnemonic(MNEMONIC, "m/44'/60'/0'/0/1").address.toLowerCase());
    // Its QR code, for an exchange's app to scan: drawn (it loaded), and of this address.
    assert.equal(await page.getAttribute('#deposit-qr', 'src'), `/v1/qr.svg?address=${depositTo}`);
    assert.ok(await page.evaluate(() => document.getElementById('deposit-qr').complete && document.getElementById('deposit-qr').naturalWidth > 0), 'the QR code loaded');
    await page.getByRole('button', { name: 'Send from my wallet' }).click();
    await page.locator('#topup-msg', { hasText: 'Sent' }).waitFor();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].chainId, '0x2105', 'the wallet was switched to Base');
    assert.equal(sent[0].to.toLowerCase(), USDC_BASE);
    const [to, amount] = new ethers.Interface(['function transfer(address,uint256)']).decodeFunctionData('transfer', sent[0].data);
    assert.equal(to.toLowerCase(), depositTo);
    assert.equal(amount, 10_000_000n, '10 USDC');
    console.log('✔ top up: a deposit address with its QR code, and the wallet is asked to send exactly 10 USDC to it on Base');

    // Or pay from this wallet: a tagged amount straight to the treasury, reported, and followed.
    assert.equal(await page.locator('#t-how').isVisible(), true, 'the card says which way is which');
    await page.fill('#t-amount', '12');
    await page.getByRole('button', { name: 'Pay from this wallet' }).click();
    await page.locator('#topup-msg', { hasText: 'Sent' }).waitFor();
    assert.equal(sent.length, 2);
    assert.equal(sent[1].to.toLowerCase(), USDC_BASE);
    const [to2, amount2] = new ethers.Interface(['function transfer(address,uint256)']).decodeFunctionData('transfer', sent[1].data);
    assert.equal(to2.toLowerCase(), TREASURY, 'straight to the treasury');
    assert.ok(amount2 > 12_000_000n && amount2 < 12_010_000n, `12 USDC and a tag under a cent: ${amount2}`);
    assert.equal((await page.textContent('#direct-amount')).trim(), `${ethers.formatUnits(amount2, 6)} USDC`, 'the page shows the exact amount');
    await page.locator('#direct-status', { hasText: 'Sent. Waiting for the chain to confirm it' }).waitFor();
    const { rows: [tu] } = await db.query('SELECT status, tx_hash, amount_raw FROM direct_topups ORDER BY created_at DESC LIMIT 1');
    assert.deepEqual([tu.status, tu.tx_hash, BigInt(tu.amount_raw)], ['sent', '0x' + '2'.padStart(64, '0'), amount2], 'the transaction was reported');
    console.log('✔ top up: pay from this wallet sends a tagged 12 USDC straight to the treasury, and reports the transaction');

    // Credits arrive (the watcher's job, tested elsewhere), then the report.
    const { rows } = await db.query('SELECT id FROM accounts WHERE wallet = $1', [wallet.address.toLowerCase()]);
    await credits.add(rows[0].id, 1000, 'adjustment', 'test:topup');
    await page.getByRole('button', { name: /Full report/ }).click();
    await page.getByText('Written by test-model from these results only', { exact: false }).waitFor();
    const report = await page.textContent('#result');
    assert.match(report, /Test Token \(TEST\) on Base/);
    assert.match(report, /Liquidity\$120,000/);
    assert.match(report, /Trading for12 days/);
    assert.match(report, /Paid with \$3\.00 from credits/);
    assert.equal(await page.locator('#result .report strong', { hasText: 'High risk' }).count(), 1, 'bold is rendered');
    assert.equal(await page.locator('#result .report img').count(), 0, 'the report text is never HTML');
    assert.equal(await page.evaluate(() => window.__xss), undefined);
    assert.match(report, /<img src=x onerror/);
    await page.locator('#balance', { hasText: '$7.00' }).waitFor();
    console.log('✔ report: market facts with source, the written report as text only (no HTML), $3.00 from credits');

    await page.getByRole('button', { name: 'Safety Pro, 30 days: $9.00' }).click();
    await page.locator('#pass-msg', { hasText: 'Not enough credits: it costs $9.00, you have $7.00' }).waitFor();
    await credits.add(rows[0].id, 200, 'adjustment', 'test:topup2');
    await page.getByRole('button', { name: 'Safety Pro, 30 days: $9.00' }).click();
    await page.locator('#pass-msg', { hasText: 'is active' }).waitFor();
    await page.locator('#pass', { hasText: /^Until / }).waitFor();
    await page.locator('#ai-left', { hasText: '100% left' }).waitFor();
    assert.match(await page.textContent('#ai-note'), /For full token reports and AI trade proposals\. Resets \d+ \w+\./);
    assert.equal(await page.evaluate(() => document.getElementById('ai-bar').style.width), '0%');
    await page.getByRole('button', { name: /Quick check/ }).click();
    await page.getByText('Paid with your Safety Pro pass').first().waitFor();
    console.log('✔ Safety Pro: refused without enough credits; bought from credits; shows the AI allowance as a percentage left; then checks use the pass');

    // Your alerts: what the account's agents raised, each with its reasons and sources; mark read.
    const acctRow = (await db.query('SELECT id FROM accounts WHERE wallet = $1', [wallet.address.toLowerCase()])).rows[0];
    await db.query(`INSERT INTO monitor_alerts (account_id, wallet, kind, severity, title, detail, dedupe_key) VALUES
      ($1, $2, 'token_watch', 'high', 'TEST: the owner can mint again', $3, 'k1'), ($1, $2, 'wallet_linked', 'info', 'A new wallet was linked', '{}', 'k2')`,
    [acctRow.id, wallet.address.toLowerCase(), JSON.stringify({ reasons: [{ text: 'Mint is no longer renounced.', source: 'GoPlus' }] })]);
    await page.reload();
    await page.locator('#al-unread', { hasText: '2 new' }).waitFor();
    const alertsText = await page.textContent('#al-list');
    assert.match(alertsText, /high\s*TEST: the owner can mint again/);
    assert.match(alertsText, /Mint is no longer renounced\. \(GoPlus\)/);
    await page.getByRole('button', { name: 'Mark all as read' }).click();
    await page.locator('#al-unread').waitFor({ state: 'hidden' });
    console.log('✔ your alerts: each with its reasons and sources; mark all as read');

    // Where alerts go: Telegram and email, linked from the page.
    await page.locator('#ch-list', { hasText: 'No channel yet' }).waitFor();
    const popupWait = page.waitForEvent('popup');
    await page.getByRole('button', { name: 'Connect Telegram' }).click();
    const popup = await popupWait;
    const tgLink = popup.url();
    await popup.close();
    assert.match(tgLink, /^https:\/\/t\.me\/RektBullTestBot\?start=/);
    await page.locator('#ch-msg', { hasText: 'press Start' }).waitFor();
    // Telegram calls the webhook when the user presses Start.
    const code = new URL(tgLink).searchParams.get('start');
    const hook = await fetch(url + '/v1/telegram/webhook', { method: 'POST', headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'hook' }, body: JSON.stringify({ message: { chat: { id: 4242, type: 'private' }, text: `/start ${code}`, from: { username: 'tester' } } }) });
    assert.equal((await hook.json()).linked, true);
    await page.locator('#ch-msg', { hasText: 'Telegram is linked.' }).waitFor({ timeout: 15000 });
    await page.locator('#ch-list', { hasText: '@tester' }).waitFor();
    await page.fill('#ch-email', 'me@example.com');
    await page.getByRole('button', { name: 'Send confirmation email' }).click();
    await page.locator('#ch-msg', { hasText: 'Check me@example.com for the confirmation link' }).waitFor();
    const confirmUrl = outbox.email.at(-1).text.match(/https?:\/\/\S+confirm-email\?code=\S+/)[0];
    await page.goto(url + new URL(confirmUrl).pathname + new URL(confirmUrl).search);
    await page.locator('#ch-msg', { hasText: 'Email confirmed' }).waitFor();
    await page.locator('#ch-list', { hasText: 'me@example.com' }).waitFor();
    await page.getByRole('button', { name: 'Send a test alert' }).click();
    await page.locator('#ch-msg', { hasText: 'Test sent to: Telegram, Email.' }).waitFor();
    assert.match(outbox.telegram.at(-1).text, /Test alert/);
    assert.equal(await page.isEnabled('#ch-push'), true, 'browser notifications can be turned on');
    console.log('✔ alerts: link Telegram (through its webhook) and email (through the confirmation link), then a test alert reaches both');

    // Your data: download, then delete (typed confirmation).
    await page.locator('#data-card').waitFor();
    const dl = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download my data' }).click();
    const file = await (await dl).path();
    const exported = JSON.parse(require('fs').readFileSync(file, 'utf8'));
    assert.equal(exported.account.wallet, wallet.address.toLowerCase());
    assert.ok(exported.monitor_alerts.length && exported.alert_channels.length);
    await page.getByRole('button', { name: 'Delete my data' }).click();
    await page.locator('#d-msg', { hasText: 'Type DELETE to confirm.' }).waitFor();
    await page.fill('#d-confirm', 'DELETE');
    await page.getByRole('button', { name: 'Delete my data' }).click();
    await page.locator('#d-msg', { hasText: /Deleted \(\d+ items\)\. Credits, top-ups/ }).waitFor();
    assert.equal((await db.query('SELECT count(*)::int AS n FROM alert_channels')).rows[0].n, 0);
    console.log('✔ your data: downloaded as one file; deleting needs DELETE typed, then removes channels and alerts, keeping payment records');

    await page.setViewportSize({ width: 375, height: 800 });
    const wide = await page.evaluate(sticksOut);
    assert.deepEqual(wide, [], 'no sideways scroll at phone width');
    await page.screenshot({ path: process.env.SCREENSHOT || '/tmp/rektbull-safety.png', fullPage: true });
    console.log('✔ phone width: no sideways scroll');

    // The sign-in carries over to /trade in the same tab.
    await page.goto(url + '/trade');
    await page.goto(url + '/safety');
    // Its text, not its visibility: at phone width the header shows Account instead of #who.
    await page.waitForFunction(() => /Signed in/.test(document.getElementById('who')?.textContent || ''));
    console.log('✔ the sign-in carries over between pages');

    await page.goto(url + '/privacy');
    await page.getByRole('heading', { name: 'Privacy', level: 1 }).waitFor();
    assert.deepEqual(await page.evaluate(sticksOut), [], 'the privacy page fits a phone');
    console.log('✔ the privacy page reads on a phone');

    await page.goto(url + '/terms');
    await page.getByRole('heading', { name: 'Terms of use', level: 1 }).waitFor();
    assert.deepEqual(await page.evaluate(sticksOut), [], 'the terms page fits a phone');
    console.log('✔ the terms page reads on a phone');

    assert.deepEqual(errors.filter(e => !/Failed to load resource/.test(e)), [], 'no page errors');
    console.log('all passed');
  } catch (err) {
    console.error('FAILED:', err.message, errors);
    await page.screenshot({ path: '/tmp/rektbull-safety-failed.png', fullPage: true }).catch(() => {});
    process.exitCode = 1;
  } finally {
    await browser.close();
    server.close();
    await db.getPool().end();
  }
})();
