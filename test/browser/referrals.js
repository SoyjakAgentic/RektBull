/**
 * Referrals in a real browser (Playwright's Chromium) with a stand-in wallet that really signs: an invite link
 * (?ref=) is kept, and added to the account at its first sign-in; the Points page shows the link, the referral terms
 * and the cash earned; a withdrawal is signed by the receiving wallet and queued for RektBull's payout wallet (the
 * payout itself is sent by the trade service: test/referrals.test.js). No page errors, at phone width too.
 *
 *   TEST_DATABASE_URL=postgres://… node test/browser/referrals.js
 *
 * Not part of `npm test` (it needs a browser). Exits non-zero on failure.
 */
const assert = require('node:assert/strict');
const { ethers } = require('ethers');

const DB = process.env.TEST_DATABASE_URL;
if (!DB) { console.error('set TEST_DATABASE_URL'); process.exit(1); }
Object.assign(process.env, { DATABASE_URL: DB, JWT_SECRET: 'test' });

(async () => {
  const db = require('../../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../../src/config/migrate').migrate();
  const referrals = require('../../src/rewards/referrals');
  const points = require('../../src/rewards/points');
  const payouts = require('../../src/rewards/payouts');
  const { rows: [referrer] } = await db.query(`INSERT INTO accounts (wallet) VALUES ('0x${'77'.repeat(20)}') RETURNING *`);
  await referrals.codeFor(referrer.id);
  await referrals.setCode(referrer.id, 'desk_alpha');
  const payoutWallet = ethers.Wallet.createRandom();
  payouts.setSigners({ evm: { provider: {}, getAddress: async () => payoutWallet.address } }); // withdrawals open; nothing is sent here
  const rpc = require('../../src/providers/rpc');
  rpc.evmRpc = async (_chain, method) => { if (method === 'eth_call') return '0x' + '00'.repeat(128); if (method === 'eth_getCode') return '0x'; throw new Error(`unexpected RPC ${method}`); };

  const { createApp } = require('../../src/app');
  const server = createApp().listen(0);
  const url = `http://127.0.0.1:${server.address().port}`;
  const wallet = ethers.Wallet.createRandom();
  const me = wallet.address.toLowerCase();

  const { chromium } = require('playwright');
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const signed = [];
  await page.exposeFunction('__sign', async hex => { const m = ethers.toUtf8String(hex); signed.push(m); return wallet.signMessage(ethers.getBytes(hex)); });
  await page.addInitScript(addr => {
    let chainId = '0x2105';
    const provider = {
      request: async ({ method, params }) => {
        if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [addr];
        if (method === 'eth_chainId') return chainId;
        if (method === 'wallet_switchEthereumChain') { chainId = params[0].chainId; return null; }
        if (method === 'personal_sign') return window.__sign(params[0]);
        throw new Error('stand-in wallet: ' + method);
      },
    };
    window.addEventListener('eip6963:requestProvider', () => window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: { info: { uuid: 'test', name: 'Test Wallet' }, provider } })));
  }, wallet.address);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });

  try {
    await page.goto(url + '/trade?ref=Desk_Alpha');
    await page.getByText('Invited with code desk_alpha').waitFor();
    await page.getByRole('button', { name: 'Connect Test Wallet' }).click();
    await page.getByRole('button', { name: 'Sign in with this wallet' }).click();
    await page.getByText('Signed up with referral code desk_alpha').waitFor();
    const { rows: [acct] } = await db.query('SELECT * FROM accounts WHERE wallet = $1', [me]);
    const { rows: [r] } = await db.query('SELECT * FROM referrals WHERE referee_id = $1', [acct.id]);
    assert.equal(String(r.referrer_id), String(referrer.id));
    console.log('✔ an invite link: kept, and added to the account at its first sign-in');

    // Fees earned since: $100 of them → $10 cash and 200 Points for this user; $30 cash and 100 Points for the referrer.
    await points.credit({ accountId: acct.id, source: 'swap', ref: 'b1', feeUsd: 100 });
    await db.query(`UPDATE referral_cash SET available_at = now() - interval '1 minute'`);
    await page.goto(url + '/points');
    await page.locator('#ref-body').waitFor();
    assert.match(await page.inputValue('#ref-link'), /\/\?ref=[a-z0-9]{8}$/);
    assert.match(await page.textContent('#ref-terms'), /you get 30% of the trading fees they pay RektBull in cash and 10% in RektBull Points, and they get 10% back in cash and 20% in Points/);
    assert.match(await page.textContent('#ref-by'), /You signed up with code desk_alpha: 10% of your fees back in cash and 20% in Points/);
    assert.match(await page.textContent('#ref-balance'), /Ready to withdraw\s*\$10\.00/);
    assert.match(await page.textContent('#how'), /20% of the trading fees/);
    console.log('✔ the Points page: the link, the terms, what this user earns as a referred user');

    // Withdrawing: the wallet was linked just now, so it's refused, saying when; 3 days later it's signed and queued.
    await page.selectOption('#ref-asset', 'usdc_base');
    await page.click('#ref-go');
    await page.locator('#ref-msg', { hasText: 'a newly linked wallet can receive withdrawals after 48 hours' }).waitFor();
    await db.query(`UPDATE accounts SET wallet_linked_at = now() - interval '3 days' WHERE id = $1`, [acct.id]);
    await page.click('#ref-go');
    await page.locator('#ref-msg', { hasText: 'is on its way to' }).waitFor();
    const w = (await db.query('SELECT * FROM referral_withdrawals WHERE account_id = $1 AND status = $2', [acct.id, 'queued'])).rows[0];
    assert.equal(Number(w.amount_usd), 10);
    assert.equal(w.to_address, me);
    assert.match(signed.at(-1), /^RektBull referral withdrawal\nSend \$10\.00 in USDC on Base to this wallet\./);
    assert.equal(ethers.verifyMessage(w.message, w.signature).toLowerCase(), me, 'signed by the receiving wallet');
    await page.locator('#ref-history', { hasText: '$10.00 in USDC on Base' }).waitFor();
    assert.match(await page.textContent('#ref-balance'), /Being sent\s*\$10\.00/);
    console.log('✔ a withdrawal: refused to a just-linked wallet; then signed by the receiving wallet and queued');

    // Cancelled while still queued (a wallet the user has lost, say): back in the balance, never sent.
    await page.locator('#ref-history').getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.locator('#ref-msg', { hasText: 'Cancelled: $10.00 is back in your balance.' }).waitFor();
    await page.locator('#ref-history', { hasText: 'cancelled, back in your balance' }).waitFor();
    assert.equal((await db.query('SELECT status FROM referral_withdrawals WHERE id = $1', [w.id])).rows[0].status, 'cancelled');
    assert.match(await page.textContent('#ref-balance'), /Ready to withdraw\s*\$10\.00/);
    assert.equal(await page.locator('#ref-history').getByRole('button', { name: 'Cancel', exact: true }).count(), 0, 'nothing left to cancel');
    console.log('✔ a queued withdrawal, cancelled by its owner: back in the balance');

    // Choosing a code, once.
    // The refresh after saving is held back a little, so a page that said "saved" before showing the new link fails
    // here every time, not only when the refresh happens to be slow.
    const slow = async r => { await new Promise(res => setTimeout(res, 500)); await r.continue(); };
    await page.route('**/v1/referrals', slow);
    // Frozen for review meanwhile: saving the code must not hide why Withdraw is off.
    await db.query(`UPDATE referral_codes SET frozen_at = now(), frozen_reason = 'test' WHERE account_id = $1`, [acct.id]);
    await page.fill('#ref-code', 'MyDesk');
    page.once('dialog', d => d.accept());
    await page.click('#ref-code-save');
    await page.locator('#ref-msg', { hasText: 'Your code is saved' }).waitFor();
    assert.match(await page.inputValue('#ref-link'), /\?ref=mydesk$/, 'the new link is shown by the time the page says the code is saved');
    assert.match(await page.textContent('#ref-msg'), /Withdrawals from this account are paused while it's reviewed\. Contact support\./, 'the freeze notice stays');
    assert.equal(await page.isDisabled('#ref-go'), true);
    await page.unroute('**/v1/referrals', slow);
    assert.equal(await page.isVisible('#ref-custom'), false);
    console.log('✔ a chosen code, once, shown before it says saved; a frozen account keeps its notice');

    await page.setViewportSize({ width: 375, height: 800 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false, 'no sideways scroll at phone width');
    await page.locator('#ref-card').screenshot({ path: process.env.SCREENSHOT || '/tmp/rektbull-referrals.png' });
    console.log('✔ phone width: no sideways scroll');

    assert.deepEqual(errors.filter(e => !/Failed to load resource/.test(e)), [], 'no page errors');
    console.log('ok: referrals');
  } catch (err) {
    console.error('FAILED:', err.message, errors);
    await page.screenshot({ path: '/tmp/rektbull-referrals-failed.png', fullPage: true }).catch(() => {});
    process.exitCode = 1;
  } finally {
    await browser.close();
    server.close();
    await db.getPool().end();
  }
})();
