/**
 * Third review of the referral payout and sign-in fixes (RR-B1 to RR-B10, RR2-B1 to RR2-B8, and the new Speed up):
 * each "RR3-B" finding's proof (it passes while the issue exists), and the variants that held ("(held)", asserting the
 * safe behaviour).
 *
 * Nothing here touches a real key, network or funds: RPC, prices and the payout signers are replaced. The fake EVM chains
 * (one per chain name) keep a mempool by nonce, mined transactions with receipts, the wallet's mined count ('latest'),
 * and what was ever broadcast. Two knobs model what a real RPC does: `hide` (a node answering a receipt lookup without
 * that receipt: a backend a block or two behind, a pruned transaction index, the public fallback after the own RPC's 429)
 * and `onCount` (something that happens on the chain just before a nonce count is read). The fake Solana chain records
 * each transfer that landed; `noHistory` makes its lookups answer as a node without that history does (null).
 *
 *   TEST_DATABASE_URL=postgres://rb:rb@localhost:5432/rektbull_test node --test test/payoutsReview3.test.js
 */
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const http = require('http');

const DB = process.env.TEST_DATABASE_URL;
const ADMIN = '0x00000000000000000000000000000000000ad417';
Object.assign(process.env, { JWT_SECRET: 'test-secret', DATABASE_URL: DB || '', ADMIN_WALLETS: ADMIN, RPC_URLS_BASE: 'http://rpc.test', RPC_URLS_BSC: 'http://rpc.test' });
for (const k of ['REFERRAL_USER_DAILY_USD', 'REFERRAL_REVIEW_USD', 'REFERRAL_PAYOUT_DAILY_USD', 'REFERRAL_FLAG_DAILY_USD']) delete process.env[k];

const { ethers } = require('ethers');
const { encode: b58encode } = require('../src/lib/base58');

test('referral payouts and sign-in: third review (RR3)', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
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
  prices.coingeckoPrice = async () => 150;

  const points = require('../src/rewards/points');
  const referrals = require('../src/rewards/referrals');
  const payouts = require('../src/rewards/payouts');
  const siwe = require('../src/auth/siwe');
  const settings = require('../src/admin/settings');
  const { fromSeed } = require('../src/trade/solanaExecutor');

  const server = http.createServer(require('../src/app').createApp());
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { server.close(); await db.getPool().end(); });
  const call = async (method, path, token, body) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json().catch(() => null) };
  };

  /* ── helpers (as in test/payoutsReReview2.test.js) ── */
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

  // Fake EVM chains, one per name: a mempool by nonce, mined transactions, the mined count, what was ever broadcast.
  const chains = new Map();
  const C = name => {
    if (!chains.has(name)) {
      chains.set(name, {
        mined: new Map(), pool: new Map(), minedCount: 0, float: null, gas: 10n ** 18n, drop: new Set(), reject: null, receiptLag: false,
        seen: new Map(), hide: new Set(), onCount: null, countLag: 0, sends: [],
      });
    }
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
      if (c.receiptLag || c.hide.has(params[0])) return null;
      const m = c.mined.get(params[0]);
      return m ? { status: m.status } : null;
    }
    if (method === 'eth_getTransactionCount') {
      if (c.onCount) { const h = c.onCount; c.onCount = null; await h(); }
      return ethers.toBeHex(Math.max(0, c.minedCount - c.countLag));
    }
    if (method === 'eth_sendRawTransaction') {
      const raw = params[0]; const n = ethers.Transaction.from(raw).nonce;
      c.seen.set(ethers.keccak256(raw), raw);
      c.sends.push(ethers.keccak256(raw));
      if (c.reject) { const r = c.reject; if (c.rejectOnce) { c.reject = null; c.rejectOnce = false; } throw new Error(r); }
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
  const resetSol = () => Object.assign(solChain, { landed: new Map(), height: 1000, drop: false, balance: 10n ** 12n, noHistory: false, fixedHash: null, hashes: new Map() });
  const solFake = async (method, params) => {
    if (method === 'getBalance') return { value: solChain.balance };
    if (method === 'getLatestBlockhash') {
      const blockhash = solChain.fixedHash || b58encode(crypto.randomBytes(32));
      if (!solChain.hashes.has(blockhash)) solChain.hashes.set(blockhash, solChain.height + 150);
      return { value: { blockhash, lastValidBlockHeight: solChain.hashes.get(blockhash) } };
    }
    if (method === 'sendTransaction') {
      const wire = Buffer.from(params[0], 'base64'); const msg = wire.subarray(65);
      const expired = solChain.height > solChain.hashes.get(b58encode(msg.subarray(100, 132))); // past its last valid height: it can't land
      if (!solChain.drop && !expired) solChain.landed.set(b58encode(wire.subarray(1, 65)), { to: b58encode(msg.subarray(36, 68)), lamports: msg.readBigUInt64LE(msg.length - 8) });
      return 'ok';
    }
    // A node without the transaction's history answers null, though it landed.
    if (method === 'getSignatureStatuses') return { value: [!solChain.noHistory && solChain.landed.has(params[0][0]) ? { confirmationStatus: 'finalized', err: null } : null] };
    if (method === 'getBlockHeight') return solChain.height;
    if (method === 'getTransaction') return !solChain.noHistory && solChain.landed.has(params[0]) ? { meta: { err: null } } : null;
    throw new Error(`unexpected Solana RPC ${method}`);
  };
  const solPaidTo = addr => [...solChain.landed.values()].filter(x => x.to === addr);

  const payoutEvm = ethers.Wallet.createRandom();
  const payoutSol = fromSeed(crypto.randomBytes(32));
  // hooks.fee: what the node says fees are now; hooks.nonce: a nonce the signer's populateTransaction puts in its answer;
  // hooks.onPopulate: runs inside populateTransaction (after send()'s or speedUp()'s checks); hooks.signFail: one KMS error.
  const hooks = { onPopulate: null, fee: null, nonce: null, signFail: false };
  const evmSigner = key => ({
    provider: {}, getAddress: async () => key.address,
    populateTransaction: async tx => {
      if (hooks.onPopulate) { const h = hooks.onPopulate; hooks.onPopulate = null; await h(); }
      const f = hooks.fee || { maxFeePerGas: 2n, maxPriorityFeePerGas: 1n };
      return { ...tx, ...(hooks.nonce !== null ? { nonce: hooks.nonce } : {}), gasLimit: 80000n, ...f, type: 2 };
    },
    signTransaction: async tx => {
      if (hooks.signFail) { hooks.signFail = false; throw new Error('KMS: deadline exceeded'); }
      return key.signTransaction(tx);
    },
  });
  payouts.setSigners({ evm: evmSigner(payoutEvm), solana: payoutSol });
  const reset = async () => {
    await db.query('DELETE FROM referral_withdrawals');
    await db.query('DELETE FROM monitor_alerts');
    chains.clear(); resetSol();
    Object.assign(hooks, { onPopulate: null, fee: null, nonce: null, signFail: false });
    prices.usdPrice = async () => 150;
    prices.coingeckoPrice = async () => 150;
    evm = evmFake; sol = solFake;
    payouts.setSigners({ evm: evmSigner(payoutEvm), solana: payoutSol });
  };

  const admin = await ins(ADMIN);
  const freshAdmin = () => siwe.issueToken(admin, { signer: ADMIN });
  const neverLanded = (id, reason = 'checked basescan: the nonce is used') => call('POST', `/v1/admin/referrals/withdrawals/${id}/never-landed`, freshAdmin(), { reason });
  const speedUp = (id, reason = 'base fee rose') => call('POST', `/v1/admin/referrals/withdrawals/${id}/speed-up`, freshAdmin(), { reason });
  // A Base payout, sent and then evicted by a fee rise (nodes refuse it again), marked stuck. Returns its row and the raw
  // transaction a node or the recipient kept (it can still be mined).
  const stuckOnBase = async (p, amount = 30) => {
    const q = await withdrawEvm(p, amount);
    await payouts.tick();
    const row = await wd(q.id);
    const kept = C('base').seen.get(row.tx_hash);
    C('base').pool.delete(Number(row.nonce)); C('base').drop.add(Number(row.nonce));
    await backdateSent(q.id, 31); await payouts.tick();
    assert.ok((await wd(q.id)).stuck_at, 'stuck');
    return { q, row, kept };
  };

  /* ───────────────────────────── findings: each test passes while the issue exists ───────────────────────────── */

  await t.test('RR3-B1 (Medium) "never landed" reads the receipts first and the nonce count second: the payout\'s own transaction, mined between the two reads, is taken for "another transaction", failed, and paid twice', async () => {
    await reset();
    const p = await pair(); await earn(p, 30);
    const { q, row, kept } = await stuckOnBase(p);
    // The owner clicks "never landed" while its nonce is open: refused, as it should be.
    assert.strictEqual((await neverLanded(q.id)).status, 409);
    // The base fee falls back; a node that kept the payout mines it. The owner clicks again just then: canStillLand asks
    // for the receipts (none yet), then the payout is mined, then it reads the count (past the nonce).
    C('base').drop.clear();
    C('base').onCount = () => { C('base').pool.set(Number(row.nonce), kept); mine('base'); };
    const r = await neverLanded(q.id);
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual((await wd(q.id)).status, 'failed');
    assert.strictEqual(minedTo('base', p.R.wallet).length, 1, 'yet the payout itself is mined');
    // The tick no longer looks at it (it's failed), and the user withdraws the same $30 again.
    await payouts.tick();
    assert.strictEqual((await wd(q.id)).status, 'failed');
    assert.strictEqual((await referrals.balance(p.R.id)).withdrawable, 30);
    const again = await withdrawEvm(p, 30);
    await payouts.tick(); mine('base'); await payouts.tick();
    assert.strictEqual((await wd(again.id)).status, 'sent');
    assert.strictEqual(minedTo('base', p.R.wallet).length, 2, 'paid twice');
  });

  await t.test('RR3-B1 (Medium, same cause) a receipt the answering node doesn\'t have: the payout mined, the owner\'s Speed up answered "nonce too low" (ignored), then "never landed" is accepted because the nonce is used, and it is paid twice', async () => {
    await reset();
    const p = await pair(); await earn(p, 30);
    const q = await withdrawEvm(p, 30);
    await payouts.tick();
    const ra = await wd(q.id);
    // It's mined, but the node that answers receipt lookups doesn't serve this one (a backend behind the head, a pruned
    // transaction index, or the public fallback after the own RPC's rate limit).
    C('base').hide.add(ra.tx_hash);
    mine('base');
    await payouts.tick();
    await backdateSent(q.id, 31); await payouts.tick();
    assert.ok((await wd(q.id)).stuck_at);
    // The owner speeds it up: re-signed at the same nonce, the node answers "nonce too low" (the nonce is used: by this
    // payout), and the job carries on as if it were waiting.
    assert.strictEqual((await speedUp(q.id)).status, 200);
    await payouts.tick();
    const rb = await wd(q.id);
    assert.deepStrictEqual(rb.prior_hashes, [ra.tx_hash]);
    assert.ok(!C('base').pool.size && C('base').sends.includes(rb.tx_hash), 'the speed-up was broadcast and refused (nonce too low)');
    await backdateSent(q.id, 31); await payouts.tick();
    assert.ok((await wd(q.id)).stuck_at, 'stuck again, 30 minutes later');
    // "Never landed": no receipt for any of its hashes, and the count is past its nonce. Accepted.
    const r = await neverLanded(q.id);
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const again = await withdrawEvm(p, 30);
    await payouts.tick(); mine('base');
    assert.strictEqual(minedTo('base', p.R.wallet).length, 2, 'paid twice');
  });

  await t.test('RR3-B2 (Low) a SOL payout is marked never landed on "not found" once its blockhash expired: a transfer that landed, looked up on a node without its history, is paid twice', async () => {
    await reset();
    const p = await pair({ solana: true }); await earn(p, 30);
    solChain.noHistory = true; // the node answering has no record of it (null), though it landed
    const s = await askSol(p, 30);
    await payouts.tick();
    assert.strictEqual(solPaidTo(p.s.address).length, 1, 'it landed');
    await payouts.tick();
    await backdateSent(s.id, 31); await payouts.tick();
    assert.ok((await wd(s.id)).stuck_at);
    solChain.height += 400; // past its last valid height and the margin
    const r = await neverLanded(s.id, 'solscan: not found, and its blockhash expired');
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual((await referrals.balance(p.R.id)).withdrawable, 30);
    await askSol(p, 30);
    await payouts.tick();
    assert.strictEqual(solPaidTo(p.s.address).length, 2, 'paid twice');
  });

  await t.test('RR3-B3 (Low) the daily cap counts a payout on its way only for 24 hours after it was signed, and Speed up re-sends one without checking the cap: more than the cap is paid out within 24 hours', async () => {
    await reset();
    await settings.set('referrals', { payout_daily_usd: 50 }, { wallet: ADMIN, action: 'test', reason: 'test: a $50 daily cap' });
    await settings.reload();
    try {
      assert.strictEqual(referrals.limits().payout_daily_usd, 50);
      const [p1, p2] = [await pair(), await pair()];
      await earn(p1, 30); await earn(p2, 30);
      // A: $30 on Base, signed 25 hours ago and still not mined (the base fee rose over it).
      const a = await withdrawEvm(p1, 30);
      await payouts.tick();
      C('base').pool.clear(); C('base').drop.add(0);
      await backdateSent(a.id, 25 * 60); await payouts.tick();
      assert.ok((await wd(a.id)).stuck_at);
      // B: $30 on BNB Chain. A no longer counts against the cap, so B goes out ($30 of $50).
      const b = await withdrawEvm(p2, 30, 'usdt_bsc');
      await payouts.tick();
      assert.strictEqual((await wd(b.id)).status, 'sending');
      // The owner speeds A up: re-signed and sent now, no cap check.
      assert.strictEqual((await speedUp(a.id)).status, 200);
      C('base').drop.clear();
      await payouts.tick(); mine('base'); mine('bsc'); await payouts.tick();
      assert.deepStrictEqual([(await wd(a.id)).status, (await wd(b.id)).status], ['sent', 'sent']);
      const { rows: [day] } = await db.query(`SELECT COALESCE(SUM(amount_usd), 0)::float AS usd FROM referral_withdrawals WHERE status IN ('sending', 'sent') AND sent_at > now() - interval '24 hours'`);
      assert.strictEqual(day.usd, 60, '$60 paid out in the last hour, over the $50 cap');
      assert.strictEqual(minedTo('base', p1.R.wallet).length + minedTo('bsc', p2.R.wallet).length, 2);
    } finally {
      await settings.set('referrals', null, { wallet: ADMIN, action: 'test_cleanup', reason: 'test cleanup' });
      await settings.reload();
    }
  });

  await t.test('RR3-B4 (Low) Speed up signs whatever fee the node reports, with no ceiling: one $30 payout can spend most of the gas float', async () => {
    await reset();
    const p = await pair(); await earn(p, 30);
    const { q, row } = await stuckOnBase(p);
    assert.strictEqual((await speedUp(q.id)).status, 200);
    hooks.fee = { maxFeePerGas: 10n ** 13n, maxPriorityFeePerGas: 10n ** 13n }; // 10,000 gwei, from the node's fee data
    await payouts.tick();
    const after = ethers.Transaction.from((await wd(q.id)).raw_tx);
    const before = ethers.Transaction.from(row.raw_tx);
    assert.strictEqual(after.maxFeePerGas, 10n ** 13n);
    assert.strictEqual(after.maxPriorityFeePerGas, 10n ** 13n, 'the tip is paid in full to the block producer');
    assert.ok(after.maxFeePerGas / before.maxFeePerGas >= 10n ** 12n, 'a trillion times the fee it was signed with');
    // Up to 0.8 ETH of the 1 ETH gas float, to send $30: the only bound is the wallet's whole gas balance.
    assert.strictEqual(after.gasLimit * after.maxFeePerGas, 8n * 10n ** 17n);
  });

  await t.test('RR3-B5 (Info) a pending speed-up that can\'t be signed (gas short, a signer error, a changed payout key) stops the rebroadcast of the payout, and a changed key holds the chain for good', async () => {
    await reset();
    const p = await pair(); await earn(p, 30);
    const { q, row } = await stuckOnBase(p);
    const rebroadcasts = () => C('base').sends.filter(h => h === row.tx_hash).length;
    let n = rebroadcasts();
    await payouts.tick();
    assert.strictEqual(rebroadcasts(), n + 1, 'stuck, it is broadcast again on every check');
    assert.strictEqual((await speedUp(q.id)).status, 200);
    C('base').gas = 1n; // not enough for the speed-up
    n = rebroadcasts();
    for (let i = 0; i < 3; i++) await payouts.tick();
    assert.strictEqual(rebroadcasts(), n, 'no longer broadcast at all while the speed-up waits for gas');
    assert.match((await wd(q.id)).status_detail, /speed-up waiting/);
    // The payout key changes (KMS key version rotated): every check throws, the payout is never broadcast or settled,
    // "never landed" is refused (the old wallet's nonce stays open), and every new payout on Base waits behind it.
    C('base').gas = 10n ** 18n;
    payouts.setSigners({ evm: evmSigner(ethers.Wallet.createRandom()) });
    for (let i = 0; i < 3; i++) await payouts.tick();
    assert.strictEqual(rebroadcasts(), n);
    assert.strictEqual((await neverLanded(q.id)).status, 409);
    const p2 = await pair(); await earn(p2, 30);
    const next = await withdrawEvm(p2, 30);
    await payouts.tick();
    assert.match((await wd(next.id)).status_detail, /an earlier payout on this chain/);
  });

  await t.test('RR3-B6 (Info) SOL\'s "two independent sources" ask DefiLlama for CoinGecko\'s own id (coingecko:solana): one CoinGecko answer reaches both', async () => {
    await reset();
    assert.strictEqual(payouts.ASSETS.sol.priceId, 'coingecko:solana');
    const asked = [];
    prices.usdPrice = async id => { asked.push(['defillama', id]); return 1.5; }; // CoinGecko's wrong $1.50, as DefiLlama relays it
    prices.coingeckoPrice = async id => { asked.push(['coingecko', id]); return 1.5; };
    const p = await pair({ solana: true }); await earn(p, 30);
    const s = await askSol(p, 30);
    await payouts.tick();
    assert.deepStrictEqual(asked, [['defillama', 'coingecko:solana'], ['coingecko', 'solana']]);
    assert.strictEqual(BigInt((await wd(s.id)).amount_raw), 20n * 10n ** 9n, '20 SOL ($3,000) for a $30 withdrawal');
  });

  await t.test('RR3-B7 (Info) a speed-up request racing the tick\'s speed-up is set on a payout no longer stuck (the UPDATE doesn\'t re-check stuck_at): re-signed again at once, another 25% on the fee; still paid once', async () => {
    await reset();
    const p = await pair(); await earn(p, 30);
    const { q, row } = await stuckOnBase(p);
    assert.strictEqual((await speedUp(q.id, 'first owner')).status, 200);
    // A second owner clicks too: their request reads the row (still stuck), then the trade service's tick speeds it up,
    // then their request's UPDATE runs.
    const query = db.query;
    db.query = async (sql, params) => {
      if (/^UPDATE referral_withdrawals SET speed_up_requested_at = now\(\)/.test(sql)) { db.query = query; await payouts.tick(); }
      return query.call(db, sql, params);
    };
    try {
      assert.strictEqual((await speedUp(q.id, 'second owner')).status, 200);
    } finally { db.query = query; }
    const mid = await wd(q.id);
    assert.deepStrictEqual([mid.stuck_at, !!mid.speed_up_requested_at], [null, true], 'not stuck, yet a speed-up is requested');
    await payouts.tick();
    const r = await wd(q.id);
    assert.strictEqual(r.prior_hashes.length, 2, 'signed a third time within one stuck period');
    const [a, b, c] = [row.raw_tx, C('base').seen.get(r.prior_hashes[1]), r.raw_tx].map(x => ethers.Transaction.from(x).maxFeePerGas);
    assert.ok(c > b && b > a);
    C('base').drop.clear(); await payouts.tick(); mine('base'); await payouts.tick();
    assert.strictEqual((await wd(q.id)).status, 'sent');
    assert.strictEqual(minedTo('base', p.R.wallet).length, 1);
  });

  /* ───────────────────────────── variants that held ───────────────────────────── */

  await t.test('(held) Speed up keeps the transfer: same token, recipient, amount, nonce and chain, though the account\'s wallet changed and the signer\'s populateTransaction answers another nonce', async () => {
    await reset();
    const p = await pair(); await earn(p, 30);
    const { q, row } = await stuckOnBase(p);
    await db.query('UPDATE accounts SET wallet = $2 WHERE id = $1', [p.R.id, ethers.Wallet.createRandom().address.toLowerCase()]);
    assert.strictEqual((await speedUp(q.id)).status, 200);
    hooks.nonce = 41; // the signer's own fill-in names another nonce: only its fees are used
    await payouts.tick();
    hooks.nonce = null;
    const [b, a] = [ethers.Transaction.from(row.raw_tx), ethers.Transaction.from((await wd(q.id)).raw_tx)];
    assert.deepStrictEqual([a.to, a.data, a.nonce, a.chainId, a.value, a.gasLimit], [b.to, b.data, b.nonce, b.chainId, b.value, b.gasLimit]);
    assert.strictEqual(transferOf((await wd(q.id)).raw_tx).to, p.R.wallet);
    assert.ok(a.maxFeePerGas > b.maxFeePerGas && a.maxPriorityFeePerGas > b.maxPriorityFeePerGas);
  });

  await t.test('(held) two speed-ups and the original mined last: every hash is checked (prior_hashes is a list of lower-case hashes), paid once', async () => {
    await reset();
    const p = await pair(); await earn(p, 30);
    const { q, row, kept } = await stuckOnBase(p);
    assert.strictEqual((await speedUp(q.id)).status, 200);
    await payouts.tick(); // re-signed; refused by the nodes too (the fee rose further)
    const h2 = (await wd(q.id)).tx_hash;
    assert.strictEqual((await speedUp(q.id)).status, 409, 'not stuck now: no second request until it is');
    await backdateSent(q.id, 31); await payouts.tick();
    assert.strictEqual((await speedUp(q.id)).status, 200);
    await payouts.tick();
    const r = await wd(q.id);
    assert.deepStrictEqual(r.prior_hashes, [row.tx_hash, h2]);
    assert.ok(r.prior_hashes.every(h => /^0x[0-9a-f]{64}$/.test(h)));
    // The original, kept by a node, is the one mined.
    C('base').drop.clear(); C('base').pool.set(0, kept); mine('base');
    assert.strictEqual((await neverLanded(q.id)).status, 409, 'a prior hash has a receipt');
    await payouts.tick();
    const done = await wd(q.id);
    assert.deepStrictEqual([done.status, done.tx_hash], ['sent', row.tx_hash]);
    assert.strictEqual(minedTo('base', p.R.wallet).length, 1, 'paid once');
  });

  await t.test('(held) a re-sign after the original was already mined (mined between the check and the signing): "nonce too low", then paid once with the original\'s hash', async () => {
    await reset();
    const p = await pair(); await earn(p, 30);
    const { q, row, kept } = await stuckOnBase(p);
    assert.strictEqual((await speedUp(q.id)).status, 200);
    hooks.onPopulate = () => { C('base').drop.clear(); C('base').pool.set(0, kept); mine('base'); };
    await payouts.tick();
    assert.deepStrictEqual((await wd(q.id)).prior_hashes, [row.tx_hash]);
    await payouts.tick();
    const done = await wd(q.id);
    assert.deepStrictEqual([done.status, done.tx_hash], ['sent', row.tx_hash]);
    assert.strictEqual(minedTo('base', p.R.wallet).length, 1);
  });

  await t.test('(held) a restart mid speed-up: a signing error records nothing (retried), a lost broadcast is sent again from the record, and it is paid once', async () => {
    await reset();
    const p = await pair(); await earn(p, 30);
    const { q, row } = await stuckOnBase(p);
    assert.strictEqual((await speedUp(q.id)).status, 200);
    hooks.signFail = true;
    await payouts.tick();
    const r1 = await wd(q.id);
    assert.deepStrictEqual([r1.tx_hash, r1.prior_hashes, !!r1.speed_up_requested_at], [row.tx_hash, [], true], 'nothing recorded; still requested');
    C('base').drop.clear(); C('base').reject = 'ECONNRESET'; C('base').rejectOnce = true; // the speed-up's broadcast is lost
    await payouts.tick();
    const r2 = await wd(q.id);
    assert.deepStrictEqual(r2.prior_hashes, [row.tx_hash]);
    assert.strictEqual(C('base').pool.size, 0);
    await payouts.tick(); // broadcast again, the recorded speed-up
    assert.strictEqual(C('base').pool.get(0), r2.raw_tx);
    mine('base'); await payouts.tick();
    assert.deepStrictEqual([(await wd(q.id)).status, (await wd(q.id)).tx_hash], ['sent', r2.tx_hash]);
    assert.strictEqual(minedTo('base', p.R.wallet).length, 1);
  });

  await t.test('(held) "never landed" is refused while a replaced transaction at the same nonce can still be mined, and when a lagging node\'s count is behind the payout\'s own mined transaction', async () => {
    await reset();
    const p = await pair(); await earn(p, 30);
    const { q } = await stuckOnBase(p);
    assert.strictEqual((await speedUp(q.id)).status, 200);
    await payouts.tick();
    await backdateSent(q.id, 31); await payouts.tick();
    const r = await neverLanded(q.id);
    assert.strictEqual(r.status, 409);
    assert.match(r.body.message, /still open/);
    // Mined, receipt not served, and the count read from a node one block behind: refused.
    C('base').drop.clear(); const raw = (await wd(q.id)).raw_tx; C('base').pool.set(0, raw); mine('base');
    C('base').hide.add(ethers.keccak256(raw)); C('base').countLag = 1;
    assert.strictEqual((await neverLanded(q.id)).status, 409);
    C('base').hide.clear(); C('base').countLag = 0;
    await payouts.tick();
    assert.strictEqual((await wd(q.id)).status, 'sent');
    assert.strictEqual(minedTo('base', p.R.wallet).length, 1);
  });

  await t.test('(held) the chain hold: a stuck SOL payout holds every SOL payout (EVM chains go on) until the owner settles it; it alerts once and isn\'t released by time', async () => {
    await reset();
    const p = await pair({ solana: true }); await earn(p, 90);
    solChain.drop = true;
    const s1 = await askSol(p, 30);
    await payouts.tick();
    await backdateSent(s1.id, 31); await payouts.tick();
    assert.ok((await wd(s1.id)).stuck_at);
    solChain.drop = false; solChain.height += 200; // its blockhash expired: it can't land now (it's still rebroadcast until the margin)
    const s2 = await askSol(p, 30);
    const e = await withdrawEvm(p, 30);
    for (let i = 0; i < 3; i++) { await db.query('UPDATE referral_withdrawals SET next_try_at = NULL'); await payouts.tick(); }
    await backdateSent(s1.id, 3 * 24 * 60); await db.query('UPDATE referral_withdrawals SET next_try_at = NULL'); await payouts.tick();
    assert.deepStrictEqual([(await wd(s2.id)).status, (await wd(e.id)).status], ['queued', 'sending']);
    assert.match((await wd(s2.id)).status_detail, /an earlier payout on this chain/);
    const { rows: [al] } = await db.query(`SELECT COUNT(*)::int AS n FROM monitor_alerts WHERE kind = 'referral_payouts' AND dedupe_key LIKE 'payout_stuck:%'`);
    assert.strictEqual(al.n, 1, 'one alert per owner');
    assert.strictEqual((await speedUp(s1.id)).status, 409, 'a SOL payout can\'t be sped up');
    solChain.height += 400;
    assert.strictEqual((await neverLanded(s1.id, 'blockhash expired, not found')).status, 200);
    await db.query('UPDATE referral_withdrawals SET next_try_at = NULL');
    await payouts.tick();
    assert.strictEqual((await wd(s2.id)).status, 'sending');
    assert.strictEqual(solPaidTo(p.s.address).length, 1);
  });

  await t.test('(held) two SOL withdrawals signed with the same blockhash and amount make the same transaction: the second isn\'t recorded under it (unique hash), and each is paid once', async () => {
    await reset();
    const p = await pair({ solana: true }); await earn(p, 60);
    solChain.fixedHash = b58encode(crypto.randomBytes(32));
    const s1 = await askSol(p, 30); const s2 = await askSol(p, 30);
    await payouts.tick();
    const [r1, r2] = [await wd(s1.id), await wd(s2.id)];
    assert.deepStrictEqual([r1.status, r2.status, r2.raw_tx], ['sending', 'queued', null]);
    assert.match(r2.status_detail, /duplicate key/);
    solChain.fixedHash = null;
    await db.query('UPDATE referral_withdrawals SET next_try_at = NULL');
    await payouts.tick(); await payouts.tick();
    assert.deepStrictEqual([(await wd(s1.id)).status, (await wd(s2.id)).status], ['sent', 'sent']);
    assert.strictEqual(solPaidTo(p.s.address).length, 2);
    assert.strictEqual((await referrals.balance(p.R.id)).withdrawn, 60);
  });

  await t.test('(held) the speed-up route: fresh admin only, POST only, only a stuck EVM payout, logged under the signing wallet', async () => {
    await reset();
    const p = await pair(); await earn(p, 30);
    const q = await withdrawEvm(p, 30);
    await payouts.tick();
    const path = `/v1/admin/referrals/withdrawals/${q.id}/speed-up`;
    assert.strictEqual((await speedUp(q.id)).status, 409, 'not stuck');
    C('base').pool.clear(); C('base').drop.add(0);
    await backdateSent(q.id, 31); await payouts.tick();
    assert.strictEqual((await call('GET', path, freshAdmin())).status, 404);
    assert.strictEqual((await call('POST', path, siwe.issueToken(p.R, { signer: p.R.wallet }), { reason: 'xyz' })).status, 403);
    assert.strictEqual((await call('POST', path, siwe.issueToken(admin, { signer: null }), { reason: 'xyz' })).status, 403, 'no signer: no admin');
    assert.strictEqual((await call('POST', path, siwe.issueToken(admin, { signer: ADMIN, signedAt: Math.floor(Date.now() / 1000) - 16 * 60 }), { reason: 'xyz' })).status, 401);
    assert.strictEqual((await call('POST', path, freshAdmin(), {})).status, 400, 'a reason is needed');
    assert.strictEqual((await call('POST', '/v1/admin/referrals/withdrawals/not-a-uuid/speed-up', freshAdmin(), { reason: 'xyz' })).status, 404);
    assert.strictEqual((await speedUp(q.id)).status, 200);
    const { rows } = await db.query('SELECT wallet, action FROM admin_log WHERE key = $1', [`referral_withdrawals:${q.id}`]);
    assert.deepStrictEqual(rows.map(x => [x.wallet, x.action]), [[ADMIN, 'referral_payout_speed_up']]);
  });
});
