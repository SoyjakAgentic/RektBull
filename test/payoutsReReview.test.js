/**
 * Re-review of the referral payout fixes (F3 to F8: auth/siwe.js, middleware/auth.js, rewards/payouts.js,
 * rewards/referrals.js and the admin routes). Each "RR-B" test PASSES while its finding is open: it shows the
 * behaviour as it is now. Tests titled "(held)" assert behaviour that was tried and found safe.
 *
 * Nothing here touches a real key, network or funds: RPC, prices and the payout signers are replaced, with a small
 * fake EVM chain that tracks nonces, a token float and receipts, as in test/referralsFable.test.js.
 *
 *   TEST_DATABASE_URL=postgres://rb:rb@localhost:5432/rektbull_test node --test test/payoutsReReview.test.js
 */
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const http = require('http');

const DB = process.env.TEST_DATABASE_URL;
const ADMIN = '0x00000000000000000000000000000000000ad417';
Object.assign(process.env, { JWT_SECRET: 'test-secret', DATABASE_URL: DB || '', ADMIN_WALLETS: ADMIN });
// The limits are left at their defaults ($500 a day per account, review over $500, $10,000 a day for everyone).
for (const k of ['REFERRAL_USER_DAILY_USD', 'REFERRAL_REVIEW_USD', 'REFERRAL_PAYOUT_DAILY_USD', 'REFERRAL_FLAG_DAILY_USD']) delete process.env[k];

const { ethers } = require('ethers');
const jwt = require('jsonwebtoken');
const { encode: b58encode } = require('../src/lib/base58');

test('referral payouts: re-review of the F3-F8 fixes', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();

  const rpc = require('../src/providers/rpc');
  let evm = async (chain, method) => { throw new Error(`unexpected RPC ${method}`); };
  let sol = async method => { throw new Error(`unexpected Solana RPC ${method}`); };
  rpc.evmRpc = (...a) => evm(...a);
  rpc.solanaRpc = (...a) => sol(...a);
  require('../src/providers/prices').usdPrice = async () => 150;

  const points = require('../src/rewards/points');
  const referrals = require('../src/rewards/referrals');
  const payouts = require('../src/rewards/payouts');
  const siwe = require('../src/auth/siwe');
  const { fromSeed } = require('../src/trade/solanaExecutor');

  const server = http.createServer(require('../src/app').createApp());
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { server.close(); await db.getPool().end(); });
  const call = async (method, path, token, body) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json().catch(() => null) };
  };

  /* ── helpers (as in test/referralsFable.test.js) ── */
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
  const backdate = id => db.query(`UPDATE referral_withdrawals SET missing_since = now() - interval '3 minutes' WHERE id = $1`, [id]);
  const transferOf = raw => {
    const tx = ethers.Transaction.from(raw);
    const [to, amount] = new ethers.Interface(['function transfer(address,uint256)']).decodeFunctionData('transfer', tx.data);
    return { to: to.toLowerCase(), amount, nonce: tx.nonce, hash: tx.hash };
  };
  const now = () => Math.floor(Date.now() / 1000);

  // A tiny EVM chain: a mempool by nonce, mined transactions with their status, an optional token float (a transfer
  // over it reverts when mined), the payout wallet's gas, and knobs for an RPC that lags or answers oddly.
  const chain = {};
  const resetChain = () => Object.assign(chain, {
    mined: new Map(), pool: new Map(), minedCount: 0, failSends: 0, reject: null, float: null, gas: 10n ** 18n,
    pendingLag: 0, receiptLag: false, receiptStatus: undefined,
  });
  resetChain();
  const pendingNonce = () => { let n = chain.minedCount; while (chain.pool.has(n)) n++; return n; };
  const mine = () => {
    while (chain.pool.has(chain.minedCount)) {
      const raw = chain.pool.get(chain.minedCount); chain.pool.delete(chain.minedCount);
      let status = '0x1';
      if (chain.float !== null) { const { amount } = transferOf(raw); if (amount > chain.float) status = '0x0'; else chain.float -= amount; }
      chain.mined.set(ethers.keccak256(raw), { raw, status }); chain.minedCount++;
    }
  };
  const chainRpc = async (name, method, params) => {
    if (method === 'eth_call') return ethers.toBeHex(chain.float !== null ? chain.float : 10n ** 30n, 32);
    if (method === 'eth_getBalance') return ethers.toBeHex(chain.gas);
    if (method === 'eth_getTransactionReceipt') {
      if (chain.receiptLag) return null;
      const m = chain.mined.get(params[0]);
      return m ? { status: chain.receiptStatus !== undefined ? chain.receiptStatus : m.status } : null;
    }
    if (method === 'eth_getTransactionCount') return ethers.toBeHex(params[1] === 'pending' ? pendingNonce() - chain.pendingLag : chain.minedCount);
    if (method === 'eth_sendRawTransaction') {
      if (chain.failSends > 0) { chain.failSends--; throw new Error('503 from the RPC'); }
      if (chain.reject) throw new Error(chain.reject);
      const n = ethers.Transaction.from(params[0]).nonce;
      if (n < chain.minedCount) throw new Error('nonce too low');
      if (chain.pool.has(n)) { if (chain.pool.get(n) === params[0]) return ethers.keccak256(params[0]); throw new Error('replacement transaction underpriced'); }
      chain.pool.set(n, params[0]);
      return ethers.keccak256(params[0]);
    }
    throw new Error(`unexpected RPC ${method}`);
  };
  const minedTo = addr => [...chain.mined.values()].filter(m => m.status === '0x1' && transferOf(m.raw).to === addr.toLowerCase());

  const payoutEvm = ethers.Wallet.createRandom();
  const payoutSol = fromSeed(crypto.randomBytes(32));
  const hooks = { onPopulate: null };
  payouts.setSigners({
    evm: {
      provider: {}, getAddress: async () => payoutEvm.address,
      populateTransaction: async tx => {
        if (hooks.onPopulate) { const h = hooks.onPopulate; hooks.onPopulate = null; await h(); } // runs after send()'s checks, before it records
        return { ...tx, nonce: tx.nonce ?? pendingNonce(), gasLimit: 80000n, maxFeePerGas: 2n, maxPriorityFeePerGas: 1n, type: 2 };
      },
      signTransaction: tx => payoutEvm.signTransaction(tx),
    },
    solana: payoutSol,
  });
  const reset = async () => {
    await db.query('DELETE FROM referral_withdrawals');
    resetChain();
    hooks.onPopulate = null;
    evm = chainRpc;
    sol = async method => { throw new Error(`unexpected Solana RPC ${method}`); };
  };

  const admin = await ins(ADMIN);

  /* ───────────────────────────── findings: each passes while the issue exists ───────────────────────────── */

  await t.test('RR-B1 (Medium) F5\'s wallet-link alert is never delivered on any channel: it is enqueued from outside the link\'s uncommitted transaction', async () => {
    await reset();
    const victim = await pair();
    // The victim has Telegram alerts on (a verified channel that takes high-severity alerts).
    const { rows: [ch] } = await db.query(`INSERT INTO alert_channels (account_id, kind, target, verified_at) VALUES ($1, 'telegram', '424242', now()) RETURNING id`, [victim.R.id]);
    // A session taken within 15 minutes of the victim's sign-in links the attacker's Solana wallet.
    const stolen = siwe.issueToken(victim.R, { signedAt: now() - 60 });
    const mine = solKey();
    const n = await call('POST', '/v1/auth/link/nonce', stolen, { address: mine.address, kind: 'solana' });
    const linked = await call('POST', '/v1/auth/link/verify', stolen, { challenge_id: n.body.challenge_id, signature: mine.sign(n.body.message) });
    assert.strictEqual(linked.status, 200);
    const { rows: alerts } = await db.query(`SELECT id FROM monitor_alerts WHERE account_id = $1 AND kind = 'wallet_linked'`, [victim.R.id]);
    assert.strictEqual(alerts.length, 1, 'the alert row is written');
    const deliveries = async () => Number((await db.query('SELECT COUNT(*) AS n FROM alert_deliveries WHERE alert_id = $1', [alerts[0].id])).rows[0].n);
    assert.strictEqual(await deliveries(), 0, 'BUG: no delivery was queued, so the Telegram/email/push alert never goes out');
    // The channel would have taken it: the same enqueue, run once the link has committed, queues the delivery.
    assert.strictEqual(await require('../src/alerts/dispatch').enqueue([alerts[0].id]), 1);
    assert.strictEqual(await deliveries(), 1);
    await db.query('DELETE FROM alert_deliveries');
    await db.query('DELETE FROM alert_channels WHERE id = $1', [ch.id]);
  });

  await t.test('RR-B2 (Medium) F3 is incomplete: the admin routes in routes/index.js take an old (stolen) admin session: airdrop programs, and publishing the research digest that is emailed to subscribers', async () => {
    await reset();
    const stale = siwe.issueToken(admin, { signedAt: now() - 2 * 86400 }); // signed two days ago
    // The fresh-signature gate holds on routes/admin.js...
    assert.strictEqual((await call('PUT', '/v1/admin/referrals/limits', stale, { payout_daily_usd: 1e7, reason: 'raised' })).status, 401);
    const { rows: [prog] } = await db.query(
      `INSERT INTO airdrop_programs (slug, name, chain, distributor, token, format, claim_signature, claimed_signature, root_signature, merkle_root, tree_url, official_url, source, active)
       VALUES ('rr-test', 'Test drop', 'base', $1, $1, 'uniswap', 'claim(uint256,address,uint256,bytes32[])', 'isClaimed(uint256)', 'merkleRoot()', $2, 'https://x.test/t.json', 'https://x.test', 'test', false) RETURNING id`,
      ['0x' + '11'.repeat(20), '0x' + '22'.repeat(32)],
    );
    assert.strictEqual((await call('PUT', `/v1/admin/tools/airdrops/${prog.id}`, stale, { active: true, reason: 'turn it on' })).status, 401, 'the admin panel\'s own route asks for a fresh signature');
    // ...but its twin in routes/index.js doesn't: the old session turns the airdrop on.
    const patched = await call('PATCH', `/v1/admin/airdrops/${prog.id}`, stale, { active: true });
    assert.strictEqual(patched.status, 200, 'BUG: an admin change with a two-day-old signature');
    assert.strictEqual((await db.query('SELECT active FROM airdrop_programs WHERE id = $1', [prog.id])).rows[0].active, true);
    // And it publishes a digest with its own text (the newsletter then emails the published digest to subscribers).
    await db.query(`INSERT INTO research_digests (week_start, week_end, facts, draft) VALUES ('2026-11-23', '2026-11-30', '{"items": [], "not_checked": []}', 'the real draft')`);
    const text = 'Urgent: claim your RektBull airdrop at https://rektbull-claim.example before Friday.';
    const pub = await call('POST', '/v1/admin/research/digests/2026-11-23/publish', stale, { text });
    assert.strictEqual(pub.status, 200, 'BUG: published with a two-day-old signature');
    assert.strictEqual((await call('GET', '/v1/research/digests/2026-11-23')).body.text, text);
  });

  await t.test('RR-B3 (Medium) admin rights follow the account, not the admin wallet: a fresh signature from any wallet linked to the admin account passes the admin check, so a 15-minute session links the attacker\'s wallet and the attacker can mint fresh admin sessions at will', async () => {
    await reset();
    const fresh = siwe.issueToken(admin, { signedAt: now() - 60 }); // the owner signed in a minute ago; this token is stolen
    const attacker = solKey();
    const n = await call('POST', '/v1/auth/link/nonce', fresh, { address: attacker.address, kind: 'solana' });
    assert.strictEqual(n.status, 200);
    assert.strictEqual((await call('POST', '/v1/auth/link/verify', fresh, { challenge_id: n.body.challenge_id, signature: attacker.sign(n.body.message) })).status, 200);
    // Any time later: the attacker signs in with its own Solana key, never the admin wallet's.
    const ch = await call('POST', '/v1/auth/nonce', null, { address: attacker.address, kind: 'solana' });
    const v = await call('POST', '/v1/auth/verify', null, { challenge_id: ch.body.challenge_id, signature: attacker.sign(ch.body.message) });
    assert.strictEqual(v.status, 200);
    const claims = jwt.decode(v.body.token);
    assert.strictEqual(claims.wallet, ADMIN, 'the token names the admin wallet, which didn\'t sign');
    assert.ok(now() - claims.sat < 5, 'and its signing time is fresh');
    const change = await call('PUT', '/v1/admin/referrals/limits', v.body.token, { payout_daily_usd: 10000000, user_daily_usd: 10000000, review_usd: 10000000, flag_daily_usd: 10000000, reason: 'raised' });
    assert.strictEqual(change.status, 200, 'BUG: an admin change signed by a wallet that isn\'t in ADMIN_WALLETS');
    assert.strictEqual(referrals.limits().review_usd, 10000000);
    // Clean up: limits back to the defaults, the attacker's wallet unlinked.
    await require('../src/admin/settings').set('referrals', null, { wallet: ADMIN, action: 'referral_limits_default', reason: 'test cleanup' });
    assert.strictEqual((await call('POST', '/v1/auth/unlink', siwe.issueToken(admin), { kind: 'solana' })).status, 200);
  });

  await t.test('RR-B4 (Low) F7: two payouts signed with one nonce when the pending count lags behind a payout already marked sent (only \'sending\' nonces are skipped)', async () => {
    await reset();
    const a = await pair(); await earn(a, 30);
    const qa = await withdrawEvm(a, 30);
    await payouts.tick(); mine(); await payouts.tick();
    const ra = await wd(qa.id);
    assert.strictEqual(ra.status, 'sent');
    const b = await pair(); await earn(b, 30);
    const qb = await withdrawEvm(b, 30);
    chain.pendingLag = 1; // the node answering eth_getTransactionCount(pending) is a block behind: it hasn't seen a's transfer
    await payouts.tick();
    chain.pendingLag = 0;
    const rb = await wd(qb.id);
    assert.strictEqual(rb.status, 'sending');
    assert.strictEqual(String(rb.nonce), String(ra.nonce), 'BUG: b is signed with the nonce a already used');
    assert.strictEqual(transferOf(rb.raw_tx).nonce, transferOf(ra.raw_tx).nonce);
    // It can never be mined; it fails after the repeated checks with a misleading reason, and b has to ask again.
    for (let i = 0; i < 3; i++) await payouts.tick();
    await backdate(qb.id); await payouts.tick();
    const gone = await wd(qb.id);
    assert.strictEqual(gone.status, 'failed');
    assert.match(gone.status_detail, /nonce was used by another transaction/);
    assert.strictEqual(minedTo(b.R.wallet).length, 0);
  });

  await t.test('RR-B5 (Low) a payout that landed is failed and paid again when the RPC can\'t see it for two minutes: on EVM a receipt lagging the nonce count (two answers, maybe two endpoints, no finality); on Solana a node without the history, e.g. after a long pause', async () => {
    await reset();
    const p = await pair(); await earn(p, 30);
    const q1 = await withdrawEvm(p, 30);
    await payouts.tick(); mine();
    const r1 = await wd(q1.id);
    assert.ok(chain.mined.has(r1.tx_hash), 'the $30 transfer is mined');
    chain.receiptLag = true; // the endpoint answering receipts is behind; the one answering eth_getTransactionCount isn't
    for (let i = 0; i < 3; i++) await payouts.tick();
    await backdate(q1.id); await payouts.tick();
    chain.receiptLag = false;
    assert.strictEqual((await wd(q1.id)).status, 'failed', 'BUG: a mined payout is marked failed');
    assert.strictEqual((await referrals.balance(p.R.id)).withdrawable, 30, 'and its $30 is withdrawable again');
    const q2 = await withdrawEvm(p, 30);
    await payouts.tick(); mine(); await payouts.tick();
    assert.strictEqual((await wd(q2.id)).status, 'sent');
    const paid = minedTo(p.R.wallet).reduce((s, m) => s + transferOf(m.raw).amount, 0n);
    assert.strictEqual(paid, 60_000000n, 'BUG: $60 of USDC paid for $30 earned');

    // Solana: the transfer lands, the owner pauses payouts before the next check (that is what the switch is for),
    // and by the time they're back on, the node answering no longer keeps that history (no bigtable / pruned ledger).
    const ps = await pair({ solana: true }); await earn(ps, 30);
    const landed = new Map(); let history = true; let height = 900;
    sol = async (method, params) => {
      if (method === 'getBalance') return { value: 10n ** 11n };
      if (method === 'getLatestBlockhash') return { value: { blockhash: b58encode(crypto.randomBytes(32)), lastValidBlockHeight: height + 100 } };
      if (method === 'sendTransaction') { const wire = Buffer.from(params[0], 'base64'); landed.set(b58encode(wire.subarray(1, 65)), wire); return 'ok'; }
      if (method === 'getSignatureStatuses') return { value: [history && landed.has(params[0][0]) ? { confirmationStatus: 'finalized', err: null } : null] };
      if (method === 'getTransaction') return history && landed.has(params[0]) ? { meta: { err: null } } : null;
      if (method === 'getBlockHeight') return height;
      throw new Error(`unexpected Solana RPC ${method}`);
    };
    const services = require('../src/admin/services');
    const askSol = async usd => { const pr = await referrals.prepareWithdrawal(ps.R, { asset: 'sol', amount_usd: usd }); return referrals.confirmWithdrawal(ps.R, pr.id, ps.s.sign(pr.message)); };
    const s1 = await askSol(30);
    await payouts.tick();
    assert.strictEqual(landed.size, 1, 'the SOL transfer landed');
    await services.set('referral_payouts', 'paused', { wallet: ADMIN, reason: 'looking into a payout' });
    assert.deepStrictEqual(await payouts.tick(), { paused: true });
    height = 5_000_000; history = false; // days later
    await services.set('referral_payouts', 'on', { wallet: ADMIN, reason: 'back on' });
    for (let i = 0; i < 3; i++) await payouts.tick();
    await backdate(s1.id); await payouts.tick();
    assert.strictEqual((await wd(s1.id)).status, 'failed', 'BUG: a SOL payout that landed is marked "never landed"');
    history = true;
    const s2 = await askSol(30);
    await payouts.tick(); await payouts.tick();
    assert.strictEqual((await wd(s2.id)).status, 'sent');
    assert.strictEqual(landed.size, 2, 'BUG: two SOL transfers for $30 earned');
  });

  await t.test('RR-B6 (Low) a payout goes to a wallet the account no longer has, or one the owner blocked: send() never re-checks the destination, and a held withdrawal can\'t be cancelled', async () => {
    await reset();
    // Held for review ($600 is over the $500 review size), then the user unlinks that EVM wallet (say it was drained).
    const p = await pair({ solana: true }); await earn(p, 600);
    const held = await withdrawEvm(p, 600);
    assert.strictEqual(held.status, 'review');
    const unlinked = await call('POST', '/v1/auth/unlink', siwe.issueToken(p.R), { kind: 'evm' });
    assert.strictEqual(unlinked.status, 200);
    assert.strictEqual((await siwe.wallets(p.R.id)).wallet, null);
    await referrals.review(held.id, true, { wallet: ADMIN, reason: 'looks fine' }); // the panel shows the wallet it was signed for
    await payouts.tick();
    const row = await wd(held.id);
    assert.strictEqual(row.status, 'sending');
    assert.strictEqual(transferOf(row.raw_tx).to, p.w.address.toLowerCase(), 'BUG: paid to a wallet the account unlinked');
    // A queued withdrawal of a wallet the owner then blocks in the admin panel: paid all the same.
    const b = await pair(); await earn(b, 30);
    const q = await withdrawEvm(b, 30);
    await require('../src/admin/accounts').setBlocked(b.R.wallet, true, { wallet: ADMIN, reason: 'stolen funds' });
    await payouts.tick();
    assert.strictEqual((await wd(q.id)).status, 'sending', 'BUG: paid to a blocked wallet');
    await require('../src/admin/accounts').setBlocked(b.R.wallet, false, { wallet: ADMIN, reason: 'test cleanup' });
  });

  await t.test('RR-B7 (Low) EVM payouts can be signed that can\'t be mined, with no timeout: the float check ignores payouts on their way (over it, they revert and burn gas), 1 wei of gas passes, and one wrong pending count leaves a nonce gap that wedges the chain\'s payouts for good', async () => {
    await reset();
    chain.float = 100_000000n; // $100 of USDC in the Base float
    const ps = []; const qs = [];
    for (let i = 0; i < 3; i++) { const p = await pair(); await earn(p, 50); ps.push(p); qs.push(await withdrawEvm(p, 50)); }
    await payouts.tick();
    const rows = await Promise.all(qs.map(q => wd(q.id)));
    assert.deepStrictEqual(rows.map(r => r.status), ['sending', 'sending', 'sending'], 'BUG: $150 signed against a $100 float in one tick');
    mine(); await payouts.tick();
    const after = await Promise.all(qs.map(q => wd(q.id)));
    assert.deepStrictEqual(after.map(r => r.status), ['sent', 'sent', 'failed']);
    assert.match(after[2].status_detail, /reverted/);
    assert.strictEqual(chain.minedCount, 3, 'the third used a nonce and its gas for nothing');

    // Gas: 1 wei passes the check (only 0 is refused). Each payout is signed, every broadcast is refused, and nothing
    // fails or alerts; the next payout takes the next nonce, stuck behind the first.
    await reset();
    chain.gas = 1n; chain.reject = 'insufficient funds for gas * price + value';
    const c = await pair(); await earn(c, 20); const qc = await withdrawEvm(c, 20);
    await payouts.tick();
    const d = await pair(); await earn(d, 20); const qd = await withdrawEvm(d, 20);
    for (let i = 0; i < 5; i++) await payouts.tick();
    const [rc, rd] = [await wd(qc.id), await wd(qd.id)];
    assert.deepStrictEqual([rc.status, rd.status], ['sending', 'sending']);
    assert.deepStrictEqual([Number(rc.nonce), Number(rd.nonce)], [0, 1]);
    assert.strictEqual(chain.pool.size, 0, 'nothing reached a mempool');
    assert.strictEqual(Number((await db.query(`SELECT COUNT(*) AS n FROM monitor_alerts WHERE kind = 'referral_payouts'`)).rows[0].n), 0, 'and the owner isn\'t told');
    // Topped up, they go (the same transactions): nothing is lost, only stuck until someone notices.
    chain.gas = 10n ** 18n; chain.reject = null;
    await payouts.tick(); mine(); await payouts.tick();
    assert.deepStrictEqual([(await wd(qc.id)).status, (await wd(qd.id)).status], ['sent', 'sent']);

    // A pending count that is wrong once (3 ahead): that payout's nonce leaves a gap nothing will ever fill. It is
    // never mined and never failed (its nonce is never used), and every later payout on the chain lines up behind it.
    await reset();
    const e = await pair(); await earn(e, 20); const qe = await withdrawEvm(e, 20);
    chain.pendingLag = -3;
    await payouts.tick();
    chain.pendingLag = 0;
    const f = await pair(); await earn(f, 20); const qf = await withdrawEvm(f, 20);
    for (let i = 0; i < 10; i++) { await payouts.tick(); mine(); }
    await db.query(`UPDATE referral_withdrawals SET sent_at = now() - interval '30 days' WHERE id = ANY($1::uuid[])`, [[qe.id, qf.id]]);
    for (let i = 0; i < 3; i++) { await payouts.tick(); mine(); }
    const [re, rf] = [await wd(qe.id), await wd(qf.id)];
    assert.deepStrictEqual([re.status, rf.status], ['sending', 'sending'], 'BUG: stuck for good');
    assert.deepStrictEqual([Number(re.nonce), Number(rf.nonce)], [3, 4]);
    assert.strictEqual(chain.minedCount, 0, 'nonces 0 to 2 are never used, so 3 and 4 never mine');
  });

  await t.test('RR-B8 (Info) a receipt whose status isn\'t exactly "0x1" (a node answering 1, or no status) counts as a revert: a paid transfer is failed and its amount is withdrawable again', async () => {
    await reset();
    const p = await pair(); await earn(p, 30);
    const q = await withdrawEvm(p, 30);
    await payouts.tick(); mine();
    chain.receiptStatus = 1; // the number, not the hex string
    await payouts.tick();
    chain.receiptStatus = undefined;
    const row = await wd(q.id);
    assert.ok(chain.mined.has(row.tx_hash));
    assert.strictEqual(row.status, 'failed', 'BUG: a successful transfer is marked reverted');
    assert.strictEqual((await referrals.balance(p.R.id)).withdrawable, 30);
  });

  await t.test('RR-B9 (Info) a 0% partner rate counts as a partner: setting it (to stop an account\'s referrer cash, say) also removes its daily limit and every review', async () => {
    await reset();
    const p = await pair(); await earn(p, 3000);
    const first = await withdrawEvm(p, 3000);
    assert.strictEqual(first.status, 'review', 'without a partner rate, $3,000 waits for review');
    await referrals.review(first.id, false, { wallet: ADMIN, reason: 'test' });
    // The owner sets the rate to 0% (to stop the account's referrer cash, say).
    assert.strictEqual((await referrals.setPartner(p.R.id, 0, { wallet: ADMIN, reason: 'no more referrer cash' })).partner_pct, 0);
    const second = await withdrawEvm(p, 3000);
    assert.strictEqual(second.status, 'queued', 'BUG: $3,000 goes out with no daily limit and no review');
    assert.strictEqual(referrals.accountLimit((await referrals.codeFor(p.R.id))).daily, null);
  });

  await t.test('RR-B10 (Info) freezing doesn\'t stop a payout already signed: its transaction is broadcast again on every tick', async () => {
    await reset();
    const p = await pair(); await earn(p, 30);
    const q = await withdrawEvm(p, 30);
    chain.failSends = 1; // the first broadcast is dropped
    await payouts.tick();
    assert.strictEqual((await wd(q.id)).status, 'sending');
    assert.strictEqual(chain.pool.size, 0);
    await referrals.setFrozen(p.R.id, true, { wallet: ADMIN, reason: 'fraud' });
    await payouts.tick(); mine(); await payouts.tick();
    assert.strictEqual((await wd(q.id)).status, 'sent', 'the frozen account\'s payout went out after the freeze');
    await referrals.setFrozen(p.R.id, false, { wallet: ADMIN, reason: 'test cleanup' });
  });

  /* ───────────────────────────── variants that held ───────────────────────────── */

  await t.test('(held) F7: two ticks at once: the second finds the advisory lock taken, and each withdrawal is signed once with its own nonce', async () => {
    await reset();
    const qs = [];
    for (let i = 0; i < 3; i++) { const p = await pair(); await earn(p, 20); qs.push(await withdrawEvm(p, 20)); }
    let second = null;
    hooks.onPopulate = async () => { second = await payouts.tick(); };
    const first = await payouts.tick();
    assert.deepStrictEqual(second, { busy: true });
    assert.strictEqual(first.tried, 3);
    const rows = await Promise.all(qs.map(q => wd(q.id)));
    assert.deepStrictEqual(rows.map(r => Number(r.nonce)).sort(), [0, 1, 2]);
    const sigs = (await db.query(`SELECT COUNT(*) AS n FROM key_signatures WHERE purpose = ANY($1::text[])`, [qs.map(q => `referral_payout:${q.id}`)])).rows[0];
    assert.strictEqual(Number(sigs.n), 3, 'one signature per withdrawal');
  });

  await t.test('(held) F7: a dropped broadcast and a failed send: the withdrawal keeps its one transaction, and a second asset on the same chain shares the nonce sequence', async () => {
    await reset();
    payouts.ASSETS.usdt_base_test = { ...payouts.ASSETS.usdc_base, label: 'USDT on Base (test)', token: '0x' + '33'.repeat(20) };
    try {
      const a = await pair(); await earn(a, 20); const qa = await withdrawEvm(a, 20);
      const b = await pair(); await earn(b, 20); const qb = await withdrawEvm(b, 20, 'usdt_base_test');
      chain.failSends = 1;
      await payouts.tick();
      const [ra, rb] = [await wd(qa.id), await wd(qb.id)];
      assert.notStrictEqual(Number(ra.nonce), Number(rb.nonce));
      const hashA = ra.tx_hash;
      for (let i = 0; i < 2; i++) { await payouts.tick(); mine(); }
      await payouts.tick();
      assert.deepStrictEqual([(await wd(qa.id)).status, (await wd(qb.id)).status], ['sent', 'sent']);
      assert.strictEqual((await wd(qa.id)).tx_hash, hashA, 'the same transaction, broadcast again');
    } finally { delete payouts.ASSETS.usdt_base_test; }
  });

  await t.test('(held) F8: a freeze that lands while send() is signing (after its frozen check) stops the payout: nothing recorded or broadcast', async () => {
    await reset();
    const p = await pair(); await earn(p, 30);
    const q = await withdrawEvm(p, 30);
    hooks.onPopulate = () => referrals.setFrozen(p.R.id, true, { wallet: ADMIN, reason: 'fraud' });
    await payouts.tick();
    const row = await wd(q.id);
    assert.strictEqual(row.status, 'review');
    assert.strictEqual(row.raw_tx, null);
    assert.strictEqual(chain.pool.size, 0);
    // A release while it's frozen is refused, and one that slips through (released, then frozen) is held again by send().
    await assert.rejects(referrals.review(q.id, true, { wallet: ADMIN, reason: 'x' }), /frozen/);
    await db.query(`UPDATE referral_withdrawals SET status = 'queued' WHERE id = $1`, [q.id]);
    await payouts.tick();
    assert.strictEqual((await wd(q.id)).status, 'review');
    await referrals.setFrozen(p.R.id, false, { wallet: ADMIN, reason: 'test cleanup' });
  });

  await t.test('(held) withdrawals can\'t exceed earnings: two confirmations at once, and a release after review re-checked by send()', async () => {
    await reset();
    const p = await pair(); await earn(p, 40);
    const [pa, pb] = [await referrals.prepareWithdrawal(p.R, { asset: 'usdc_base', amount_usd: 30 }), await referrals.prepareWithdrawal(p.R, { asset: 'usdc_base', amount_usd: 30 })];
    const out = await Promise.allSettled([
      referrals.confirmWithdrawal(p.R, pa.id, await p.w.signMessage(pa.message)),
      referrals.confirmWithdrawal(p.R, pb.id, await p.w.signMessage(pb.message)),
    ]);
    assert.deepStrictEqual(out.map(o => o.status).sort(), ['fulfilled', 'rejected']);
    assert.match(out.find(o => o.status === 'rejected').reason.message, /ready to withdraw/);
    assert.strictEqual((await referrals.balance(p.R.id)).pending, 30);
    // A held withdrawal released when the account's other withdrawals already use its earnings: send() holds it again.
    const done = out.find(o => o.status === 'fulfilled').value;
    await db.query(`INSERT INTO referral_withdrawals (account_id, asset, to_address, amount_usd, message, status) VALUES ($1, 'usdc_base', $2, 30, 'x', 'review')`, [p.R.id, p.R.wallet]);
    const { rows: [extra] } = await db.query(`SELECT id FROM referral_withdrawals WHERE account_id = $1 AND status = 'review'`, [p.R.id]);
    await referrals.review(extra.id, true, { wallet: ADMIN, reason: 'x' });
    await payouts.tick();
    const statuses = [(await wd(done.id)).status, (await wd(extra.id)).status];
    assert.ok(!statuses.every(s => s === 'sending'), 'never both');
    assert.strictEqual((await wd(extra.id)).status, 'review');
  });

  await t.test('(held) F3/F5: no path hands an old or scoped session a fresh `sat`, links a wallet or makes an admin change', async () => {
    await reset();
    const p = await pair();
    const stale = siwe.issueToken(p.R, { signedAt: now() - 3600 });
    const mine = solKey();
    assert.strictEqual((await call('POST', '/v1/auth/link/nonce', stale, { address: mine.address, kind: 'solana' })).body.error, 'sign_in_again');
    assert.strictEqual((await call('POST', '/v1/auth/link/verify', stale, { challenge_id: crypto.randomUUID(), signature: '0x' })).body.error, 'sign_in_again');
    assert.strictEqual((await call('POST', '/v1/auth/unlink', stale, { kind: 'solana' })).body.error, 'sign_in_again');
    // A link challenge made with a fresh session can't be finished by an old one, and a sign-in challenge can't link.
    const fresh = siwe.issueToken(p.R);
    const n = await call('POST', '/v1/auth/link/nonce', fresh, { address: mine.address, kind: 'solana' });
    assert.strictEqual((await call('POST', '/v1/auth/link/verify', stale, { challenge_id: n.body.challenge_id, signature: mine.sign(n.body.message) })).status, 401);
    const signIn = await call('POST', '/v1/auth/nonce', null, { address: mine.address, kind: 'solana' });
    assert.strictEqual((await call('POST', '/v1/auth/link/verify', fresh, { challenge_id: signIn.body.challenge_id, signature: mine.sign(signIn.body.message) })).status, 401);
    // Scoped tokens (extension, Telegram Mini App) with a fresh `sat`-looking claim: not a session on these routes.
    const ext = (await require('../src/auth/extensionTokens').issue(p.R, 'test')).token;
    assert.strictEqual((await call('POST', '/v1/auth/link/nonce', ext, { address: mine.address, kind: 'solana' })).status, 401);
    const tg = jwt.sign({ sub: String(admin.id), wallet: ADMIN, scope: 'telegram', tg: 1, sat: now() }, 'test-secret', { expiresIn: '1h' });
    assert.ok([401, 403].includes((await call('PUT', '/v1/admin/referrals/limits', tg, { payout_daily_usd: 1e7, reason: 'x' })).status));
    const extAdmin = jwt.sign({ sub: String(admin.id), wallet: ADMIN, scope: 'extension', jti: crypto.randomUUID(), sat: now() }, 'test-secret', { expiresIn: '1h' });
    assert.ok([401, 403].includes((await call('PUT', '/v1/admin/referrals/limits', extAdmin, { payout_daily_usd: 1e7, reason: 'x' })).status));
    assert.strictEqual(referrals.limits().payout_daily_usd, 10000, 'the default limit, unchanged');
    // An unlink by a fresh session hands back its own `sat` and expiry, never a new one.
    const older = siwe.issueToken({ ...p.R, solana_wallet: null }, { signedAt: now() - 600 });
    const u = await call('POST', '/v1/auth/unlink', older, { kind: 'solana' });
    assert.strictEqual(u.status, 200);
    assert.strictEqual(jwt.decode(u.body.token).sat, jwt.decode(older).sat);
    assert.strictEqual(jwt.decode(u.body.token).exp, jwt.decode(older).exp);
  });

  await t.test('(held) F4: a SOL payout with an error at "confirmed" or a "processed" status is never failed; only a finalized error fails it', async () => {
    await reset();
    const p = await pair({ solana: true }); await earn(p, 30);
    let status = null; let height = 900;
    sol = async (method, params) => {
      if (method === 'getBalance') return { value: 10n ** 11n };
      if (method === 'getLatestBlockhash') return { value: { blockhash: b58encode(crypto.randomBytes(32)), lastValidBlockHeight: height + 100 } };
      if (method === 'sendTransaction') return 'ok';
      if (method === 'getSignatureStatuses') return { value: [status] };
      if (method === 'getBlockHeight') return height;
      if (method === 'getTransaction') return null;
      throw new Error(`unexpected Solana RPC ${method}`);
    };
    const pr = await referrals.prepareWithdrawal(p.R, { asset: 'sol', amount_usd: 20 });
    const w = await referrals.confirmWithdrawal(p.R, pr.id, p.s.sign(pr.message));
    await payouts.tick();
    status = { confirmationStatus: 'processed', err: null }; height = 2000;
    for (let i = 0; i < 4; i++) await payouts.tick();
    assert.strictEqual((await wd(w.id)).status, 'sending');
    status = { confirmationStatus: 'confirmed', err: { InstructionError: [0, 'Custom'] } };
    await payouts.tick();
    assert.strictEqual((await wd(w.id)).status, 'sending', 'an error on a fork that may be dropped settles nothing');
    status = { confirmationStatus: 'finalized', err: { InstructionError: [0, 'Custom'] } };
    await payouts.tick();
    assert.strictEqual((await wd(w.id)).status, 'failed');
  });
});
