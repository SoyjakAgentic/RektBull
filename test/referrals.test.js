/**
 * Referrals (rewards/referrals.js) and their payouts (rewards/payouts.js): the SOL transfer RektBull signs, checked
 * against @solana/kit's own encoding; and, with a database, the whole flow: a code attached once (never your own,
 * never late), each fee split 30% cash + 10% Points to the referrer and 10% cash + 20% Points to the referred user
 * (once per fee), partner rates and freezing, the hold, withdrawals signed by the receiving wallet only, the limits
 * and reviews, and the payouts themselves (a USDC transfer on Base and a SOL transfer, each sent once, then confirmed).
 */
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');

const DB = process.env.TEST_DATABASE_URL;
Object.assign(process.env, {
  JWT_SECRET: 'test-secret', DATABASE_URL: DB || '', ADMIN_WALLETS: '0x00000000000000000000000000000000000ad417',
  REFERRAL_USER_DAILY_USD: '60', REFERRAL_REVIEW_USD: '45', REFERRAL_PAYOUT_DAILY_USD: '100', REFERRAL_FLAG_DAILY_USD: '1000',
  RPC_URLS_SOLANA: 'http://rpc.test', // a SOL payout's blockhash is read only from an endpoint of our own
  RPC_URLS_BASE: 'http://rpc.test', RPC_URLS_BSC: 'http://rpc.test', // and a payout is paid or failed only on one (PO-3)
});
const { ethers } = require('ethers');
const k = require('@solana/kit');
const payouts = require('../src/rewards/payouts');
const { fromSeed } = require('../src/trade/solanaExecutor');
const { encode: b58encode, decode: b58decode } = require('../src/lib/base58');

test('the SOL transfer: the same bytes @solana/kit compiles for a System Program transfer', async () => {
  const payer = fromSeed(Buffer.alloc(32, 7));
  const to = fromSeed(Buffer.alloc(32, 9)).address;
  const blockhash = b58encode(Buffer.alloc(32, 3));
  const ours = payouts.solTransferMessage(payer.address, to, 123456789n, blockhash);
  const data = Buffer.alloc(12); data.writeUInt32LE(2, 0); data.writeBigUInt64LE(123456789n, 4);
  const msg = k.pipe(
    k.createTransactionMessage({ version: 'legacy' }),
    m => k.setTransactionMessageFeePayer(k.address(payer.address), m),
    m => k.setTransactionMessageLifetimeUsingBlockhash({ blockhash, lastValidBlockHeight: 1n }, m),
    m => k.appendTransactionMessageInstruction({
      programAddress: k.address('11111111111111111111111111111111'),
      accounts: [{ address: k.address(payer.address), role: k.AccountRole.WRITABLE_SIGNER }, { address: k.address(to), role: k.AccountRole.WRITABLE }],
      data,
    }, m),
  );
  const kit = Buffer.from(k.compileTransaction(msg).messageBytes);
  assert.deepStrictEqual(ours, kit);
  assert.throws(() => payouts.solTransferMessage(payer.address, payer.address, 1n, blockhash), /can't pay itself/);
});

test('the whole flow: codes, the split, the hold, signed withdrawals, limits, reviews, and payouts sent once', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  t.after(() => db.getPool().end());
  const points = require('../src/rewards/points');
  const referrals = require('../src/rewards/referrals');
  const rpc = require('../src/providers/rpc');
  const prices = require('../src/providers/prices');

  const refW = ethers.Wallet.createRandom();
  const eeW = ethers.Wallet.createRandom();
  const solSeed = crypto.randomBytes(32);
  const eeSol = fromSeed(solSeed);
  const solPriv = crypto.createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), solSeed]), format: 'der', type: 'pkcs8' });
  const solSign = m => b58encode(crypto.sign(null, Buffer.from(m, 'utf8'), solPriv));
  const ins = (wallet, sol = null) => db.query('INSERT INTO accounts (wallet, solana_wallet, wallet_linked_at, solana_linked_at) VALUES ($1, $2, now(), CASE WHEN $2::text IS NULL THEN NULL ELSE now() END) RETURNING *', [wallet, sol]).then(r => r.rows[0]);
  const R = await ins(refW.address.toLowerCase());
  const E = await ins(eeW.address.toLowerCase(), eeSol.address);
  const S = await ins('0x' + '33'.repeat(20));
  await ins('0x00000000000000000000000000000000000ad417'); // the owner (ADMIN_WALLETS), who gets the alerts
  const late = await ins('0x' + '44'.repeat(20));
  await db.query(`UPDATE accounts SET created_at = now() - interval '8 days' WHERE id = $1`, [late.id]);

  // Codes: made on first use; a chosen one once; reserved and taken ones refused.
  const rc = await referrals.codeFor(R.id);
  assert.match(rc.code, referrals.CODE_RE);
  await assert.rejects(referrals.setCode(R.id, 'rektbull-vip'), /reserved/);
  assert.strictEqual((await referrals.setCode(R.id, 'Alpha_Desk')).code, 'alpha_desk');
  await assert.rejects(referrals.setCode(R.id, 'another'), /already chosen/);
  await assert.rejects(referrals.setCode(S.id, 'alpha_desk'), /taken/);

  // Attaching: once, never your own, never late, never after a fee.
  await assert.rejects(referrals.attach(R, 'alpha_desk'), /your own code/);
  await assert.rejects(referrals.attach(late, 'alpha_desk'), /first 7 days/);
  await assert.rejects(referrals.attach(E, 'nope_nope'), /No referral code/);
  await points.credit({ accountId: S.id, source: 'swap', ref: 's0', feeUsd: 10 });
  await assert.rejects(referrals.attach(S, 'alpha_desk'), /before your first trade/);
  const a = await referrals.attach(E, 'ALPHA_DESK');
  assert.strictEqual(a.attached, true);
  assert.ok(new Date(a.ends_at) - Date.now() > 360 * 86400e3, 'about 12 months');
  assert.strictEqual((await referrals.attach(E, 'alpha_desk')).already, true);
  await assert.rejects(referrals.attach(E, (await referrals.codeFor(S.id)).code), /another referral code/);

  // The split, per $100 fee: referred user 20% Points + 10% cash; referrer 10% Points + 30% cash. Once per fee.
  const pts = async (id, source = null) => Number((await db.query(`SELECT COALESCE(SUM(points), 0) AS p FROM reward_points WHERE account_id = $1 AND ($2::text IS NULL OR source = $2)`, [id, source])).rows[0].p);
  const cash = async (id, role) => Number((await db.query('SELECT COALESCE(SUM(amount_usd), 0) AS c FROM referral_cash WHERE account_id = $1 AND role = $2', [id, role])).rows[0].c);
  await points.credit({ accountId: E.id, source: 'swap', ref: 't1', feeUsd: 100 });
  await points.credit({ accountId: E.id, source: 'swap', ref: 't1', feeUsd: 100 }); // the same fee again
  assert.strictEqual(await pts(E.id), 200, '20% of $100 at $0.10 a point');
  assert.strictEqual(await pts(R.id, 'referral'), 100, '10% of $100 at $0.10 a point');
  assert.strictEqual(await cash(E.id, 'referee'), 10);
  assert.strictEqual(await cash(R.id, 'referrer'), 30);
  assert.strictEqual(await pts(S.id), 30, 'everyone else: the usual 30% rebate');
  assert.strictEqual((await points.overview(E.id)).rebate_pct, 20);

  // A partner rate replaces the 30% (capped at 40%); a frozen referrer earns nothing new, and the referred user still does.
  await assert.rejects(referrals.setPartner(R.id, 55, { wallet: '0xadmin', reason: 'test' }), /0% to 40%/);
  await referrals.setPartner(R.id, 40, { wallet: '0xadmin', reason: 'KOL deal' });
  await points.credit({ accountId: E.id, source: 'perps', ref: 'f1', feeUsd: 50 });
  assert.strictEqual(await cash(R.id, 'referrer'), 50, '30 + 40% of 50');
  await referrals.setFrozen(R.id, true, { wallet: '0xadmin', reason: 'checking' });
  await points.credit({ accountId: E.id, source: 'perps', ref: 'f2', feeUsd: 50 });
  assert.strictEqual(await cash(R.id, 'referrer'), 50, 'nothing new while frozen');
  assert.strictEqual(await cash(E.id, 'referee'), 20);
  await referrals.setFrozen(R.id, false, { wallet: '0xadmin', reason: 'fine' });
  // After the months: the usual rebate, no cash.
  await db.query(`UPDATE referrals SET ends_at = now() - interval '1 second' WHERE referee_id = $1`, [E.id]);
  await points.credit({ accountId: E.id, source: 'swap', ref: 't-after', feeUsd: 100 });
  assert.strictEqual(await cash(E.id, 'referee'), 20);
  await db.query(`UPDATE referrals SET ends_at = now() + interval '300 days' WHERE referee_id = $1`, [E.id]);

  // The hold: nothing withdrawable for 24 hours.
  assert.strictEqual((await referrals.balance(R.id)).withdrawable, 0);
  assert.strictEqual((await referrals.balance(R.id)).on_hold, 50);
  await db.query(`UPDATE referral_cash SET available_at = now() - interval '1 minute'`);

  // Payouts not set up: refused, saying so. Set up (test signers), but the wallets were linked just now: refused.
  await assert.rejects(referrals.prepareWithdrawal(R, { asset: 'usdc_base' }), /aren't open yet/);
  const payoutEvm = ethers.Wallet.createRandom();
  const payoutSol = fromSeed(crypto.randomBytes(32));
  const sent = [];
  payouts.setSigners({
    evm: { provider: {}, getAddress: async () => payoutEvm.address, populateTransaction: async tx => ({ ...tx, nonce: tx.nonce ?? sent.length, gasLimit: 80000n, maxFeePerGas: 2n, maxPriorityFeePerGas: 1n, type: 2 }), signTransaction: tx => payoutEvm.signTransaction(tx) },
    solana: payoutSol,
  });
  await assert.rejects(referrals.prepareWithdrawal(R, { asset: 'usdc_base' }), /linked 0 hours ago/);
  await db.query(`UPDATE accounts SET wallet_linked_at = now() - interval '3 days', solana_linked_at = now() - interval '3 days'`);
  await assert.rejects(referrals.prepareWithdrawal(R, { asset: 'usdt_ethereum', amount_usd: 10 }), /least you can withdraw in USDT on Ethereum is \$25/);
  await assert.rejects(referrals.prepareWithdrawal(R, { asset: 'usdc_base', amount_usd: 51 }), /You have \$50\.00 ready/);
  await assert.rejects(referrals.prepareWithdrawal(E, { asset: 'sol', amount_usd: 2 }), /least you can withdraw in SOL on Solana is \$5/);

  // A withdrawal: the message names the wallet, the chain and the amount; only that wallet's signature queues it.
  const p1 = await referrals.prepareWithdrawal(R, { asset: 'usdc_base', amount_usd: 20 });
  assert.strictEqual(p1.to_address, R.wallet);
  assert.match(p1.message, /Send \$20\.00 in USDC on Base to this wallet\.\nWallet: 0x[0-9a-f]{40}\nChain ID: 8453\n/);
  await assert.rejects(referrals.confirmWithdrawal(R, p1.id, await eeW.signMessage(p1.message)), /isn't from the receiving wallet/);
  const q1 = await referrals.confirmWithdrawal(R, p1.id, await refW.signMessage(p1.message));
  assert.strictEqual(q1.status, 'queued');
  await assert.rejects(referrals.confirmWithdrawal(R, p1.id, await refW.signMessage(p1.message)), /is queued/);
  assert.strictEqual((await referrals.balance(R.id)).withdrawable, 30);

  // A partner has no daily limit and no size review: back to the standard rules for R first.
  await referrals.setPartner(R.id, null, { wallet: '0xadmin', reason: 'test' });
  // Over the account's daily limit ($60 here): held for the owner's review, never refused.
  await db.query(`INSERT INTO referral_cash (account_id, role, referee_id, source, ref, fee_usd, bps, amount_usd, available_at) VALUES ($1, 'referrer', $2, 'swap', 'big', 200, 3000, 60, now() - interval '1 hour')`, [R.id, E.id]);
  const p2 = await referrals.prepareWithdrawal(R, { asset: 'usdt_bsc', amount_usd: 41 });
  const q2 = await referrals.confirmWithdrawal(R, p2.id, await refW.signMessage(p2.message));
  assert.strictEqual(q2.status, 'review');
  assert.match(q2.status_detail, /over your daily limit of \$60\.00/);
  await referrals.review(p2.id, false, { wallet: '0xadmin', reason: 'test: back to the balance' });
  // Over the review size ($45 here), within the limit: held for review too.
  await db.query(`UPDATE referral_withdrawals SET requested_at = now() - interval '25 hours' WHERE id = $1`, [p1.id]);
  const p3 = await referrals.prepareWithdrawal(R, { asset: 'usdt_bsc', amount_usd: 50 });
  const q3 = await referrals.confirmWithdrawal(R, p3.id, await refW.signMessage(p3.message));
  assert.strictEqual(q3.status, 'review');
  assert.match(q3.status_detail, /over \$45\.00/);

  // The SOL side: signed by the Solana wallet itself.
  const p4 = await referrals.prepareWithdrawal(E, { asset: 'sol', amount_usd: 15 });
  assert.strictEqual(p4.to_address, eeSol.address);
  assert.ok(!/Chain ID/.test(p4.message));
  await assert.rejects(referrals.confirmWithdrawal(E, p4.id, await eeW.signMessage(p4.message)), /isn't from the receiving wallet/);
  assert.strictEqual((await referrals.confirmWithdrawal(E, p4.id, solSign(p4.message))).status, 'queued');

  // The payout job: USDC on Base and SOL, each signed and recorded before it's broadcast, then confirmed.
  const evmCalls = [];
  let receipt = null;
  rpc.evmRpc = async (chain, method, params) => {
    evmCalls.push({ chain, method, params });
    if (method === 'eth_call') return ethers.toBeHex(10n ** 30n, 32);
    if (method === 'eth_getBalance') return ethers.toBeHex(10n ** 18n);
    if (method === 'eth_sendRawTransaction') { sent.push(params[0]); return ethers.keccak256(params[0]); }
    if (method === 'eth_getTransactionReceipt') return receipt;
    if (method === 'eth_getTransactionCount') return ethers.toBeHex(params[1] === 'pending' ? sent.length : 0);
    throw new Error(`unexpected RPC ${method}`);
  };
  const solSent = [];
  let solStatus = null;
  rpc.solanaRpc = async (method, params) => {
    if (method === 'getBalance') return { value: 10n ** 11n };
    if (method === 'getLatestBlockhash') return { context: { slot: 5000 }, value: { blockhash: b58encode(Buffer.alloc(32, 5)), lastValidBlockHeight: 1000 } };
    if (method === 'sendTransaction') { solSent.push(params[0]); return 'sig'; }
    if (method === 'getSignatureStatuses') return { value: [solStatus] };
    if (method === 'minimumLedgerSlot') return 0; // its ledger reaches back past every payout here
    if (method === 'getBlockHeight') return 900;
    throw new Error(`unexpected Solana RPC ${method}`);
  };
  prices.usdPrice = async id => { assert.strictEqual(id, 'coingecko:solana'); return 150; };
  prices.coinbasePrice = async id => { assert.strictEqual(id, 'SOL-USD'); return 150; }; // the second source (Coinbase) agrees
  await payouts.tick();
  const rows = async () => (await db.query(`SELECT * FROM referral_withdrawals WHERE status <> 'unsigned' ORDER BY created_at`)).rows;
  let ws = await rows();
  const base = ws.find(w => w.asset === 'usdc_base');
  assert.strictEqual(base.status, 'sending');
  const tx = ethers.Transaction.from(base.raw_tx);
  assert.strictEqual(tx.to.toLowerCase(), payouts.ASSETS.usdc_base.token);
  assert.strictEqual(tx.chainId, 8453n);
  assert.strictEqual(tx.from.toLowerCase(), payoutEvm.address.toLowerCase());
  const [to, amount] = new ethers.Interface(['function transfer(address,uint256)']).decodeFunctionData('transfer', tx.data);
  assert.strictEqual(to.toLowerCase(), R.wallet);
  assert.strictEqual(amount, 20000000n, '$20 of USDC (6 decimals)');
  assert.strictEqual(sent.length, 1);
  const sol = ws.find(w => w.asset === 'sol');
  assert.strictEqual(sol.status, 'sending');
  const wire = Buffer.from(sol.raw_tx, 'base64');
  const message = wire.subarray(65);
  assert.ok(crypto.verify(null, message, crypto.createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(b58decode(payoutSol.address))]), format: 'der', type: 'spki' }), wire.subarray(1, 65)));
  assert.deepStrictEqual(message, payouts.solTransferMessage(payoutSol.address, eeSol.address, 100000000n, b58encode(Buffer.alloc(32, 5))), '$15 at $150 = 0.1 SOL, to the user\'s own Solana wallet');
  assert.strictEqual(ws.find(w => w.id === p3.id).status, 'review', 'held for review: not sent');
  const sigs = (await db.query(`SELECT purpose FROM key_signatures`)).rows.map(r => r.purpose);
  assert.strictEqual(sigs.filter(s => s.startsWith('referral_payout:')).length, 2, 'each signature logged before it was made');

  // Not confirmed yet: the same transactions again, never new ones. Then confirmed.
  await payouts.tick();
  assert.deepStrictEqual(sent, [base.raw_tx, base.raw_tx]);
  assert.deepStrictEqual(solSent, [sol.raw_tx, sol.raw_tx]);
  receipt = { status: '0x1' }; solStatus = { confirmationStatus: 'confirmed', err: null };
  await payouts.tick();
  ws = await rows();
  assert.deepStrictEqual(ws.map(w => w.status).sort(), ['rejected', 'review', 'sent', 'sent']);
  assert.strictEqual((await referrals.balance(R.id)).withdrawn, 20);

  // Released after review: within today's payout limit ($100 here: $35 sent) it goes; over it, it waits.
  await referrals.review(p3.id, true, { wallet: '0xadmin', reason: 'looks fine' });
  await payouts.tick();
  { const r3 = (await db.query('SELECT status, status_detail FROM referral_withdrawals WHERE id = $1', [p3.id])).rows[0]; assert.strictEqual(r3.status, 'sending', r3.status_detail); }
  await db.query(`INSERT INTO referral_cash (account_id, role, referee_id, source, ref, fee_usd, bps, amount_usd, available_at) VALUES ($1, 'referee', $1, 'swap', 'more', 500, 1000, 50, now() - interval '1 hour')`, [E.id]);
  await db.query(`INSERT INTO referral_withdrawals (account_id, asset, to_address, amount_usd, message, status, requested_at) VALUES ($1, 'usdc_base', $2, 20, 'x', 'queued', now())`, [E.id, E.wallet]);
  await payouts.tick();
  const extra = (await db.query(`SELECT * FROM referral_withdrawals WHERE message = 'x'`)).rows[0];
  assert.strictEqual(extra.status, 'queued');
  assert.match(extra.status_detail, /today's payout limit/);
  // A withdrawal over what the account earned (as if the database were tampered with) is held, never sent.
  assert.ok(new Date(extra.next_try_at) > new Date(), 'tried again in a few minutes, not every tick');
  await db.query(`UPDATE referral_withdrawals SET amount_usd = 5000, next_try_at = NULL WHERE id = $1`, [extra.id]);
  await db.query(`UPDATE referral_withdrawals SET sent_at = now() - interval '2 days' WHERE status IN ('sending', 'sent')`);
  await payouts.tick();
  assert.strictEqual((await db.query('SELECT status FROM referral_withdrawals WHERE id = $1', [extra.id])).rows[0].status, 'review');

  // Paused in the admin panel: nothing is sent. Frozen: no new withdrawals.
  await referrals.setFrozen(E.id, true, { wallet: '0xadmin', reason: 'wash trading?' });
  await assert.rejects(referrals.prepareWithdrawal(E, { asset: 'sol', amount_usd: 5 }), /paused while it's reviewed/);
  const ov = await referrals.adminOverview();
  assert.strictEqual(ov.totals.referrals, 1);
  assert.ok(ov.open.some(w => w.id === extra.id));
  const page = await referrals.overview(R);
  assert.strictEqual(page.code, 'alpha_desk');
  assert.strictEqual(page.referred, 1);
  assert.match(page.link, /\?ref=alpha_desk$/);
  const mine = await referrals.overview(E);
  assert.strictEqual(mine.referred_by.code, 'alpha_desk');

  // Reaching the all-accounts limit told the owners (once a day): an alert on their account.
  const { rows: alerts } = await db.query(`SELECT title FROM monitor_alerts WHERE kind = 'referral_payouts'`);
  assert.strictEqual(alerts.length, 1);
  assert.match(alerts[0].title, /reached today's limit of \$100/);

  // A partner (a partner rate set): no daily limit and no size review, so a large withdrawal is queued at once.
  await referrals.setPartner(R.id, 30, { wallet: '0xadmin', reason: 'KOL' });
  await db.query(`INSERT INTO referral_cash (account_id, role, referee_id, source, ref, fee_usd, bps, amount_usd, available_at) VALUES ($1, 'referrer', $2, 'swap', 'kol', 1000, 3000, 300, now() - interval '1 hour')`, [R.id, E.id]);
  assert.strictEqual((await referrals.overview(R)).daily_limit_usd, null, 'no daily limit');
  const pk = await referrals.prepareWithdrawal(R, { asset: 'usdc_base', amount_usd: 200 });
  assert.strictEqual((await referrals.confirmWithdrawal(R, pk.id, await refW.signMessage(pk.message))).status, 'queued');
  // The owner can still set a partner's own limit: over it, review.
  await referrals.setAccountLimit(R.id, { daily_limit_usd: 50 }, { wallet: '0xadmin', reason: 'test' });
  assert.strictEqual((await referrals.overview(R)).daily_limit_usd, 50);
  const pl = await referrals.prepareWithdrawal(R, { asset: 'usdc_base', amount_usd: 10 });
  assert.strictEqual((await referrals.confirmWithdrawal(R, pl.id, await refW.signMessage(pl.message))).status, 'review');
  // And lift every limit for an account that isn't a partner.
  await referrals.setPartner(R.id, null, { wallet: '0xadmin', reason: 'test' });
  await referrals.setAccountLimit(R.id, { unlimited: true }, { wallet: '0xadmin', reason: 'test' });
  assert.strictEqual((await referrals.overview(R)).daily_limit_usd, null);
  await assert.rejects(referrals.setAccountLimit(R.id, { daily_limit_usd: -5 }, { wallet: '0xadmin', reason: 'test' }), /dollar amount over 0/);

  // The admin panel's limits replace the defaults, without a deploy.
  const settings = require('../src/admin/settings');
  assert.deepStrictEqual(referrals.checkLimits({ payout_daily_usd: '25000', review_usd: 1000 }), { payout_daily_usd: 25000, review_usd: 1000 });
  assert.throws(() => referrals.checkLimits({ user_daily_usd: 0 }), /over 0/);
  await settings.set('referrals', { payout_daily_usd: 25000, user_daily_usd: 2500 }, { wallet: '0xadmin', action: 'referral_limits', reason: 'test' });
  await settings.reload();
  assert.strictEqual(referrals.limits().payout_daily_usd, 25000);
  assert.strictEqual(referrals.limits().user_daily_usd, 2500);
  assert.strictEqual(referrals.limits().review_usd, 45, 'the rest keep their defaults');
});
