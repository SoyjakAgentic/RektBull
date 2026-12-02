/**
 * Second re-review of the referral payout and sign-in fixes (RR-B1 to RR-B10: auth/siwe.js, middleware/auth.js,
 * routes/index.js, routes/admin.js, rewards/payouts.js, rewards/referrals.js, migration 061). Each "RR2-B" test passes
 * while its issue exists; the variants that held are titled "(held)" and assert the safe behaviour.
 *
 * Nothing here touches a real key, network or funds: RPC, prices and the payout signers are replaced. The fake EVM chains
 * (one per chain name) keep a mempool by nonce, mined transactions with receipts, the wallet's mined count ('latest'),
 * and what was ever broadcast (`seen`: anyone watching the mempool has it). The fake Solana chain records each transfer.
 *
 *   TEST_DATABASE_URL=postgres://rb:rb@localhost:5432/rektbull_test node --test test/payoutsReReview2.test.js
 */
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const http = require('http');

const DB = process.env.TEST_DATABASE_URL;
const ADMIN = '0x00000000000000000000000000000000000ad417';
Object.assign(process.env, { JWT_SECRET: 'test-secret', DATABASE_URL: DB || '', ADMIN_WALLETS: ADMIN });
for (const k of ['REFERRAL_USER_DAILY_USD', 'REFERRAL_REVIEW_USD', 'REFERRAL_PAYOUT_DAILY_USD', 'REFERRAL_FLAG_DAILY_USD']) delete process.env[k];

const { ethers } = require('ethers');
const jwt = require('jsonwebtoken');
const { encode: b58encode } = require('../src/lib/base58');

test('referral payouts and sign-in: second re-review (RR2)', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();

  const rpc = require('../src/providers/rpc');
  let evm = async (chain, method) => { throw new Error(`unexpected RPC ${method}`); };
  let sol = async method => { throw new Error(`unexpected Solana RPC ${method}`); };
  rpc.evmRpc = (...a) => evm(...a);
  rpc.solanaRpc = (...a) => sol(...a);
  const prices = require('../src/providers/prices');
  prices.usdPrice = async () => 150;

  const env = require('../src/config/env');
  const points = require('../src/rewards/points');
  const referrals = require('../src/rewards/referrals');
  const payouts = require('../src/rewards/payouts');
  const siwe = require('../src/auth/siwe');
  const accounts = require('../src/admin/accounts');
  const settings = require('../src/admin/settings');
  const { isAdmin } = require('../src/middleware/auth');
  const { fromSeed } = require('../src/trade/solanaExecutor');

  const server = http.createServer(require('../src/app').createApp());
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { server.close(); await db.getPool().end(); });
  const call = async (method, path, token, body) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json().catch(() => null) };
  };

  /* ── helpers (as in test/payoutsReReview.test.js) ── */
  const solKey = () => {
    const seed = crypto.randomBytes(32);
    const priv = crypto.createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8' });
    return { address: fromSeed(seed).address, sign: m => b58encode(crypto.sign(null, Buffer.from(m, 'utf8'), priv)) };
  };
  const ins = (wallet, solana = null) => db.query(
    `INSERT INTO accounts (wallet, solana_wallet, wallet_linked_at, solana_linked_at) VALUES ($1, $2, now() - interval '3 days', CASE WHEN $2::text IS NULL THEN NULL ELSE now() - interval '3 days' END) RETURNING *`, [wallet, solana],
  ).then(r => r.rows[0]);
  const pair = async ({ solana = false } = {}) => {
    const w = ethers.Wallet.createRandom(); const s = solana ? solKey() : null;
    const R = await ins(w.address.toLowerCase(), s?.address || null);
    const ew = ethers.Wallet.createRandom();
    const E = await ins(ew.address.toLowerCase());
    await referrals.attach(E, (await referrals.codeFor(R.id)).code);
    return { R, w, s, E, ew };
  };
  const earn = async (p, usd) => {
    await points.credit({ accountId: p.E.id, source: 'perps', ref: crypto.randomUUID(), feeUsd: usd / 0.3 });
    await db.query(`UPDATE referral_cash SET available_at = now() - interval '1 minute' WHERE account_id IN ($1, $2)`, [p.R.id, p.E.id]);
  };
  const wd = async id => (await db.query('SELECT * FROM referral_withdrawals WHERE id = $1', [id])).rows[0];
  const withdrawEvm = async (p, amount, asset = 'usdc_base') => {
    const pr = await referrals.prepareWithdrawal(p.R, { asset, amount_usd: amount });
    return referrals.confirmWithdrawal(p.R, pr.id, await p.w.signMessage(pr.message));
  };
  const askSol = async (p, usd) => {
    const pr = await referrals.prepareWithdrawal(p.R, { asset: 'sol', amount_usd: usd });
    return referrals.confirmWithdrawal(p.R, pr.id, p.s.sign(pr.message));
  };
  const backdateSent = (id, minutes) => db.query(`UPDATE referral_withdrawals SET sent_at = now() - make_interval(mins => $2::int) WHERE id = $1`, [id, minutes]);
  const ERC20 = new ethers.Interface(['function transfer(address,uint256)']);
  const transferOf = raw => {
    const tx = ethers.Transaction.from(raw);
    const [to, amount] = ERC20.decodeFunctionData('transfer', tx.data);
    return { to: to.toLowerCase(), amount, nonce: tx.nonce };
  };
  const now = () => Math.floor(Date.now() / 1000);

  // Fake EVM chains, one per name: a mempool by nonce, mined transactions, the mined count, what was ever broadcast.
  const chains = new Map();
  const C = name => {
    if (!chains.has(name)) chains.set(name, { mined: new Map(), pool: new Map(), minedCount: 0, float: null, gas: 10n ** 18n, drop: new Set(), reject: null, receiptLag: false, seen: new Map() });
    return chains.get(name);
  };
  const mine = name => {
    const c = C(name);
    while (c.pool.has(c.minedCount)) {
      const raw = c.pool.get(c.minedCount); c.pool.delete(c.minedCount);
      let status = '0x1';
      if (c.float !== null) { const { amount } = transferOf(raw); if (amount > c.float) status = '0x0'; else c.float -= amount; }
      c.mined.set(ethers.keccak256(raw), { raw, status }); c.minedCount++;
    }
  };
  const evmFake = async (name, method, params) => {
    const c = C(name);
    if (method === 'eth_call') return ethers.toBeHex(c.float !== null ? c.float : 10n ** 30n, 32);
    if (method === 'eth_getBalance') return ethers.toBeHex(c.gas);
    if (method === 'eth_getTransactionReceipt') {
      if (c.receiptLag) return null;
      const m = c.mined.get(params[0]);
      return m ? { status: m.status } : null;
    }
    if (method === 'eth_getTransactionCount') return ethers.toBeHex(c.minedCount);
    if (method === 'eth_sendRawTransaction') {
      const raw = params[0]; const n = ethers.Transaction.from(raw).nonce;
      c.seen.set(ethers.keccak256(raw), raw); // gossiped: anyone watching the mempool (the recipient too) has it
      if (c.reject) throw new Error(c.reject);
      if (c.drop.has(n)) throw new Error('max fee per gas less than block base fee');
      if (n < c.minedCount) throw new Error('nonce too low');
      if (c.pool.has(n)) { if (c.pool.get(n) === raw) return ethers.keccak256(raw); throw new Error('replacement transaction underpriced'); }
      c.pool.set(n, raw);
      return ethers.keccak256(raw);
    }
    throw new Error(`unexpected RPC ${method}`);
  };
  const minedTo = (name, addr) => [...C(name).mined.values()].filter(m => m.status === '0x1' && transferOf(m.raw).to === addr.toLowerCase());

  // A fake Solana chain: each transfer that landed, by signature, with its recipient and lamports.
  const solChain = {};
  const resetSol = () => Object.assign(solChain, { landed: new Map(), height: 1000, drop: false, balance: 10n ** 12n });
  const solFake = async (method, params) => {
    if (method === 'getBalance') return { value: solChain.balance };
    if (method === 'getLatestBlockhash') return { value: { blockhash: b58encode(crypto.randomBytes(32)), lastValidBlockHeight: solChain.height + 150 } };
    if (method === 'sendTransaction') {
      const wire = Buffer.from(params[0], 'base64'); const msg = wire.subarray(65);
      if (!solChain.drop) solChain.landed.set(b58encode(wire.subarray(1, 65)), { to: b58encode(msg.subarray(36, 68)), lamports: msg.readBigUInt64LE(msg.length - 8) });
      return 'ok';
    }
    if (method === 'getSignatureStatuses') return { value: [solChain.landed.has(params[0][0]) ? { confirmationStatus: 'finalized', err: null } : null] };
    if (method === 'getBlockHeight') return solChain.height;
    throw new Error(`unexpected Solana RPC ${method}`);
  };
  const solPaidTo = addr => [...solChain.landed.values()].filter(x => x.to === addr);

  const payoutEvm = ethers.Wallet.createRandom();
  const FROM = payoutEvm.address.toLowerCase();
  const payoutSol = fromSeed(crypto.randomBytes(32));
  const hooks = { onPopulate: null };
  payouts.setSigners({
    evm: {
      provider: {}, getAddress: async () => payoutEvm.address,
      populateTransaction: async tx => {
        if (hooks.onPopulate) { const h = hooks.onPopulate; hooks.onPopulate = null; await h(); } // after send()'s checks, before it records
        return { ...tx, gasLimit: 80000n, maxFeePerGas: 2n, maxPriorityFeePerGas: 1n, type: 2 };
      },
      signTransaction: tx => payoutEvm.signTransaction(tx),
    },
    solana: payoutSol,
  });
  const reset = async () => {
    await db.query('DELETE FROM referral_withdrawals');
    await db.query('DELETE FROM monitor_alerts');
    chains.clear(); resetSol();
    hooks.onPopulate = null;
    prices.usdPrice = async () => 150;
    evm = evmFake; sol = solFake;
  };

  const admin = await ins(ADMIN);
  const freshAdmin = () => siwe.issueToken(admin, { signer: ADMIN });

  /* ───────────────────────────── findings: each passes while the issue exists ───────────────────────────── */

  await t.test('RR2-B1 (High) "never landed" is accepted for an EVM payout whose nonce is still open: the signed transfer stays valid, lands later, and the amount is paid twice', async () => {
    await reset();
    const p = await pair({ solana: true }); await earn(p, 30);
    const a = await withdrawEvm(p, 30); // $30 USDC on Base
    await payouts.tick();
    const ra = await wd(a.id);
    assert.strictEqual(ra.status, 'sending');
    // The base fee jumps over the payout's max fee: nodes evict it and refuse it again. Whoever watched the mempool
    // (the recipient, here) kept the signed transaction.
    const kept = C('base').seen.get(ra.tx_hash);
    assert.ok(kept);
    C('base').pool.delete(Number(ra.nonce)); C('base').drop.add(Number(ra.nonce));
    for (let i = 0; i < 3; i++) await payouts.tick();
    await backdateSent(a.id, 31); await payouts.tick();
    assert.ok((await wd(a.id)).stuck_at, 'stuck: the owners are alerted');
    // What the server could check, and doesn't: the wallet's mined count hasn't passed this nonce, so the transfer can
    // still be mined; nothing but this payout can use the nonce (the payout key signs only payouts).
    assert.ok(BigInt(await evmFake('base', 'eth_getTransactionCount', [FROM, 'latest'])) <= BigInt(ra.nonce));
    const marked = await call('POST', `/v1/admin/referrals/withdrawals/${a.id}/never-landed`, freshAdmin(), { reason: 'basescan: transaction not found' });
    assert.strictEqual(marked.status, 200, 'accepted: "Only if the explorer shows it never landed" (an explorer shows only "not found")');
    assert.strictEqual((await referrals.balance(p.R.id)).withdrawable, 30, 'its $30 is available again');
    // The user withdraws the $30 again, in SOL: paid.
    const s = await askSol(p, 30);
    await payouts.tick(); await payouts.tick();
    assert.strictEqual((await wd(s.id)).status, 'sent');
    // Fees fall; the kept transaction is broadcast again (by the recipient, or any node that still had it) and mines.
    C('base').drop.clear();
    await evmFake('base', 'eth_sendRawTransaction', [kept]);
    mine('base');
    assert.strictEqual(minedTo('base', p.R.wallet).length, 1, 'the "never landed" USDC transfer paid $30');
    assert.strictEqual(solPaidTo(p.s.address).length, 1, 'and the SOL payout paid $30');
    await payouts.tick();
    assert.strictEqual((await wd(a.id)).status, 'failed', 'the books never learn it landed: nothing looks at a failed payout again');
    const b = await referrals.balance(p.R.id);
    assert.deepStrictEqual([b.earned, b.withdrawn, b.withdrawable], [30, 30, 0], '$60 left the floats for $30 earned; the books say $30');
  });

  await t.test('RR2-B1 (High, same cause) "never landed" doesn\'t look at the chain at the click: a payout mined after it was marked stuck, and not yet seen by the tick, is failed and paid again', async () => {
    await reset();
    const p = await pair(); await earn(p, 30);
    const a = await withdrawEvm(p, 30);
    await payouts.tick();
    C('base').receiptLag = true; // the node answering receipts lags
    mine('base');
    await backdateSent(a.id, 31); await payouts.tick();
    assert.ok((await wd(a.id)).stuck_at);
    C('base').receiptLag = false; // it caught up: the receipt is there, status 1 ...
    const ra = await wd(a.id);
    assert.strictEqual((await evmFake('base', 'eth_getTransactionReceipt', [ra.tx_hash])).status, '0x1');
    // ... and the owner, who looked at the explorer a minute ago, clicks before the next tick.
    const marked = await call('POST', `/v1/admin/referrals/withdrawals/${a.id}/never-landed`, freshAdmin(), { reason: 'not on basescan' });
    assert.strictEqual(marked.status, 200);
    await payouts.tick();
    assert.strictEqual((await wd(a.id)).status, 'failed', 'a paid payout, failed for good');
    assert.strictEqual((await referrals.balance(p.R.id)).withdrawable, 30);
    const again = await withdrawEvm(p, 30);
    await payouts.tick(); mine('base'); await payouts.tick();
    assert.strictEqual((await wd(again.id)).status, 'sent');
    assert.strictEqual(minedTo('base', p.R.wallet).length, 2, '$60 paid for $30 earned');
  });

  await t.test('RR2-B2 (Medium) a payout marked never landed with payouts behind it leaves a nonce gap: the next is signed past it and every payout on that chain waits forever; marking those never landed too lets them land, paid twice', async () => {
    await reset();
    const [p1, p2, p3, p4] = [await pair(), await pair(), await pair(), await pair()];
    for (const p of [p1, p2, p3, p4]) await earn(p, 30);
    const a = await withdrawEvm(p1, 30);
    const b = await withdrawEvm(p2, 30);
    C('base').drop.add(0); // A's broadcasts are refused (its fee is under the base fee); B is accepted, queued behind it
    await payouts.tick();
    const [ra, rb] = [await wd(a.id), await wd(b.id)];
    assert.deepStrictEqual([ra.status, Number(ra.nonce), rb.status, Number(rb.nonce)], ['sending', 0, 'sending', 1], 'the job signs B behind a payout that isn\'t in any mempool');
    await backdateSent(a.id, 31); await backdateSent(b.id, 31); await payouts.tick();
    assert.ok((await wd(a.id)).stuck_at && (await wd(b.id)).stuck_at);
    // A really is in no mempool: the owner marks it never landed.
    assert.strictEqual((await call('POST', `/v1/admin/referrals/withdrawals/${a.id}/never-landed`, freshAdmin(), { reason: 'not found anywhere' })).status, 200);
    // The next payout's nonce is past B's, though nothing holds nonce 0 but A's own (failed) transaction.
    const c = await withdrawEvm(p3, 30);
    await payouts.tick();
    assert.deepStrictEqual([Number((await wd(c.id)).nonce), C('base').minedCount], [2, 0]);
    C('base').drop.clear(); // fees are normal again: still nothing can mine
    for (let i = 0; i < 5; i++) { await payouts.tick(); mine('base'); }
    assert.strictEqual(C('base').minedCount, 0, 'wedged: B and C wait on nonce 0, which no payout will ever fill');
    assert.deepStrictEqual([(await wd(b.id)).status, (await wd(c.id)).status], ['sending', 'sending']);
    // The way out the panel offers: mark B and C never landed too (explorers don't list a transaction queued behind a gap).
    await backdateSent(c.id, 31); await payouts.tick();
    for (const id of [b.id, c.id]) assert.strictEqual((await call('POST', `/v1/admin/referrals/withdrawals/${id}/never-landed`, freshAdmin(), { reason: 'stuck behind a gap' })).status, 200);
    const d = await withdrawEvm(p4, 30);
    await payouts.tick();
    assert.strictEqual(Number((await wd(d.id)).nonce), 0, 'D fills the gap ...');
    mine('base');
    assert.strictEqual(C('base').minedCount, 3, '... and B and C, still in the nodes\' queues, mine behind it');
    assert.strictEqual(minedTo('base', p2.R.wallet).length, 1);
    assert.strictEqual(minedTo('base', p3.R.wallet).length, 1);
    assert.deepStrictEqual([(await wd(b.id)).status, (await wd(c.id)).status], ['failed', 'failed']);
    assert.deepStrictEqual([(await referrals.balance(p2.R.id)).withdrawable, (await referrals.balance(p3.R.id)).withdrawable], [30, 30], 'paid, and withdrawable again');
  });

  await t.test('RR2-B3 (Low) a session without `sw` (the format issued before it) becomes an admin session on a no-op re-link: issueToken defaults the signer to the account\'s EVM wallet', async () => {
    await reset();
    // RR-B3's setup: the attacker's Solana wallet is linked to the admin's account. Its session, signed a few minutes
    // ago in the format from before `sw` (sat, no sw), is not an admin's.
    const S = solKey();
    await db.query('UPDATE accounts SET solana_wallet = $2, solana_linked_at = now() WHERE id = $1', [admin.id, S.address]);
    try {
      const legacy = jwt.sign({ sub: String(admin.id), wallet: ADMIN, sol: S.address, sat: now() - 120 }, 'test-secret', { expiresIn: '7d' });
      assert.strictEqual((await call('GET', '/v1/admin/referrals', legacy)).status, 403);
      // It "links" its own, already linked, wallet: nothing changes, but the session is re-issued ...
      const n = await call('POST', '/v1/auth/link/nonce', legacy, { address: S.address, kind: 'solana' });
      const v = await call('POST', '/v1/auth/link/verify', legacy, { challenge_id: n.body.challenge_id, signature: S.sign(n.body.message) });
      assert.deepStrictEqual([v.status, v.body.already_linked], [200, true]);
      const claims = jwt.decode(v.body.token);
      assert.strictEqual(claims.sw, ADMIN, '... naming the admin\'s wallet as its signer');
      const change = await call('PUT', '/v1/admin/referrals/limits', v.body.token, { review_usd: 9999999, reason: 'raised' });
      assert.strictEqual(change.status, 200, 'an admin change from a wallet that never signed as the admin');
      assert.strictEqual(referrals.limits().review_usd, 9999999);
    } finally {
      await settings.set('referrals', null, { wallet: ADMIN, action: 'test_cleanup', reason: 'test cleanup' });
      await db.query('UPDATE accounts SET solana_wallet = NULL WHERE id = $1', [admin.id]);
    }
  });

  await t.test('RR2-B4 (Low) blocking one of an account\'s wallets blocks its sign-in, but its queued payout to the other wallet is still sent', async () => {
    await reset();
    const p = await pair({ solana: true }); await earn(p, 30);
    const s = await askSol(p, 30);
    assert.strictEqual(s.status, 'queued');
    await accounts.setBlocked(p.R.wallet, true, { wallet: ADMIN, reason: 'the account\'s EVM wallet received stolen funds' });
    try {
      const ch = await siwe.createChallenge({ address: p.s.address, kind: 'solana' });
      await assert.rejects(siwe.verifyChallenge({ challengeId: ch.challenge_id, signature: p.s.sign(ch.message) }), /can't sign in/, 'the account is blocked, by either wallet');
      await payouts.tick();
      const row = await wd(s.id);
      assert.strictEqual(row.status, 'sending', 'not held: only the destination\'s own block is checked');
      assert.strictEqual(solPaidTo(p.s.address).length, 1);
    } finally {
      await accounts.setBlocked(p.R.wallet, false, { wallet: ADMIN, reason: 'test cleanup' });
    }
  });

  await t.test('RR2-B5 (Low) the job confirms only the 50 oldest payouts on their way: once 50 are stuck (never failed by themselves now), no later payout is ever confirmed', async () => {
    await reset();
    const owner = await pair();
    C('bsc').reject = 'max fee per gas less than block base fee';
    const token = payouts.ASSETS.usdt_bsc.token;
    for (let i = 0; i < 50; i++) {
      const raw = await payoutEvm.signTransaction({ to: token, data: ERC20.encodeFunctionData('transfer', [owner.R.wallet, 1n]), nonce: i, chainId: 56, gasLimit: 80000n, maxFeePerGas: 2n, maxPriorityFeePerGas: 1n, type: 2 });
      await db.query(
        `INSERT INTO referral_withdrawals (account_id, asset, to_address, amount_usd, message, status, from_address, tx_hash, raw_tx, nonce, amount_raw, price_usd, sent_at, stuck_at)
         VALUES ($1, 'usdt_bsc', $2, 1, 'x', 'sending', $3, $4, $5, $6, 1, 1, now() - interval '2 hours', now() - interval '1 hour')`,
        [owner.R.id, owner.R.wallet, FROM, ethers.keccak256(raw), raw, i]);
    }
    const p = await pair(); await earn(p, 30);
    const q = await withdrawEvm(p, 30);
    await payouts.tick();
    const rq = await wd(q.id);
    assert.strictEqual(rq.status, 'sending');
    mine('base');
    assert.strictEqual((await evmFake('base', 'eth_getTransactionReceipt', [rq.tx_hash])).status, '0x1', 'mined and paid');
    for (let i = 0; i < 3; i++) await payouts.tick();
    assert.strictEqual((await wd(q.id)).status, 'sending', 'never confirmed: still "sent, confirming", counted against the float and the gas');
    assert.strictEqual((await referrals.balance(p.R.id)).pending, 30);
  });

  await t.test('RR2-B6 (Low) an ADMIN_WALLETS Solana address: admin rights work, but its changes are attributed to the token\'s EVM wallet (null: the log refuses it, after a referral change is already made) and owner alerts never reach it', async () => {
    await reset();
    const SA = solKey();
    env.adminWallets.push(SA.address.toLowerCase());
    try {
      const n = await call('POST', '/v1/auth/nonce', null, { address: SA.address, kind: 'solana' });
      const v = await call('POST', '/v1/auth/verify', null, { challenge_id: n.body.challenge_id, signature: SA.sign(n.body.message) });
      assert.strictEqual(v.status, 200);
      const tok = v.body.token; const saId = v.body.account.id;
      assert.strictEqual((await call('GET', '/v1/admin/referrals', tok)).status, 200, 'an admin');
      // A stuck payout: the owners' alert goes only to accounts whose EVM wallet is an admin wallet.
      const p = await pair(); await earn(p, 30);
      const q = await withdrawEvm(p, 30);
      C('base').drop.add(0);
      await payouts.tick();
      await backdateSent(q.id, 31); await payouts.tick();
      assert.ok((await wd(q.id)).stuck_at);
      const alerts = async id => Number((await db.query(`SELECT COUNT(*) AS n FROM monitor_alerts WHERE account_id = $1 AND kind = 'referral_payouts'`, [id])).rows[0].n);
      assert.deepStrictEqual([await alerts(admin.id), await alerts(saId)], [1, 0], 'the Solana admin is never told');
      // It marks the payout never landed: the change is made, then logging it fails (who(req) is the token's EVM wallet).
      const r = await call('POST', `/v1/admin/referrals/withdrawals/${q.id}/never-landed`, tok, { reason: 'solscan-style check' });
      assert.strictEqual(r.status, 500);
      assert.strictEqual((await wd(q.id)).status, 'failed', 'made, though the answer was an error');
      const { rows: logged } = await db.query('SELECT 1 FROM admin_log WHERE key = $1', [`referral_withdrawals:${q.id}`]);
      assert.strictEqual(logged.length, 0, 'and not in the admin log');
      // A setting change (logged in the same transaction) simply fails.
      assert.strictEqual((await call('PUT', '/v1/admin/referrals/limits', tok, { review_usd: 600, reason: 'test' })).status, 500);
    } finally {
      env.adminWallets.splice(env.adminWallets.indexOf(SA.address.toLowerCase()), 1);
    }
  });

  await t.test('RR2-B7 (Info) the payout job\'s "waiting" notes have no status condition: a withdrawal cancelled while send() runs reads "waiting for the payout wallet to be topped up"', async () => {
    await reset();
    const p = await pair(); await earn(p, 30);
    const q = await withdrawEvm(p, 30);
    C('base').gas = 1n; // the gas check, after populateTransaction, fails
    hooks.onPopulate = () => referrals.cancelWithdrawal(p.R, q.id);
    await payouts.tick();
    const row = await wd(q.id);
    assert.deepStrictEqual([row.status, row.raw_tx], ['cancelled', null], 'not sent (the safe part)');
    assert.match(row.status_detail, /topped up \(gas\)/, 'but its detail is the job\'s, not "cancelled by you"');
    assert.ok(row.next_try_at);
  });

  await t.test('RR2-B8 (Low, pre-existing) a SOL payout\'s amount comes from one price quote with no sanity check: a quote 100x low sends 100x the SOL, up to the float', async () => {
    await reset();
    const p = await pair({ solana: true }); await earn(p, 30);
    prices.usdPrice = async () => 1.5; // DefiLlama's answer, wrong (stale, a glitch): SOL is $150
    const s = await askSol(p, 30);
    await payouts.tick();
    const row = await wd(s.id);
    assert.strictEqual(row.status, 'sending');
    assert.strictEqual(BigInt(row.amount_raw), 20n * 10n ** 9n);
    assert.strictEqual(solPaidTo(p.s.address)[0].lamports, 20n * 10n ** 9n, '20 SOL (about $3,000) for a $30 withdrawal');
  });

  /* ───────────────────────────── variants that held ───────────────────────────── */

  await t.test('(held) cancel racing send(): cancelled after send()\'s checks and while it signs, the payout is neither recorded nor broadcast, and the amount is paid once', async () => {
    await reset();
    const p = await pair(); await earn(p, 30);
    const q = await withdrawEvm(p, 30);
    let again = null;
    hooks.onPopulate = async () => {
      await referrals.cancelWithdrawal(p.R, q.id);
      const pr = await referrals.prepareWithdrawal(p.R, { asset: 'usdc_base', amount_usd: 30 });
      again = await referrals.confirmWithdrawal(p.R, pr.id, await p.w.signMessage(pr.message));
    };
    await payouts.tick();
    const rq = await wd(q.id);
    assert.deepStrictEqual([rq.status, rq.raw_tx, C('base').pool.size], ['cancelled', null, 0]);
    assert.strictEqual(again.status, 'queued');
    await payouts.tick(); mine('base'); await payouts.tick();
    assert.strictEqual((await wd(again.id)).status, 'sent');
    assert.strictEqual(minedTo('base', p.R.wallet).length, 1);
    assert.strictEqual((await referrals.balance(p.R.id)).withdrawable, 0);
    // Once sending, it can't be cancelled.
    const p2 = await pair(); await earn(p2, 30);
    const q2 = await withdrawEvm(p2, 30);
    await payouts.tick();
    await assert.rejects(referrals.cancelWithdrawal(p2.R, q2.id), /can't be stopped/);
  });

  await t.test('(held) never landed: only a stuck payout, only by a fresh admin, never by GET; one the tick confirmed first can\'t be marked', async () => {
    await reset();
    const p = await pair(); await earn(p, 30);
    const q = await withdrawEvm(p, 30);
    await payouts.tick();
    C('base').receiptLag = true; mine('base');
    await backdateSent(q.id, 31); await payouts.tick();
    assert.ok((await wd(q.id)).stuck_at);
    const path = `/v1/admin/referrals/withdrawals/${q.id}/never-landed`;
    assert.strictEqual((await call('GET', path, freshAdmin())).status, 404);
    assert.strictEqual((await call('POST', path, siwe.issueToken(p.R, { signer: p.R.wallet }), { reason: 'x'.repeat(5) })).status, 403);
    assert.strictEqual((await call('POST', path, siwe.issueToken(admin, { signer: ADMIN, signedAt: now() - 16 * 60 }), { reason: 'x'.repeat(5) })).status, 401);
    C('base').receiptLag = false; await payouts.tick();
    assert.strictEqual((await wd(q.id)).status, 'sent');
    assert.strictEqual((await call('POST', path, freshAdmin(), { reason: 'checked' })).status, 409);
  });

  await t.test('(held) admin routes: requireAdmin only on GET routes, every other route under any admin path needs a fresh admin signature, router.all only on /mcp, no router mounted under a path', async () => {
    const app = require('../src/app').createApp();
    const routes = [];
    const mounts = [];
    const walk = stack => {
      for (const layer of stack || []) {
        if (layer.route) routes.push(layer.route);
        else if (layer.handle?.stack) { mounts.push(layer); walk(layer.handle.stack); }
      }
    };
    walk(app._router.stack);
    assert.ok(mounts.every(l => l.regexp.fast_slash), 'every router is mounted at / (so route paths are full paths)');
    const names = r => r.stack.map(l => l.name);
    const gated = routes.filter(r => names(r).some(n => n === 'requireAdmin' || n === 'requireFreshAdmin'));
    assert.ok(gated.length > 40, `found ${gated.length} admin routes`);
    assert.deepStrictEqual(routes.filter(r => r.methods._all).map(r => r.path), ['/mcp'], 'router.all only for /mcp (no admin tool there: it passes only the account id)');
    assert.deepStrictEqual(gated.filter(r => !/^\/v1\/admin\//.test(r.path)).map(r => r.path), [], 'admin gates only on /v1/admin');
    assert.deepStrictEqual(gated.filter(r => names(r).includes('requireAdmin') && Object.keys(r.methods).some(m => m !== 'get' && m !== 'head')).map(r => r.path), [], 'requireAdmin only on reads');
    const writes = routes.filter(r => /admin/i.test(String(r.path)) && Object.keys(r.methods).some(m => m !== 'get' && m !== 'head'));
    assert.deepStrictEqual(writes.filter(r => !names(r).includes('requireFreshAdmin')).map(r => r.path), []);
  });

  await t.test('(held) `sw`: set to the wallet that signed (EVM in lower case, any case accepted), kept by a re-link, refused on scoped tokens', async () => {
    await reset();
    const n = await siwe.createChallenge({ address: ethers.getAddress(ADMIN), kind: 'evm' });
    assert.ok(n.message.includes(ethers.getAddress(ADMIN)));
    assert.strictEqual(isAdmin({ sw: ADMIN.toUpperCase().replace('0X', '0x') }), true, 'case doesn\'t matter for an EVM signer');
    assert.strictEqual(isAdmin({ sw: ADMIN, scope: 'extension' }), false);
    assert.strictEqual(isAdmin({ sw: ADMIN, scope: 'telegram' }), false);
    assert.strictEqual(isAdmin({ wallet: ADMIN }), false, 'no sw: no admin');
    // The attacker's own Solana wallet, linked to the admin's account, signed in now (sw is its own): re-linking it
    // keeps sw, and the link can't name the admin's EVM wallet without its signature.
    const S = solKey();
    await db.query('UPDATE accounts SET solana_wallet = $2, solana_linked_at = now() WHERE id = $1', [admin.id, S.address]);
    try {
      const ch = await call('POST', '/v1/auth/nonce', null, { address: S.address, kind: 'solana' });
      const v = await call('POST', '/v1/auth/verify', null, { challenge_id: ch.body.challenge_id, signature: S.sign(ch.body.message) });
      assert.strictEqual(jwt.decode(v.body.token).sw, S.address);
      const ln = await call('POST', '/v1/auth/link/nonce', v.body.token, { address: S.address, kind: 'solana' });
      const lv = await call('POST', '/v1/auth/link/verify', v.body.token, { challenge_id: ln.body.challenge_id, signature: S.sign(ln.body.message) });
      assert.strictEqual(jwt.decode(lv.body.token).sw, S.address);
      assert.strictEqual((await call('GET', '/v1/admin/referrals', lv.body.token)).status, 403);
      const le = await call('POST', '/v1/auth/link/nonce', v.body.token, { address: ADMIN, kind: 'evm' });
      const forged = await ethers.Wallet.createRandom().signMessage(le.body.message);
      assert.strictEqual((await call('POST', '/v1/auth/link/verify', v.body.token, { challenge_id: le.body.challenge_id, signature: forged })).status, 401);
      const ext = jwt.sign({ sub: String(admin.id), wallet: ADMIN, scope: 'extension', jti: crypto.randomUUID(), sat: now(), sw: ADMIN }, 'test-secret', { expiresIn: '1h' });
      assert.ok([401, 403].includes((await call('PUT', '/v1/admin/referrals/limits', ext, { review_usd: 600, reason: 'x' })).status));
      const tg = jwt.sign({ sub: String(admin.id), wallet: ADMIN, scope: 'telegram', tg: 1, sat: now(), sw: ADMIN }, 'test-secret', { expiresIn: '1h' });
      assert.ok([401, 403].includes((await call('PUT', '/v1/admin/referrals/limits', tg, { review_usd: 600, reason: 'x' })).status));
    } finally {
      await db.query('UPDATE accounts SET solana_wallet = NULL WHERE id = $1', [admin.id]);
    }
  });

  await t.test('(held) the float on Solana: payouts on their way count against it (sol has no chain field); amount_raw sums as integers', async () => {
    await reset();
    const p = await pair({ solana: true }); await earn(p, 60);
    solChain.balance = 2n * 10n ** 8n + 2n * 5000n + 890880n + 1000n; // covers one $30 payout (0.2 SOL at $150) and fees
    const s1 = await askSol(p, 30); const s2 = await askSol(p, 30);
    await payouts.tick();
    const [r1, r2] = [await wd(s1.id), await wd(s2.id)];
    assert.deepStrictEqual([r1.status, r2.status], ['sending', 'queued']);
    assert.match(r2.status_detail, /topped up/);
  });

  await t.test('(held) destination re-check: EVM compared in any case, the same wallet re-linked still paid, a different Solana wallet held', async () => {
    await reset();
    const p = await pair({ solana: true }); await earn(p, 60);
    const q = await withdrawEvm(p, 30);
    await db.query('UPDATE accounts SET wallet = $2 WHERE id = $1', [p.R.id, ethers.getAddress(p.R.wallet)]); // a checksummed copy
    await payouts.tick();
    assert.strictEqual((await wd(q.id)).status, 'sending');
    await db.query('UPDATE accounts SET wallet = $2 WHERE id = $1', [p.R.id, p.R.wallet]);
    const s = await askSol(p, 30);
    // The user unlinks and re-links the same Solana wallet (signed by it): still theirs, so still paid.
    const tok = siwe.issueToken({ ...p.R, solana_wallet: p.s.address }, { signer: p.R.wallet });
    assert.strictEqual((await call('POST', '/v1/auth/unlink', tok, { kind: 'solana' })).status, 200);
    const ln = await call('POST', '/v1/auth/link/nonce', tok, { address: p.s.address, kind: 'solana' });
    assert.strictEqual((await call('POST', '/v1/auth/link/verify', tok, { challenge_id: ln.body.challenge_id, signature: p.s.sign(ln.body.message) })).status, 200);
    await payouts.tick();
    assert.strictEqual((await wd(s.id)).status, 'sending');
    // Another Solana wallet in its place: held.
    const p2 = await pair({ solana: true }); await earn(p2, 30);
    const s2 = await askSol(p2, 30);
    await db.query('UPDATE accounts SET solana_wallet = $2 WHERE id = $1', [p2.R.id, solKey().address]);
    await payouts.tick();
    assert.strictEqual((await wd(s2.id)).status, 'review');
  });

  await t.test('(held) nonces: a mined count ahead of every payout (the owner\'s own transaction) is used, and payouts after a restart continue past the recorded ones', async () => {
    await reset();
    C('base').minedCount = 5; // five transactions the owner sent from the payout wallet
    const p = await pair(); await earn(p, 60);
    const q1 = await withdrawEvm(p, 30);
    await payouts.tick();
    assert.strictEqual(Number((await wd(q1.id)).nonce), 5);
    payouts._reset(); // a restart: nothing kept in memory
    payouts.setSigners({
      evm: { provider: {}, getAddress: async () => payoutEvm.address, populateTransaction: async tx => ({ ...tx, gasLimit: 80000n, maxFeePerGas: 2n, maxPriorityFeePerGas: 1n, type: 2 }), signTransaction: tx => payoutEvm.signTransaction(tx) },
      solana: payoutSol,
    });
    const q2 = await withdrawEvm(p, 30);
    await payouts.tick();
    assert.strictEqual(Number((await wd(q2.id)).nonce), 6);
    mine('base'); await payouts.tick();
    assert.deepStrictEqual([(await wd(q1.id)).status, (await wd(q2.id)).status], ['sent', 'sent']);
  });
});
