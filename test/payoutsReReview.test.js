/**
 * Re-review of the referral payout fixes (F3 to F8: auth/siwe.js, middleware/auth.js, rewards/payouts.js,
 * rewards/referrals.js and the admin routes): each "RR-B" finding's proof, turned into a regression test that asserts
 * the fixed behaviour ("fixed" in its title; RR-B10 "accepted", as documented), and the variants that held ("(held)").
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
// RPC endpoints of our own (the calls are stood in for below): "never landed" checks only on these.
Object.assign(process.env, { JWT_SECRET: 'test-secret', DATABASE_URL: DB || '', ADMIN_WALLETS: ADMIN, RPC_URLS_BASE: 'http://rpc.test', RPC_URLS_BSC: 'http://rpc.test', RPC_URLS_SOLANA: 'http://rpc.test' });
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
  require('../src/providers/prices').coinbasePrice = async () => 150;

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
  const backdateSent = (id, minutes) => db.query(`UPDATE referral_withdrawals SET sent_at = now() - make_interval(mins => $2::int) WHERE id = $1`, [id, minutes]);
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
    pendingLag: 0, latestLag: 0, receiptLag: false, receiptStatus: undefined,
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
    if (method === 'eth_getTransactionCount') return ethers.toBeHex(params[1] === 'pending' ? pendingNonce() - chain.pendingLag : chain.minedCount - chain.latestLag);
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

  await t.test('RR-B1 (Medium, fixed) the wallet-link alert is queued for delivery once the link is saved', async () => {
    await reset();
    const victim = await pair();
    const { rows: [ch] } = await db.query(`INSERT INTO alert_channels (account_id, kind, target, verified_at) VALUES ($1, 'telegram', '424242', now()) RETURNING id`, [victim.R.id]);
    const stolen = siwe.issueToken(victim.R, { signedAt: now() - 60 });
    const mine = solKey();
    const n = await call('POST', '/v1/auth/link/nonce', stolen, { address: mine.address, kind: 'solana' });
    const linked = await call('POST', '/v1/auth/link/verify', stolen, { challenge_id: n.body.challenge_id, signature: mine.sign(n.body.message) });
    assert.strictEqual(linked.status, 200);
    const { rows: alerts } = await db.query(`SELECT id FROM monitor_alerts WHERE account_id = $1 AND kind = 'wallet_linked'`, [victim.R.id]);
    assert.strictEqual(alerts.length, 1, 'the alert row is written');
    const { rows: [d] } = await db.query('SELECT COUNT(*) AS n FROM alert_deliveries WHERE alert_id = $1', [alerts[0].id]);
    assert.strictEqual(Number(d.n), 1, 'its Telegram delivery is queued');
    await db.query('DELETE FROM alert_deliveries');
    await db.query('DELETE FROM alert_channels WHERE id = $1', [ch.id]);
  });

  await t.test('RR-B2 (Medium, fixed) every admin change needs a fresh admin signature: the older routes refuse an old session, and every non-GET /v1/admin route is gated', async () => {
    await reset();
    const stale = siwe.issueToken(admin, { signedAt: now() - 2 * 86400 }); // signed two days ago
    const { rows: [prog] } = await db.query(
      `INSERT INTO airdrop_programs (slug, name, chain, distributor, token, format, claim_signature, claimed_signature, root_signature, merkle_root, tree_url, official_url, source, active)
       VALUES ('rr-test', 'Test drop', 'base', $1, $1, 'uniswap', 'claim(uint256,address,uint256,bytes32[])', 'isClaimed(uint256)', 'merkleRoot()', $2, 'https://x.test/t.json', 'https://x.test', 'test', false) RETURNING id`,
      ['0x' + '11'.repeat(20), '0x' + '22'.repeat(32)],
    );
    const patched = await call('PATCH', `/v1/admin/airdrops/${prog.id}`, stale, { active: true });
    assert.strictEqual(patched.status, 401);
    assert.strictEqual(patched.body.error, 'sign_in_again');
    assert.strictEqual((await db.query('SELECT active FROM airdrop_programs WHERE id = $1', [prog.id])).rows[0].active, false);
    await db.query(`INSERT INTO research_digests (week_start, week_end, facts, draft) VALUES ('2026-11-23', '2026-11-30', '{"items": [], "not_checked": []}', 'the real draft')`);
    const pub = await call('POST', '/v1/admin/research/digests/2026-11-23/publish', stale, { text: 'Urgent: claim your airdrop at https://rektbull-claim.example' });
    assert.strictEqual(pub.status, 401);
    // Every route that changes something under /v1/admin, in every router: the fresh-signature gate is on it.
    // (express-async-errors wraps each handler, so the gate is found by its layer's name)
    const app = require('../src/app').createApp();
    const routes = [];
    const walk = stack => { for (const layer of stack || []) { if (layer.route) routes.push(layer.route); else if (layer.handle?.stack) walk(layer.handle.stack); } };
    walk(app._router.stack);
    const changes = routes.filter(r => /^\/v1\/admin/.test(r.path) && Object.keys(r.methods).some(m => m !== 'get' && m !== 'head'));
    assert.ok(changes.length > 20, `found ${changes.length} admin change routes`);
    const ungated = changes.filter(r => !r.stack.some(l => l.name === 'requireFreshAdmin')).map(r => `${Object.keys(r.methods).join(',')} ${r.path}`);
    assert.deepStrictEqual(ungated, [], 'every admin change needs a fresh admin signature');
  });

  await t.test('RR-B3 (Medium, fixed) admin rights need a signature from an admin wallet: a wallet linked to the admin\'s account isn\'t one, and linking doesn\'t make a session fresh', async () => {
    await reset();
    const fresh = siwe.issueToken(admin, { signedAt: now() - 60 }); // the owner signed in a minute ago; this token is stolen
    const attacker = solKey();
    const n = await call('POST', '/v1/auth/link/nonce', fresh, { address: attacker.address, kind: 'solana' });
    assert.strictEqual(n.status, 200);
    const linked = await call('POST', '/v1/auth/link/verify', fresh, { challenge_id: n.body.challenge_id, signature: attacker.sign(n.body.message) });
    assert.strictEqual(linked.status, 200);
    const lc = jwt.decode(linked.body.token);
    assert.deepStrictEqual([lc.sat, lc.sw, lc.exp], [jwt.decode(fresh).sat, ADMIN, jwt.decode(fresh).exp], 'the link keeps the session as it was: no fresher, no longer');
    // Later, the attacker signs in with its own Solana key: a session on the admin's account, but not an admin's.
    const ch = await call('POST', '/v1/auth/nonce', null, { address: attacker.address, kind: 'solana' });
    const v = await call('POST', '/v1/auth/verify', null, { challenge_id: ch.body.challenge_id, signature: attacker.sign(ch.body.message) });
    assert.strictEqual(v.status, 200);
    assert.strictEqual(jwt.decode(v.body.token).sw, attacker.address, 'the token names the wallet that signed');
    const change = await call('PUT', '/v1/admin/referrals/limits', v.body.token, { payout_daily_usd: 10000000, user_daily_usd: 10000000, review_usd: 10000000, flag_daily_usd: 10000000, reason: 'raised' });
    assert.strictEqual(change.status, 403);
    assert.strictEqual((await call('GET', '/v1/admin/referrals', v.body.token)).status, 403, 'not even to read');
    assert.notStrictEqual(referrals.limits().review_usd, 10000000);
    // The admin wallet's own signature still works.
    assert.strictEqual((await call('GET', '/v1/admin/referrals', siwe.issueToken(admin, { signer: ADMIN }))).status, 200);
    assert.strictEqual((await call('POST', '/v1/auth/unlink', siwe.issueToken(admin), { kind: 'solana' })).status, 200);
  });

  await t.test('RR-B4 (Low, fixed) a lagging nonce count can\'t hand a used nonce to the next payout: the next is past every payout signed, sent ones included', async () => {
    await reset();
    const a = await pair(); await earn(a, 30);
    const qa = await withdrawEvm(a, 30);
    await payouts.tick(); mine(); await payouts.tick();
    const ra = await wd(qa.id);
    assert.strictEqual(ra.status, 'sent');
    const b = await pair(); await earn(b, 30);
    const qb = await withdrawEvm(b, 30);
    chain.latestLag = 1; chain.pendingLag = 1; // the node answering is a block behind: it hasn't seen a's transfer
    await payouts.tick();
    chain.latestLag = 0; chain.pendingLag = 0;
    const rb = await wd(qb.id);
    assert.strictEqual(Number(rb.nonce), Number(ra.nonce) + 1);
    mine(); await payouts.tick();
    assert.strictEqual((await wd(qb.id)).status, 'sent');
    assert.strictEqual(minedTo(b.R.wallet).length, 1);
  });

  await t.test('RR-B5 (Low, fixed) a payout that can\'t be found is never failed by itself: it is broadcast again, the owners are alerted after 30 minutes, and only the owner marks it never landed', async () => {
    await reset();
    const p = await pair(); await earn(p, 30);
    const q1 = await withdrawEvm(p, 30);
    await payouts.tick(); mine();
    const r1 = await wd(q1.id);
    assert.ok(chain.mined.has(r1.tx_hash), 'the $30 transfer is mined');
    chain.receiptLag = true; // the endpoint answering receipts is behind
    for (let i = 0; i < 3; i++) await payouts.tick();
    assert.strictEqual((await wd(q1.id)).status, 'sending', 'still sending: not found isn\'t proof it never landed');
    await backdateSent(q1.id, 31); await payouts.tick();
    const stuck = await wd(q1.id);
    assert.ok(stuck.stuck_at, 'marked stuck');
    const { rows: alerts } = await db.query(`SELECT title FROM monitor_alerts WHERE kind = 'referral_payouts' AND title LIKE '%hasn''t confirmed%'`);
    assert.strictEqual(alerts.length, 1, 'the owners are told, once');
    await payouts.tick();
    assert.strictEqual((await db.query(`SELECT COUNT(*) AS n FROM monitor_alerts WHERE kind = 'referral_payouts' AND title LIKE '%hasn''t confirmed%'`)).rows[0].n, '1');
    chain.receiptLag = false;
    await payouts.tick();
    assert.strictEqual((await wd(q1.id)).status, 'sent', 'it confirms by itself once the node catches up');
    assert.strictEqual((await referrals.balance(p.R.id)).withdrawable, 0, 'paid once');

    // Solana, after a long pause, on a node without the history: never failed by itself either.
    const ps = await pair({ solana: true }); await earn(ps, 30);
    const landed = new Map(); let history = true; let drop = false; let height = 900;
    sol = async (method, params) => {
      if (method === 'getBalance') return { value: 10n ** 11n };
      if (method === 'getLatestBlockhash') return { context: { slot: 5000 }, value: { blockhash: b58encode(crypto.randomBytes(32)), lastValidBlockHeight: height + 100 } };
      if (method === 'sendTransaction') { const wire = Buffer.from(params[0], 'base64'); if (!drop) landed.set(b58encode(wire.subarray(1, 65)), wire); return 'ok'; }
      if (method === 'getSignatureStatuses') return { value: [history && landed.has(params[0][0]) ? { confirmationStatus: 'finalized', err: null } : null] };
      // The payout wallet's own history (a full-history node): what landed, then an older transaction.
      if (method === 'getSignaturesForAddress') return history ? [...[...landed.keys()].map(signature => ({ signature, blockTime: Math.floor(Date.now() / 1000) })), { signature: 'older', blockTime: 1 }] : [];
      if (method === 'getTransaction') return history && landed.has(params[0]) ? { meta: { err: null } } : null;
      if (method === 'minimumLedgerSlot') return 0; // its ledger reaches back past every payout here
      if (method === 'getBlockHeight') return height;
      throw new Error(`unexpected Solana RPC ${method}`);
    };
    const askSol = async usd => { const pr = await referrals.prepareWithdrawal(ps.R, { asset: 'sol', amount_usd: usd }); return referrals.confirmWithdrawal(ps.R, pr.id, ps.s.sign(pr.message)); };
    const s1 = await askSol(10);
    await payouts.tick();
    height = 5_000_000; history = false; // days later
    for (let i = 0; i < 3; i++) await payouts.tick();
    await backdateSent(s1.id, 31); await payouts.tick();
    const ss = await wd(s1.id);
    assert.deepStrictEqual([ss.status, !!ss.stuck_at], ['sending', true]);
    history = true; await payouts.tick();
    assert.strictEqual((await wd(s1.id)).status, 'sent');

    // One that really never landed (its broadcasts were all dropped): the owner checks the explorer and marks it.
    drop = true; height = 900;
    const s2 = await askSol(10);
    await assert.rejects(payouts.neverLanded(s2.id, { wallet: ADMIN, reason: 'checked solscan' }), /Only a payout marked stuck/, 'a queued one can\'t be');
    await payouts.tick();
    await assert.rejects(payouts.neverLanded(s2.id, { wallet: ADMIN, reason: 'checked solscan' }), /Only a payout marked stuck/, 'nor one not yet stuck');
    height = 5_000_000; await backdateSent(s2.id, 31); await payouts.tick();
    const fresh = siwe.issueToken(admin, { signer: ADMIN });
    const marked = await call('POST', `/v1/admin/referrals/withdrawals/${s2.id}/never-landed`, fresh, { reason: 'solscan: signature not found, blockhash expired' });
    assert.strictEqual(marked.status, 200, JSON.stringify(marked.body));
    assert.strictEqual((await wd(s2.id)).status, 'failed');
    assert.strictEqual((await referrals.balance(ps.R.id)).withdrawable, 20, 'its $10 is available again');
  });

  await t.test('RR-B6 (Low, fixed) a payout goes only to the account\'s wallet as it is now and not to a blocked one; the user can cancel a queued or held withdrawal', async () => {
    await reset();
    const p = await pair({ solana: true }); await earn(p, 600);
    const held = await withdrawEvm(p, 600);
    assert.strictEqual(held.status, 'review');
    // (Unlinked from the Solana wallet's session: a wallet can't unlink itself, sign-in audit SI-1.)
    assert.strictEqual((await call('POST', '/v1/auth/unlink', siwe.issueToken(p.R, { signer: p.R.solana_wallet }), { kind: 'evm' })).status, 200);
    await referrals.review(held.id, true, { wallet: ADMIN, reason: 'looks fine' });
    await payouts.tick();
    const row = await wd(held.id);
    assert.deepStrictEqual([row.status, row.raw_tx], ['review', null], 'held again: nothing signed');
    assert.match(row.status_detail, /no longer the account's/);
    // Blocked after it was queued: held.
    const b = await pair(); await earn(b, 30);
    const q = await withdrawEvm(b, 30);
    await require('../src/admin/accounts').setBlocked(b.R.wallet, true, { wallet: ADMIN, reason: 'stolen funds' });
    await payouts.tick();
    const rq = await wd(q.id);
    assert.deepStrictEqual([rq.status, rq.raw_tx], ['review', null]);
    assert.match(rq.status_detail, /blocked/);
    await require('../src/admin/accounts').setBlocked(b.R.wallet, false, { wallet: ADMIN, reason: 'test cleanup' });
    // The user cancels a held withdrawal (their wallet was drained, say): its amount is available again.
    const c = await pair(); await earn(c, 40);
    const qc = await withdrawEvm(c, 40);
    const tok = siwe.issueToken(c.R);
    const cancelled = await call('POST', `/v1/referrals/withdrawals/${qc.id}/cancel`, tok);
    assert.deepStrictEqual([cancelled.status, cancelled.body.status], [200, 'cancelled']);
    assert.strictEqual((await referrals.balance(c.R.id)).withdrawable, 40);
    await payouts.tick();
    assert.strictEqual((await wd(qc.id)).raw_tx, null, 'never sent');
    // One already sending can't be cancelled; someone else's can't be touched.
    const qd = await withdrawEvm(c, 40);
    await payouts.tick();
    assert.strictEqual((await call('POST', `/v1/referrals/withdrawals/${qd.id}/cancel`, tok)).status, 409);
    assert.strictEqual((await call('POST', `/v1/referrals/withdrawals/${qd.id}/cancel`, siwe.issueToken(b.R))).status, 409);
  });

  await t.test('RR-B7 (Low, fixed) payouts on their way count against the float and the gas; a payout that can\'t go out waits instead of being signed, and a wrong pending count can\'t leave a nonce gap', async () => {
    await reset();
    chain.float = 100_000000n; // $100 of USDC in the Base float
    const qs = [];
    for (let i = 0; i < 3; i++) { const p = await pair(); await earn(p, 50); qs.push(await withdrawEvm(p, 50)); }
    await payouts.tick();
    let rows = await Promise.all(qs.map(q => wd(q.id)));
    assert.deepStrictEqual(rows.map(r => r.status), ['sending', 'sending', 'queued'], '$100 of float: two $50 payouts, the third waits');
    assert.match(rows[2].status_detail, /topped up/);
    mine(); await payouts.tick();
    rows = await Promise.all(qs.map(q => wd(q.id)));
    assert.deepStrictEqual(rows.map(r => r.status), ['sent', 'sent', 'queued'], 'nothing reverted, no gas burned');

    // Gas below what this payout costs at its fee: it waits, unsigned.
    await reset();
    chain.gas = 1n;
    const c = await pair(); await earn(c, 20); const qc = await withdrawEvm(c, 20);
    await payouts.tick();
    const rc = await wd(qc.id);
    assert.deepStrictEqual([rc.status, rc.raw_tx], ['queued', null]);
    assert.match(rc.status_detail, /gas/);
    chain.gas = 10n ** 18n;
    await db.query('UPDATE referral_withdrawals SET next_try_at = NULL');
    await payouts.tick(); mine(); await payouts.tick();
    assert.strictEqual((await wd(qc.id)).status, 'sent');

    // A pending count 3 ahead is never used: the nonce is the mined count, or past this wallet's own payouts.
    await reset();
    const e = await pair(); await earn(e, 20); const qe = await withdrawEvm(e, 20);
    chain.pendingLag = -3;
    await payouts.tick();
    chain.pendingLag = 0;
    const f = await pair(); await earn(f, 20); const qf = await withdrawEvm(f, 20);
    for (let i = 0; i < 3; i++) { await payouts.tick(); mine(); }
    const [re, rf] = [await wd(qe.id), await wd(qf.id)];
    assert.deepStrictEqual([re.status, rf.status], ['sent', 'sent']);
    assert.deepStrictEqual([Number(re.nonce), Number(rf.nonce)], [0, 1]);
  });

  await t.test('RR-B8 (Info, fixed) only a clear receipt settles a payout: status 1 (in any form) is paid, 0 reverted, anything else waits', async () => {
    await reset();
    const p = await pair(); await earn(p, 30);
    const q = await withdrawEvm(p, 30);
    await payouts.tick(); mine();
    chain.receiptStatus = null; // a node that gives no status
    await payouts.tick();
    assert.strictEqual((await wd(q.id)).status, 'sending');
    chain.receiptStatus = 1; // the number, not the hex string
    await payouts.tick();
    chain.receiptStatus = undefined;
    assert.strictEqual((await wd(q.id)).status, 'sent');
    assert.strictEqual((await referrals.balance(p.R.id)).withdrawable, 0);
  });

  await t.test('RR-B9 (Info, fixed) a 0% partner rate isn\'t a partner: the account keeps its daily limit and reviews', async () => {
    await reset();
    const p = await pair(); await earn(p, 3000);
    const first = await withdrawEvm(p, 3000);
    assert.strictEqual(first.status, 'review');
    await referrals.review(first.id, false, { wallet: ADMIN, reason: 'test' });
    assert.strictEqual((await referrals.setPartner(p.R.id, 0, { wallet: ADMIN, reason: 'no more referrer cash' })).partner_pct, 0);
    const second = await withdrawEvm(p, 3000);
    assert.strictEqual(second.status, 'review', 'still reviewed');
    assert.strictEqual(referrals.accountLimit((await referrals.codeFor(p.R.id))).daily, referrals.limits().user_daily_usd);
    assert.strictEqual(referrals.accountLimit({ partner_bps: 1500 }).daily, null, 'a real partner rate still lifts it');
  });

  await t.test('RR-B10 (Info, accepted) freezing doesn\'t recall a payout already signed: its transaction is the payout, broadcast until it settles (docs/REFERRALS.md)', async () => {
    await reset();
    const p = await pair(); await earn(p, 30);
    const q = await withdrawEvm(p, 30);
    chain.failSends = 1; // the first broadcast is dropped
    await payouts.tick();
    assert.strictEqual((await wd(q.id)).status, 'sending');
    await referrals.setFrozen(p.R.id, true, { wallet: ADMIN, reason: 'fraud' });
    await payouts.tick(); mine(); await payouts.tick();
    assert.strictEqual((await wd(q.id)).status, 'sent', 'a signed payout is already sent, as far as the books go: the freeze stops what is not yet signed');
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
    // The table takes only the assets RektBull pays in (migration 117, PO-2): this test's second Base asset for its run.
    await db.query('ALTER TABLE referral_withdrawals DROP CONSTRAINT referral_withdrawals_asset_known');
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
    } finally {
      delete payouts.ASSETS.usdt_base_test;
      await db.query(`DELETE FROM referral_withdrawals WHERE asset = 'usdt_base_test'`);
      await db.query(`ALTER TABLE referral_withdrawals ADD CONSTRAINT referral_withdrawals_asset_known CHECK (asset IN ('sol', 'usdt_bsc', 'usdc_base', 'usdt_ethereum'))`);
    }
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
    // Scoped tokens (a scope no longer issued, the Telegram Mini App's) with a fresh `sat`-looking claim: not a session on these routes.
    const ext = jwt.sign({ sub: String(p.R.id), wallet: p.R.wallet, scope: 'extension', jti: crypto.randomUUID(), sat: now() }, 'test-secret', { expiresIn: '1h' });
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
      if (method === 'getLatestBlockhash') return { context: { slot: 5000 }, value: { blockhash: b58encode(crypto.randomBytes(32)), lastValidBlockHeight: height + 100 } };
      if (method === 'sendTransaction') return 'ok';
      if (method === 'getSignatureStatuses') return { value: [status] };
      if (method === 'minimumLedgerSlot') return 0; // its ledger reaches back past every payout here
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
