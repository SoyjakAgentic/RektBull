/**
 * Security audit proofs for referral cash payouts (rewards/referrals.js, rewards/payouts.js and what feeds them).
 * Each test PASSES WHILE THE ISSUE EXISTS: it demonstrates the finding named in its title. Nothing here touches a
 * real key, network or funds: RPC, LI.FI, prices and the payout signers are replaced, as in test/referrals.test.js.
 *
 *   TEST_DATABASE_URL=postgres://rb:rb@localhost:5432/rektbull_test node --test test/referralsFable.test.js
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

test('referral payouts: audit proofs', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();

  // RPC stand-ins, set before anything that keeps its own reference to them (trade/positions.js does).
  const rpc = require('../src/providers/rpc');
  let evm = async (chain, method) => { throw new Error(`unexpected RPC ${method}`); };
  let sol = async method => { throw new Error(`unexpected Solana RPC ${method}`); };
  rpc.evmRpc = (...a) => evm(...a);
  rpc.solanaRpc = (...a) => sol(...a);
  const prices = require('../src/providers/prices');
  prices.usdPrice = async () => 150;

  const points = require('../src/rewards/points');
  const referrals = require('../src/rewards/referrals');
  const payouts = require('../src/rewards/payouts');
  const siwe = require('../src/auth/siwe');
  const { fromSeed } = require('../src/trade/solanaExecutor');
  const positions = require('../src/trade/positions');
  const proposals = require('../src/trade/proposals');

  const server = http.createServer(require('../src/app').createApp());
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { server.close(); await db.getPool().end(); });
  const call = async (method, path, token, body) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json().catch(() => null) };
  };

  /* ── helpers ── */
  const solKey = () => {
    const seed = crypto.randomBytes(32);
    const priv = crypto.createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8' });
    return { address: fromSeed(seed).address, sign: m => b58encode(crypto.sign(null, Buffer.from(m, 'utf8'), priv)) };
  };
  const ins = (wallet, solana = null) => db.query(
    `INSERT INTO accounts (wallet, solana_wallet, wallet_linked_at, solana_linked_at) VALUES ($1, $2, now() - interval '3 days', CASE WHEN $2::text IS NULL THEN NULL ELSE now() - interval '3 days' END) RETURNING *`, [wallet, solana],
  ).then(r => r.rows[0]);
  /** A referrer (EVM wallet, optionally a Solana one) with one referred account. */
  const pair = async ({ solana = false } = {}) => {
    const w = ethers.Wallet.createRandom(); const s = solana ? solKey() : null;
    const R = await ins(w.address.toLowerCase(), s?.address || null);
    const ew = ethers.Wallet.createRandom();
    const E = await ins(ew.address.toLowerCase());
    await referrals.attach(E, (await referrals.codeFor(R.id)).code);
    return { R, w, s, E, ew };
  };
  /** The referrer earns `usd` of referral cash from a real-looking fee, already past its hold. */
  const earn = async (p, usd) => {
    await points.credit({ accountId: p.E.id, source: 'perps', ref: crypto.randomUUID(), feeUsd: usd / 0.3 });
    await db.query(`UPDATE referral_cash SET available_at = now() - interval '1 minute' WHERE account_id IN ($1, $2)`, [p.R.id, p.E.id]);
  };
  const cash = async id => Number((await db.query('SELECT COALESCE(SUM(amount_usd), 0) AS c FROM referral_cash WHERE account_id = $1', [id])).rows[0].c);
  const wd = async id => (await db.query('SELECT * FROM referral_withdrawals WHERE id = $1', [id])).rows[0];
  const withdrawEvm = async (p, amount, asset = 'usdc_base') => {
    const pr = await referrals.prepareWithdrawal(p.R, { asset, amount_usd: amount });
    return referrals.confirmWithdrawal(p.R, pr.id, await p.w.signMessage(pr.message));
  };
  const reset = async () => {
    await db.query('DELETE FROM referral_withdrawals');
    evm = async (chain, method) => { throw new Error(`unexpected RPC ${method}`); };
    sol = async method => { throw new Error(`unexpected Solana RPC ${method}`); };
  };
  const transferOf = raw => {
    const tx = ethers.Transaction.from(raw);
    const [to, amount] = new ethers.Interface(['function transfer(address,uint256)']).decodeFunctionData('transfer', tx.data);
    return { to: to.toLowerCase(), amount, nonce: tx.nonce, token: tx.to.toLowerCase(), hash: tx.hash };
  };

  // The payout wallets (test keys), and a tiny chain that the EVM one talks to.
  const payoutEvm = ethers.Wallet.createRandom();
  const payoutSol = fromSeed(crypto.randomBytes(32));
  const chain = { mined: new Map(), pool: new Map(), minedCount: 0, failSends: 0, tokenBalance: () => 10n ** 30n };
  const pendingNonce = () => { let n = chain.minedCount; while (chain.pool.has(n)) n++; return n; };
  const mine = () => { while (chain.pool.has(chain.minedCount)) { const raw = chain.pool.get(chain.minedCount); chain.pool.delete(chain.minedCount); chain.mined.set(ethers.keccak256(raw), raw); chain.minedCount++; } };
  const chainRpc = async (name, method, params) => {
    if (method === 'eth_call') return ethers.toBeHex(chain.tokenBalance(name), 32);
    if (method === 'eth_getBalance') return ethers.toBeHex(10n ** 18n);
    if (method === 'eth_getTransactionReceipt') return chain.mined.has(params[0]) ? { status: '0x1' } : null;
    if (method === 'eth_sendRawTransaction') {
      if (chain.failSends > 0) { chain.failSends--; throw new Error('503 from the RPC'); }
      const n = ethers.Transaction.from(params[0]).nonce;
      if (n < chain.minedCount) throw new Error('nonce too low');
      if (chain.pool.has(n)) { if (chain.pool.get(n) === params[0]) return ethers.keccak256(params[0]); throw new Error('replacement transaction underpriced'); }
      chain.pool.set(n, params[0]);
      return ethers.keccak256(params[0]);
    }
    throw new Error(`unexpected RPC ${method}`);
  };
  payouts.setSigners({
    // As ethers' own populateTransaction does: the nonce is the node's pending count for the payout wallet.
    evm: { provider: {}, getAddress: async () => payoutEvm.address, populateTransaction: async tx => ({ ...tx, nonce: pendingNonce(), gasLimit: 80000n, maxFeePerGas: 2n, maxPriorityFeePerGas: 1n, type: 2 }), signTransaction: tx => payoutEvm.signTransaction(tx) },
    solana: payoutSol,
  });

  await ins(ADMIN);

  /* ───────────────────────────────────────────────────────────────────────────────────────────────────────────── */

  await t.test('F1 (Critical) fee inflation: a trade proposal is confirmed by ANY transaction that moved 1 unit of the token, and its planned 1% fee becomes referral cash that is paid out', async () => {
    await reset();
    const p = await pair();
    const WETH = '0x4200000000000000000000000000000000000006';
    const TRANSFER = ethers.id('Transfer(address,address,uint256)');
    const pad = a => ethers.zeroPadValue(a, 32);
    // An unrelated transaction: someone sends the attacker's wallet 1 wei of WETH. No swap, no fee to RektBull.
    const dustHash = ethers.hexlify(crypto.randomBytes(32));
    const dustReceipt = { status: '0x1', logs: [{ address: WETH, topics: [TRANSFER, pad('0x' + '77'.repeat(20)), pad(p.E.wallet)], data: ethers.toBeHex(1n, 32) }] };
    evm = async (c, method, params) => (method === 'eth_getTransactionReceipt' && params[0] === dustHash ? dustReceipt : chainRpc(c, method, params));

    // What proposals.approve() stores for a $50,000 buy (its only money check is that the wallet holds the USDC when
    // the quote is made, trade/zeroex.js:52; the per-trade amount is the user's own setting, trade/rules.js:80).
    const approved = async () => {
      const id = crypto.randomUUID();
      await db.query(
        `INSERT INTO trade_proposals (id, account_id, wallet, chain, side, token, base, amount_usd, status, plan, calls, approved_at)
         VALUES ($1, $2, $3, 'base', 'buy', $4, 'USDC', 50000, 'approved', $5, '[]', now())`,
        [id, p.E.id, p.E.wallet, WETH, JSON.stringify({ summary: { fee: { pct: 1, asset: 'USDC', amount: '500', usd: 500 } } })],
      );
      return id;
    };
    // The referred account never sends the swap. It reports the dust transfer's hash instead, for two proposals.
    for (let i = 0; i < 2; i++) {
      const id = await approved();
      await proposals.submitted({ id: p.E.id, wallet: p.E.wallet }, id, dustHash);
      await positions.tick();
      assert.strictEqual((await db.query('SELECT status FROM trade_proposals WHERE id = $1', [id])).rows[0].status, 'confirmed');
    }
    // $1,000 of fees "earned" with nothing paid: $300 cash to the referrer, $100 to the referred account (same person).
    assert.strictEqual(await cash(p.R.id), 300);
    assert.strictEqual(await cash(p.E.id), 100);

    // After the 24-hour hold it is real money: within the default limits, no review, straight out of the payout wallet.
    await db.query(`UPDATE referral_cash SET available_at = now() - interval '1 minute' WHERE account_id = $1`, [p.R.id]);
    const q = await withdrawEvm(p, 300);
    assert.strictEqual(q.status, 'queued', 'under $500: not even reviewed');
    await payouts.tick();
    const row = await wd(q.id);
    assert.strictEqual(row.status, 'sending');
    const sent = transferOf(row.raw_tx);
    assert.strictEqual(sent.to, p.R.wallet);
    assert.strictEqual(sent.amount, 300_000000n, '$300 of USDC signed by the payout key for fees that were never paid');
    mine();
  });

  await t.test('F2 (High) fee inflation: a LI.FI cross-chain swap is marked delivered by someone else\'s LI.FI transaction, and its quoted fee becomes referral cash', async () => {
    await reset();
    const p = await pair();
    const crosschain = require('../src/trade/crosschain');
    const { rows: [swap] } = await db.query(
      `INSERT INTO crosschain_swaps (account_id, provider, why, from_chain, to_chain, from_token, to_token, sender, recipient, amount_in, amount_in_usd, expected_out, min_out,
         fee_bps, fee_amount, fee_token, fee_chain, fee_usd, calls, checks)
       VALUES ($1, 'lifi', 'Relay could not quote it', 'base', 'arbitrum', $2, $3, $4, $4, '100000000000', 100000, '99000000000', '98000000000', 50, '500000000', $2, 'base', 500, '[]', '[]') RETURNING *`,
      [p.E.id, crosschain.CHAINS.base.tokens.USDC[0], crosschain.CHAINS.arbitrum.tokens.USDC[0], p.E.wallet],
    );
    // A stranger's finished LI.FI transfer on the same route (any explorer lists them): another sender, $1, no RektBull fee.
    const foreign = ethers.hexlify(crypto.randomBytes(32));
    const asked = [];
    require('../src/providers/lifi').setTransport(async (path, params) => {
      asked.push({ path, params });
      return { status: 'DONE', substatus: 'COMPLETED', fromAddress: '0x' + '99'.repeat(20), toAddress: '0x' + '99'.repeat(20), sending: { txHash: foreign, amount: '1000000', chainId: 8453 }, receiving: { txHash: '0x' + 'ab'.repeat(32), amount: '990000' }, metadata: { integrator: 'someone-else' } };
    });
    await crosschain.submitted({ id: p.E.id, wallet: p.E.wallet }, swap.id, foreign);
    const after = await crosschain.get({ id: p.E.id, wallet: p.E.wallet }, swap.id);
    assert.strictEqual(after.status, 'success');
    assert.strictEqual(asked[0].params.txHash, foreign, 'only the hash and the two chains are asked about: not the sender, the amount or the integrator');
    assert.strictEqual(await cash(p.R.id), 150, '30% of a $500 fee nobody paid');
    assert.strictEqual(await cash(p.E.id), 50);
  });

  await t.test('F3 (High) an old (stolen) admin session passes "a signature from the last 15 minutes": /v1/auth/unlink hands back a brand-new token without any signature', async () => {
    await reset();
    const { rows: [admin] } = await db.query('SELECT * FROM accounts WHERE wallet = $1', [ADMIN]);
    const now = Math.floor(Date.now() / 1000);
    const stolen = jwt.sign({ sub: String(admin.id), wallet: ADMIN, iat: now - 2 * 86400 }, 'test-secret', { expiresIn: '7d' }); // signed in two days ago
    const change = { payout_daily_usd: 10000000, user_daily_usd: 10000000, review_usd: 10000000, flag_daily_usd: 10000000, reason: 'raised' };
    const refused = await call('PUT', '/v1/admin/referrals/limits', stolen, change);
    assert.strictEqual(refused.status, 401);
    assert.strictEqual(refused.body.error, 'sign_in_again');

    // No wallet signs anything: the admin has no Solana wallet, so "unlink" changes nothing and returns a new session.
    const fresh = await call('POST', '/v1/auth/unlink', stolen, { kind: 'solana' });
    assert.strictEqual(fresh.status, 200);
    assert.ok(jwt.decode(fresh.body.token).iat >= now, 'issued now');

    const done = await call('PUT', '/v1/admin/referrals/limits', fresh.body.token, change);
    assert.strictEqual(done.status, 200);
    assert.strictEqual(done.body.payout_daily_usd, 10000000, 'the all-accounts daily cap is now $10,000,000');
    assert.strictEqual(done.body.review_usd, 10000000, 'and nothing is reviewed');
    // Any account can be given no limit, a partner rate, be unfrozen, and held withdrawals released, the same way.
    const p = await pair();
    const lim = await call('PUT', `/v1/admin/referrals/${p.R.id}/limit`, fresh.body.token, { unlimited: true, reason: 'mine' });
    assert.strictEqual(lim.status, 200);
    assert.strictEqual(lim.body.daily_limit_usd, null);
    // And the session never ends: each call returns another 7-day token.
    const again = await call('POST', '/v1/auth/unlink', fresh.body.token, { kind: 'solana' });
    assert.strictEqual(again.status, 200);
    assert.ok(jwt.decode(again.body.token).exp > jwt.decode(stolen).exp);

    await require('../src/admin/settings').set('referrals', null, { wallet: ADMIN, action: 'referral_limits_default', reason: 'test: back to the defaults' });
  });

  await t.test('F4 (Medium) paid twice: a SOL payout that landed is marked "never landed" on one empty status answer, its amount comes back, and the user is paid again', async () => {
    await reset();
    const p = await pair({ solana: true });
    await earn(p, 20);
    // A tiny Solana: transactions land when broadcast; a lagging RPC node answers "unknown signature" for a while.
    const landed = new Map(); let lagging = false; let height = 900; let blockhash = 5;
    evm = chainRpc;
    sol = async (method, params) => {
      if (method === 'getBalance') return { value: 10n ** 11n };
      if (method === 'getLatestBlockhash') return { value: { blockhash: b58encode(Buffer.alloc(32, blockhash++)), lastValidBlockHeight: height + 100 } };
      if (method === 'sendTransaction') { const wire = Buffer.from(params[0], 'base64'); landed.set(b58encode(wire.subarray(1, 65)), wire); return 'ok'; }
      if (method === 'getSignatureStatuses') return { value: [!lagging && landed.has(params[0][0]) ? { confirmationStatus: 'finalized', err: null } : null] };
      if (method === 'getBlockHeight') return height;
      throw new Error(`unexpected Solana RPC ${method}`);
    };
    const ask = async usd => { const pr = await referrals.prepareWithdrawal(p.R, { asset: 'sol', amount_usd: usd }); return referrals.confirmWithdrawal(p.R, pr.id, p.s.sign(pr.message)); };

    const w1 = await ask(15);
    await payouts.tick(); // signed, recorded, broadcast: it lands
    const first = await wd(w1.id);
    assert.strictEqual(first.status, 'sending');
    assert.ok(landed.has(first.tx_hash), 'the transfer is onchain');

    // The next check comes after the blockhash's last valid height (payouts were paused, the service restarted, or the
    // queue was slow), and the status call reaches a node that doesn't know the signature (behind, or without history).
    lagging = true; height = 1101;
    await payouts.tick();
    const failed = await wd(w1.id);
    assert.strictEqual(failed.status, 'failed');
    assert.match(failed.status_detail, /never landed/);
    lagging = false;
    await payouts.tick(); // the node has caught up, but a failed withdrawal is never looked at again
    assert.strictEqual((await wd(w1.id)).status, 'failed');
    assert.strictEqual((await referrals.balance(p.R.id)).withdrawable, 20, 'the $15 that was paid counts as available again');

    const w2 = await ask(15);
    await payouts.tick();
    await payouts.tick();
    const second = await wd(w2.id);
    assert.strictEqual(second.status, 'sent');
    assert.notStrictEqual(second.tx_hash, first.tx_hash);
    // Two different transfers of 0.1 SOL ($15 each) to the same wallet are onchain; the books say $15, with $5 still to come.
    const lamportsTo = wire => ({ to: b58encode(wire.subarray(65 + 4 + 32, 65 + 4 + 64)), lamports: wire.readBigUInt64LE(wire.length - 8) });
    assert.deepStrictEqual(lamportsTo(landed.get(first.tx_hash)), { to: p.s.address, lamports: 100000000n });
    assert.deepStrictEqual(lamportsTo(landed.get(second.tx_hash)), { to: p.s.address, lamports: 100000000n });
    const b = await referrals.balance(p.R.id);
    assert.strictEqual(b.withdrawn, 15);
    assert.strictEqual(b.withdrawable, 5, '$30 paid out of $20 earned, and $5 more can still be withdrawn');
  });

  await t.test('F5 (Medium) a stolen session alone withdraws: it links its own Solana wallet (only the new wallet signs), waits 48 hours, and that wallet "signs for itself"', async () => {
    await reset();
    const victim = await pair(); // an EVM wallet only, like most accounts
    await earn(victim, 40);
    const session = siwe.issueToken(victim.R); // all the attacker has: the session token, never the victim's key
    const mine = solKey();
    evm = chainRpc;
    const sentSol = [];
    sol = async (method, params) => {
      if (method === 'getBalance') return { value: 10n ** 11n };
      if (method === 'getLatestBlockhash') return { value: { blockhash: b58encode(Buffer.alloc(32, 9)), lastValidBlockHeight: 5000 } };
      if (method === 'sendTransaction') { sentSol.push(Buffer.from(params[0], 'base64')); return 'ok'; }
      if (method === 'getSignatureStatuses') return { value: [null] };
      if (method === 'getBlockHeight') return 100;
      throw new Error(`unexpected Solana RPC ${method}`);
    };

    const ch = await call('POST', '/v1/auth/link/nonce', session, { address: mine.address, kind: 'solana' });
    assert.strictEqual(ch.status, 200);
    const linked = await call('POST', '/v1/auth/link/verify', session, { challenge_id: ch.body.challenge_id, signature: mine.sign(ch.body.message) });
    assert.strictEqual(linked.status, 200);
    assert.strictEqual(linked.body.account.solana_wallet, mine.address);
    const token = linked.body.token; // and a new 7-day session with it, so the 48 hours are no obstacle

    const early = await call('POST', '/v1/referrals/withdrawals', token, { asset: 'sol' });
    assert.strictEqual(early.status, 409);
    assert.strictEqual(early.body.error, 'wallet_too_new', 'the only control: a delay. Nothing tells the victim, and nothing asks their wallet');
    await db.query(`UPDATE accounts SET solana_linked_at = now() - interval '49 hours' WHERE id = $1`, [victim.R.id]); // two days pass

    const pr = await call('POST', '/v1/referrals/withdrawals', token, { asset: 'sol' });
    assert.strictEqual(pr.status, 201);
    assert.strictEqual(pr.body.to_address, mine.address);
    assert.strictEqual(pr.body.amount_usd, 40);
    const done = await call('POST', `/v1/referrals/withdrawals/${pr.body.id}/sign`, token, { signature: mine.sign(pr.body.message) });
    assert.strictEqual(done.status, 200);
    assert.strictEqual(done.body.status, 'queued');
    await payouts.tick();
    assert.strictEqual(sentSol.length, 1);
    assert.strictEqual(b58encode(sentSol[0].subarray(65 + 4 + 32, 65 + 4 + 64)), mine.address, 'the victim\'s whole balance, to the attacker\'s wallet');
    assert.strictEqual((await referrals.balance(victim.R.id)).withdrawable, 0);
  });

  await t.test('F6 (Low) payouts stop for everyone: ten queued withdrawals that can\'t be sent (an asset whose float is empty) fill the sender\'s window, and nothing behind them is ever tried', async () => {
    await reset();
    chain.tokenBalance = name => (name === 'bsc' ? 0n : 10n ** 30n); // the BNB Chain float is empty; Base has plenty
    evm = chainRpc;
    const blockers = [];
    for (let i = 0; i < 10; i++) { const p = await pair(); await earn(p, 6); blockers.push(await withdrawEvm(p, 5, 'usdt_bsc')); }
    const honest = await pair(); await earn(honest, 50);
    const q = await withdrawEvm(honest, 50, 'usdc_base');
    for (let i = 0; i < 3; i++) await payouts.tick();
    for (const b of blockers) assert.match((await wd(b.id)).status_detail, /waiting for the payout wallet to be topped up/);
    const row = await wd(q.id);
    assert.strictEqual(row.status, 'queued');
    assert.match(row.status_detail, /goes out within a minute or two/, 'never even looked at: $50 of blockers hold up every payout in every asset');
    chain.tokenBalance = () => 10n ** 30n;
  });

  await t.test('F7 (Low) a withdrawal stuck forever: after one failed broadcast, the next payout is signed with the same nonce; one of the two can never confirm and never fails', async () => {
    await reset();
    evm = chainRpc;
    const a = await pair(); await earn(a, 30);
    const b = await pair(); await earn(b, 30);
    const qa = await withdrawEvm(a, 30);
    const qb = await withdrawEvm(b, 30);
    chain.failSends = 1; // the RPC drops one broadcast (payouts.js logs it and goes on)
    await payouts.tick();
    const [ra, rb] = [await wd(qa.id), await wd(qb.id)];
    assert.strictEqual(ra.status, 'sending'); assert.strictEqual(rb.status, 'sending');
    assert.strictEqual(transferOf(ra.raw_tx).nonce, transferOf(rb.raw_tx).nonce, 'two different payouts signed with one nonce: only one can ever be mined');
    mine();
    for (let i = 0; i < 5; i++) { await payouts.tick(); mine(); }
    assert.strictEqual((await wd(qb.id)).status, 'sent');
    const stuck = await wd(qa.id);
    assert.strictEqual(stuck.status, 'sending', 'broadcast again every tick ("nonce too low"), for ever');
    const bal = await referrals.balance(a.R.id);
    assert.strictEqual(bal.pending, 30);
    assert.strictEqual(bal.withdrawable, 0, 'the user\'s $30 is neither paid nor available again');
    await assert.rejects(referrals.prepareWithdrawal(a.R, { asset: 'usdc_base', amount_usd: 30 }), /Nothing to withdraw|ready to withdraw|least you can withdraw/);
  });

  await t.test('F8 (Low) freezing an account doesn\'t stop a withdrawal it already queued: the payout job never looks at the freeze', async () => {
    await reset();
    evm = chainRpc;
    const p = await pair(); await earn(p, 100);
    const q = await withdrawEvm(p, 100);
    assert.strictEqual(q.status, 'queued');
    await referrals.setFrozen(p.R.id, true, { wallet: ADMIN, reason: 'wash trading: stop its payouts' });
    await assert.rejects(referrals.prepareWithdrawal(p.R, { asset: 'usdc_base', amount_usd: 5 }), /paused while it's reviewed/);
    await payouts.tick();
    const row = await wd(q.id);
    assert.strictEqual(row.status, 'sending');
    assert.strictEqual(transferOf(row.raw_tx).amount, 100_000000n, 'the frozen account\'s $100 was signed and broadcast anyway');
  });
});
