/**
 * Second re-review of the referral payout and sign-in fixes (RR-B1 to RR-B10: auth/siwe.js, middleware/auth.js,
 * routes/index.js, routes/admin.js, rewards/payouts.js, rewards/referrals.js, migrations 061 and 063): each "RR2-B"
 * finding's proof, turned into a regression test that asserts the fix ("fixed" in its title, Speed up included), and the
 * variants that held ("(held)").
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
Object.assign(process.env, { JWT_SECRET: 'test-secret', DATABASE_URL: DB || '', ADMIN_WALLETS: ADMIN, RPC_URLS_BASE: 'http://rpc.test', RPC_URLS_BSC: 'http://rpc.test', RPC_URLS_ETHEREUM: 'http://rpc.test', RPC_URLS_SOLANA: 'http://rpc.test' });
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
  prices.coinbasePrice = async () => 150; // the second price source (rewards/payouts.js checks the two agree)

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
    if (!chains.has(name)) chains.set(name, { mined: new Map(), pool: new Map(), minedCount: 0, float: null, gas: 10n ** 18n, drop: new Set(), reject: null, receiptLag: false, seen: new Map(), others: new Map() });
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
      if (c.others.has(params[0])) return { status: '0x1' };
      const m = c.mined.get(params[0]);
      return m ? { status: m.status } : null;
    }
    if (method === 'eth_getTransactionCount') return ethers.toBeHex(c.minedCount);
    if (method === 'eth_blockNumber') return ethers.toBeHex(c.minedCount + 100);
    if (method === 'eth_getTransactionByHash') return c.others.get(params[0]) || null;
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
    if (method === 'getLatestBlockhash') return { context: { slot: 5000 }, value: { blockhash: b58encode(crypto.randomBytes(32)), lastValidBlockHeight: solChain.height + 150 } };
    if (method === 'sendTransaction') {
      const wire = Buffer.from(params[0], 'base64'); const msg = wire.subarray(65);
      if (!solChain.drop) solChain.landed.set(b58encode(wire.subarray(1, 65)), { to: b58encode(msg.subarray(36, 68)), lamports: msg.readBigUInt64LE(msg.length - 8) });
      return 'ok';
    }
    if (method === 'getSignatureStatuses') return { value: [solChain.landed.has(params[0][0]) ? { confirmationStatus: 'finalized', err: null } : null] };
    if (method === 'minimumLedgerSlot') return 0; // its ledger reaches back past every payout here
    if (method === 'getBlockHeight') return solChain.height;
    if (method === 'getSignaturesForAddress') return [...[...solChain.landed.keys()].map(signature => ({ signature, blockTime: Math.floor(Date.now() / 1000) })), { signature: 'older', blockTime: 1 }];
    if (method === 'getTransaction') return solChain.landed.has(params[0]) ? { meta: { err: null } } : null;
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
    prices.coinbasePrice = async () => 150;
    evm = evmFake; sol = solFake;
  };

  const admin = await ins(ADMIN);
  const freshAdmin = () => siwe.issueToken(admin, { signer: ADMIN });
  /** Another transaction from the payout wallet used `nonce` (the owner's own send, say): its hash, as an explorer shows it. */
  const usedBy = (name, nonce) => { const h = ethers.hexlify(crypto.randomBytes(32)); C(name).others.set(h, { from: FROM, nonce: ethers.toQuantity(nonce) }); C(name).minedCount = Math.max(C(name).minedCount, nonce + 1); return h; };

  /* ───────────────────────────── findings, each turned into a regression test ───────────────────────────── */

  await t.test('RR2-B1 (High, fixed) "never landed" is refused while an EVM payout\'s nonce is open; Speed up re-signs the same transfer at the same nonce with a higher fee, and it is paid once', async () => {
    await reset();
    const p = await pair({ solana: true }); await earn(p, 30);
    const a = await withdrawEvm(p, 30); // $30 USDC on Base
    await payouts.tick();
    const ra = await wd(a.id);
    // The base fee jumps over the payout's max fee: nodes evict it and refuse it again. The recipient kept it.
    const kept = C('base').seen.get(ra.tx_hash);
    C('base').pool.delete(Number(ra.nonce)); C('base').drop.add(Number(ra.nonce));
    for (let i = 0; i < 3; i++) await payouts.tick();
    await backdateSent(a.id, 31); await payouts.tick();
    assert.ok((await wd(a.id)).stuck_at, 'stuck: the owners are alerted');
    // "Never landed" is refused: its nonce is still open, so it can still be mined.
    const marked = await call('POST', `/v1/admin/referrals/withdrawals/${a.id}/never-landed`, freshAdmin(), { reason: 'basescan: transaction not found' });
    assert.strictEqual(marked.status, 409);
    assert.match(marked.body.message, /nonce \(0\) is still open/);
    assert.strictEqual((await referrals.balance(p.R.id)).withdrawable, 0, 'nothing is available again');
    // Speed up: the trade service re-signs the same transfer at the same nonce, with a higher fee.
    const sped = await call('POST', `/v1/admin/referrals/withdrawals/${a.id}/speed-up`, freshAdmin(), { reason: 'base fee rose' });
    assert.strictEqual(sped.status, 200, JSON.stringify(sped.body));
    C('base').drop.clear(); // the higher fee is accepted
    await payouts.tick();
    const rb = await wd(a.id);
    const [before, after] = [ethers.Transaction.from(ra.raw_tx), ethers.Transaction.from(rb.raw_tx)];
    assert.deepStrictEqual([after.nonce, after.to, after.data], [before.nonce, before.to, before.data], 'the same transfer, at the same nonce');
    assert.ok(after.maxFeePerGas > before.maxFeePerGas, 'with a higher fee');
    assert.deepStrictEqual(rb.prior_hashes, [ra.tx_hash]);
    assert.strictEqual(rb.stuck_at, null);
    mine('base'); await payouts.tick();
    assert.strictEqual((await wd(a.id)).status, 'sent');
    // The kept original can never be mined now: its nonce is used.
    await assert.rejects(evmFake('base', 'eth_sendRawTransaction', [kept]), /nonce too low/);
    assert.strictEqual(minedTo('base', p.R.wallet).length, 1, 'paid once');
    const b = await referrals.balance(p.R.id);
    assert.deepStrictEqual([b.withdrawn, b.withdrawable], [30, 0]);
    // A Solana payout can't be sped up (a re-signed transfer would be a second one).
    await earn(p, 10);
    solChain.drop = true;
    const s = await askSol(p, 10);
    await payouts.tick();
    await backdateSent(s.id, 31); await payouts.tick();
    assert.ok((await wd(s.id)).stuck_at);
    await assert.rejects(payouts.requestSpeedUp(s.id, { wallet: ADMIN, reason: 'x' }), /can't be sped up/);
  });

  await t.test('RR2-B1 (High, same cause, fixed) "never landed" checks the chain at the click: a payout mined after it was marked stuck is refused and confirms as paid', async () => {
    await reset();
    const p = await pair(); await earn(p, 30);
    const a = await withdrawEvm(p, 30);
    await payouts.tick();
    C('base').receiptLag = true;
    mine('base');
    await backdateSent(a.id, 31); await payouts.tick();
    assert.ok((await wd(a.id)).stuck_at);
    C('base').receiptLag = false;
    const marked = await call('POST', `/v1/admin/referrals/withdrawals/${a.id}/never-landed`, freshAdmin(), { reason: 'not on basescan' });
    assert.strictEqual(marked.status, 409);
    assert.match(marked.body.message, /has a receipt/);
    await payouts.tick();
    assert.strictEqual((await wd(a.id)).status, 'sent');
    assert.strictEqual((await referrals.balance(p.R.id)).withdrawable, 0);
    // Marked only once its nonce is used by another transaction (the owner's own send from the payout wallet, say).
    const p2 = await pair(); await earn(p2, 30);
    const c = await withdrawEvm(p2, 30);
    C('base').drop.add(1);
    await payouts.tick();
    await backdateSent(c.id, 31); await payouts.tick();
    const other = usedBy('base', 1); // nonce 1 used by something else
    assert.strictEqual((await call('POST', `/v1/admin/referrals/withdrawals/${c.id}/never-landed`, freshAdmin(), { reason: 'basescan' })).status, 409, 'without naming the transaction that used it');
    const ok = await call('POST', `/v1/admin/referrals/withdrawals/${c.id}/never-landed`, freshAdmin(), { reason: 'basescan: nonce 1 is another transaction', replaced_by: other });
    assert.strictEqual(ok.status, 200, JSON.stringify(ok.body));
    assert.strictEqual((await referrals.balance(p2.R.id)).withdrawable, 30);
  });

  await t.test('RR2-B2 (Medium, fixed) a stuck payout holds new payouts on its chain: none is signed behind it, so no gap or double pay; Speed up clears it and the queue goes on', async () => {
    await reset();
    const [p1, p2, p3] = [await pair(), await pair(), await pair()];
    for (const p of [p1, p2, p3]) await earn(p, 30);
    const a = await withdrawEvm(p1, 30);
    const b = await withdrawEvm(p2, 30);
    C('base').drop.add(0); // A's broadcasts are refused; B is accepted behind it
    await payouts.tick();
    await backdateSent(a.id, 31); await backdateSent(b.id, 31); await payouts.tick();
    assert.ok((await wd(a.id)).stuck_at && (await wd(b.id)).stuck_at);
    assert.strictEqual((await call('POST', `/v1/admin/referrals/withdrawals/${a.id}/never-landed`, freshAdmin(), { reason: 'not found anywhere' })).status, 409, 'its nonce is open');
    const c = await withdrawEvm(p3, 30);
    await payouts.tick();
    const rc = await wd(c.id);
    assert.deepStrictEqual([rc.status, rc.nonce, rc.raw_tx], ['queued', null, null], 'held: nothing signed behind a stuck payout');
    assert.match(rc.status_detail, /an earlier payout on this chain/);
    // Speed up A: A then B mine, and C goes out next, at nonce 2.
    assert.strictEqual((await call('POST', `/v1/admin/referrals/withdrawals/${a.id}/speed-up`, freshAdmin(), { reason: 'fee' })).status, 200);
    C('base').drop.clear();
    await payouts.tick(); mine('base'); await payouts.tick();
    assert.deepStrictEqual([(await wd(a.id)).status, (await wd(b.id)).status], ['sent', 'sent']);
    await db.query('UPDATE referral_withdrawals SET next_try_at = NULL');
    await payouts.tick(); mine('base'); await payouts.tick();
    const done = await wd(c.id);
    assert.deepStrictEqual([done.status, Number(done.nonce)], ['sent', 2]);
    assert.deepStrictEqual([minedTo('base', p1.R.wallet).length, minedTo('base', p2.R.wallet).length, minedTo('base', p3.R.wallet).length], [1, 1, 1], 'each paid once');
  });

  await t.test('RR2-B3 (Low, fixed) a session without `sw` gets none from a re-link: never an admin session', async () => {
    await reset();
    const S = solKey();
    await db.query('UPDATE accounts SET solana_wallet = $2, solana_linked_at = now() WHERE id = $1', [admin.id, S.address]);
    try {
      const legacy = jwt.sign({ sub: String(admin.id), wallet: ADMIN, sol: S.address, sat: now() - 120 }, 'test-secret', { expiresIn: '7d' });
      const n = await call('POST', '/v1/auth/link/nonce', legacy, { address: S.address, kind: 'solana' });
      const v = await call('POST', '/v1/auth/link/verify', legacy, { challenge_id: n.body.challenge_id, signature: S.sign(n.body.message) });
      assert.deepStrictEqual([v.status, v.body.already_linked], [200, true]);
      assert.strictEqual(jwt.decode(v.body.token).sw, undefined, 'no signer named');
      assert.strictEqual((await call('PUT', '/v1/admin/referrals/limits', v.body.token, { review_usd: 9999999, reason: 'raised' })).status, 403);
      assert.notStrictEqual(referrals.limits().review_usd, 9999999);
    } finally {
      await db.query('UPDATE accounts SET solana_wallet = NULL WHERE id = $1', [admin.id]);
    }
  });

  await t.test('RR2-B4 (Low, fixed) a block on either of an account\'s wallets holds its payouts', async () => {
    await reset();
    const p = await pair({ solana: true }); await earn(p, 30);
    const s = await askSol(p, 30);
    await accounts.setBlocked(p.R.wallet, true, { wallet: ADMIN, reason: 'the account\'s EVM wallet received stolen funds' });
    try {
      await payouts.tick();
      const row = await wd(s.id);
      assert.deepStrictEqual([row.status, row.raw_tx], ['review', null]);
      assert.match(row.status_detail, /blocked/);
      assert.strictEqual(solPaidTo(p.s.address).length, 0);
    } finally {
      await accounts.setBlocked(p.R.wallet, false, { wallet: ADMIN, reason: 'test cleanup' });
    }
  });

  await t.test('RR2-B5 (Low, fixed) every payout on its way is confirmed, however many are stuck', async () => {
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
    const q = await withdrawEvm(p, 30); // on Base: not held by BNB Chain's stuck payouts
    await payouts.tick();
    assert.strictEqual((await wd(q.id)).status, 'sending');
    mine('base');
    await payouts.tick();
    assert.strictEqual((await wd(q.id)).status, 'sent');
    assert.strictEqual((await referrals.balance(p.R.id)).pending, 0);
  });

  await t.test('RR2-B6 (Low, fixed) an ADMIN_WALLETS Solana address: told of stuck payouts, and its changes are logged under its own wallet', async () => {
    await reset();
    const SA = solKey();
    env.adminWallets.push(SA.address.toLowerCase());
    try {
      const n = await call('POST', '/v1/auth/nonce', null, { address: SA.address, kind: 'solana' });
      const v = await call('POST', '/v1/auth/verify', null, { challenge_id: n.body.challenge_id, signature: SA.sign(n.body.message) });
      const tok = v.body.token; const saId = v.body.account.id;
      const p = await pair(); await earn(p, 30);
      const q = await withdrawEvm(p, 30);
      C('base').drop.add(0);
      await payouts.tick();
      await backdateSent(q.id, 31); await payouts.tick();
      const alerts = async id => Number((await db.query(`SELECT COUNT(*) AS n FROM monitor_alerts WHERE account_id = $1 AND kind = 'referral_payouts'`, [id])).rows[0].n);
      assert.deepStrictEqual([await alerts(admin.id), await alerts(saId)], [1, 1], 'both owners are told');
      const other = usedBy('base', 0); // its nonce used by another transaction: it can't land
      const r = await call('POST', `/v1/admin/referrals/withdrawals/${q.id}/never-landed`, tok, { reason: 'checked', replaced_by: other });
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      const { rows: logged } = await db.query('SELECT wallet FROM admin_log WHERE key = $1', [`referral_withdrawals:${q.id}`]);
      assert.deepStrictEqual(logged.map(x => x.wallet), [SA.address]);
      assert.strictEqual((await call('PUT', '/v1/admin/referrals/limits', tok, { review_usd: 600, reason: 'test' })).status, 200);
      await settings.set('referrals', null, { wallet: ADMIN, action: 'test_cleanup', reason: 'test cleanup' });
    } finally {
      env.adminWallets.splice(env.adminWallets.indexOf(SA.address.toLowerCase()), 1);
    }
  });

  await t.test('RR2-B7 (Info, fixed) the job\'s "waiting" notes touch only queued withdrawals: one cancelled while send() runs keeps "cancelled by you"', async () => {
    await reset();
    const p = await pair(); await earn(p, 30);
    const q = await withdrawEvm(p, 30);
    C('base').gas = 1n;
    hooks.onPopulate = () => referrals.cancelWithdrawal(p.R, q.id);
    await payouts.tick();
    const row = await wd(q.id);
    assert.deepStrictEqual([row.status, row.raw_tx, row.status_detail, row.next_try_at], ['cancelled', null, 'cancelled by you', null]);
  });

  await t.test('RR2-B8 (Low, pre-existing, fixed) a SOL payout waits unless DefiLlama and CoinGecko agree within 2%', async () => {
    await reset();
    const p = await pair({ solana: true }); await earn(p, 30);
    prices.usdPrice = async () => 1.5; // DefiLlama's answer, wrong: SOL is $150
    const s = await askSol(p, 30);
    await payouts.tick();
    const row = await wd(s.id);
    assert.deepStrictEqual([row.status, row.raw_tx], ['queued', null]);
    assert.match(row.status_detail, /price sources disagree/);
    assert.strictEqual(solPaidTo(p.s.address).length, 0);
    prices.coinbasePrice = async () => { throw new Error('429'); }; // one source down: waits too
    await db.query('UPDATE referral_withdrawals SET next_try_at = NULL');
    prices.usdPrice = async () => 150;
    await payouts.tick();
    assert.match((await wd(s.id)).status_detail, /both of its sources/);
    prices.coinbasePrice = async () => 151; // within 2%: averaged, $150.50
    await db.query('UPDATE referral_withdrawals SET next_try_at = NULL');
    await payouts.tick();
    const sent = await wd(s.id);
    assert.strictEqual(sent.status, 'sending');
    assert.strictEqual(BigInt(sent.amount_raw), BigInt(Math.floor(30 / 150.5 * 1e9)));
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
