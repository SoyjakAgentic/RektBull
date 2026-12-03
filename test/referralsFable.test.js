/**
 * The Fable 5.2 audit of referral cash payouts (rewards/referrals.js, rewards/payouts.js and what feeds them): each of
 * its eight proofs, turned into a regression test that asserts the fixed behaviour (docs/AUDIT_BRIEF.md, "Referral
 * payouts audit"). Nothing here touches a real key, network or funds: RPC, LI.FI, prices and the payout signers are
 * replaced, as in test/referrals.test.js.
 *
 *   TEST_DATABASE_URL=postgres://rb:rb@localhost:5432/rektbull_test node --test test/referralsFable.test.js
 */
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const http = require('http');

const DB = process.env.TEST_DATABASE_URL;
const ADMIN = '0x00000000000000000000000000000000000ad417';
// RPC endpoints of our own (the calls themselves are stood in for below): tracing asks only these.
Object.assign(process.env, { JWT_SECRET: 'test-secret', DATABASE_URL: DB || '', ADMIN_WALLETS: ADMIN, RPC_URLS_BASE: 'http://rpc.test', RPC_URLS_BSC: 'http://rpc.test', RPC_URLS_SOLANA: 'http://rpc.test' });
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
  prices.coinbasePrice = async () => 150;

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
  const chain = { mined: new Map(), pool: new Map(), others: new Map(), minedCount: 0, failSends: 0, tokenBalance: () => 10n ** 30n }; // others: transactions not RektBull's
  const pendingNonce = () => { let n = chain.minedCount; while (chain.pool.has(n)) n++; return n; };
  const mine = () => { while (chain.pool.has(chain.minedCount)) { const raw = chain.pool.get(chain.minedCount); chain.pool.delete(chain.minedCount); chain.mined.set(ethers.keccak256(raw), raw); chain.minedCount++; } };
  const chainRpc = async (name, method, params) => {
    if (method === 'eth_call') return ethers.toBeHex(chain.tokenBalance(name), 32);
    if (method === 'eth_getBalance') return ethers.toBeHex(10n ** 18n);
    if (method === 'eth_getTransactionReceipt') return chain.mined.has(params[0]) || chain.others.has(params[0]) ? { status: '0x1' } : null;
    if (method === 'eth_getTransactionByHash') return chain.others.get(params[0]) || null;
    if (method === 'eth_blockNumber') return ethers.toBeHex(chain.minedCount + 100);
    if (method === 'eth_getTransactionCount') return ethers.toBeHex(params[1] === 'pending' ? pendingNonce() : chain.minedCount);
    if (method === 'debug_traceTransaction') throw new Error('the method debug_traceTransaction does not exist/is not available');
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
    // As ethers' own populateTransaction does: the nonce given, else the node's pending count for the payout wallet.
    evm: { provider: {}, getAddress: async () => payoutEvm.address, populateTransaction: async tx => ({ ...tx, nonce: tx.nonce ?? pendingNonce(), gasLimit: 80000n, maxFeePerGas: 2n, maxPriorityFeePerGas: 1n, type: 2 }), signTransaction: tx => payoutEvm.signTransaction(tx) },
    solana: payoutSol,
  });

  await ins(ADMIN);

  /* ───────────────────────────────────────────────────────────────────────────────────────────────────────────── */

  await t.test('F1 (Critical, fixed) a trade confirms only with the transaction RektBull prepared, and its fee counts only as far as the chain shows it paid', async () => {
    await reset();
    const p = await pair();
    const WETH = '0x4200000000000000000000000000000000000006';
    const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
    const FEE = '0x' + 'fe'.repeat(20);
    const AH = '0x0000000000001ff3684f28c67538d4d072c22734';
    const TRANSFER = ethers.id('Transfer(address,address,uint256)');
    const pad = a => ethers.zeroPadValue(a, 32);
    const log = (token, from, to, amount) => ({ address: token, topics: [TRANSFER, pad(from), pad(to)], data: ethers.toBeHex(amount, 32) });
    const txs = new Map(); // hash -> { tx, receipt }
    const traces = new Map(); // hash -> callTracer's tree (none: the node can't trace it)
    evm = async (c, method, params) => {
      if (method === 'debug_traceTransaction' && traces.has(params[0])) return traces.get(params[0]);
      if (method === 'eth_getTransactionReceipt' && txs.has(params[0])) return txs.get(params[0]).receipt;
      if (method === 'eth_getTransactionByHash' && txs.has(params[0])) return txs.get(params[0]).tx;
      return chainRpc(c, method, params);
    };
    const swapData = '0x2213bc0b' + crypto.randomBytes(64).toString('hex') + FEE.slice(2).padStart(64, '0');
    const fee = (o = {}) => ({ pct: 1, asset: 'USDC', amount: '500', usd: 500, raw: '500000000', token: USDC, recipient: FEE, ...o });
    const approved = async (planFee = fee(), calls = [{ step: 'swap', to: AH, data: swapData, value: '0x0' }]) => {
      const id = crypto.randomUUID();
      await db.query(
        `INSERT INTO trade_proposals (id, account_id, wallet, chain, side, token, base, amount_usd, status, plan, calls, approved_at)
         VALUES ($1, $2, $3, 'base', 'buy', $4, 'USDC', 50000, 'approved', $5, $6, now())`,
        [id, p.E.id, p.E.wallet, WETH, JSON.stringify({ summary: { fee: planFee } }), JSON.stringify({ chainId: '0x2105', from: p.E.wallet, calls, confirm_step: 'swap' })],
      );
      return id;
    };
    const status = async id => (await db.query('SELECT status, error, fee_paid_usd, fee_tx_hash FROM trade_proposals WHERE id = $1', [id])).rows[0];
    const sendAs = async (id, hash, tx, logs, steps, trace) => {
      txs.set(hash, { tx, receipt: { status: '0x1', logs } });
      if (trace) traces.set(hash, trace === true ? { type: 'CALL', from: tx.from, to: tx.to, input: tx.input, value: tx.value || '0x0', logs, calls: [] } : trace);
      await proposals.submitted({ id: p.E.id, wallet: p.E.wallet }, id, hash, null, steps); await positions.tick(); return status(id);
    };

    // The proof: someone sends the wallet 1 wei of WETH, and that hash is reported for two $50,000 proposals.
    const dust = ethers.hexlify(crypto.randomBytes(32));
    for (let i = 0; i < 2; i++) {
      const s = await sendAs(await approved(), dust, { from: '0x' + '77'.repeat(20), to: WETH, input: '0xa9059cbb' + '00'.repeat(64), value: '0x0' }, [log(WETH, '0x' + '77'.repeat(20), p.E.wallet, 1n)]);
      assert.strictEqual(s.status, 'failed');
      assert.match(s.error, /isn't the trade RektBull prepared/);
    }
    assert.strictEqual(await cash(p.R.id), 0, 'no fee was paid: nothing counts');
    assert.strictEqual(await cash(p.E.id), 0);

    // The prepared swap, sent by the wallet, but no fee reached the fee wallet: the trade confirms, the fee counts for nothing.
    const s1 = await sendAs(await approved(), ethers.hexlify(crypto.randomBytes(32)), { from: p.E.wallet, to: AH, input: swapData, value: '0x0' }, [log(WETH, AH, p.E.wallet, 10n ** 18n)]);
    assert.deepStrictEqual([s1.status, Number(s1.fee_paid_usd)], ['confirmed', 0]);
    assert.strictEqual(await cash(p.R.id), 0);
    // With the fee paid inside it (USDC to the fee wallet, as its trace shows): it counts, once.
    const paidHash = ethers.hexlify(crypto.randomBytes(32));
    const s2 = await sendAs(await approved(), paidHash, { from: p.E.wallet, to: AH, input: swapData, value: '0x0' }, [log(USDC, p.E.wallet, FEE, 500_000000n), log(WETH, AH, p.E.wallet, 10n ** 18n)], null, true);
    assert.deepStrictEqual([s2.status, Number(s2.fee_paid_usd), s2.fee_tx_hash], ['confirmed', 500, paidHash]);
    assert.strictEqual(await cash(p.R.id), 150, '30% of a fee that was paid');
    // The same hash for another proposal: refused.
    const s3 = await sendAs(await approved(), paidHash, { from: p.E.wallet, to: AH, input: swapData, value: '0x0' }, [log(USDC, p.E.wallet, FEE, 500_000000n), log(WETH, AH, p.E.wallet, 10n ** 18n)]);
    assert.strictEqual(s3.status, 'failed');
    assert.match(s3.error, /already confirmed this wallet's other trade/);
    assert.strictEqual(await cash(p.R.id), 150);

    // A native fee (ETH), paid inside 0x's swap: counts as the trace shows it sent to the fee wallet inside the wallet's call...
    const eth = fee({ asset: 'ETH', raw: String(10n ** 16n), token: '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', usd: 30 });
    const s4 = await sendAs(await approved(eth, [{ step: 'swap', to: AH, data: swapData, value: '0x56bc75e2d63100000' }]), ethers.hexlify(crypto.randomBytes(32)),
      { from: p.E.wallet, to: AH, input: swapData, value: '0x56bc75e2d63100000' }, [log(WETH, AH, p.E.wallet, 1n)], null,
      { type: 'CALL', from: p.E.wallet, to: AH, input: swapData, value: '0x56bc75e2d63100000', logs: [log(WETH, AH, p.E.wallet, 1n)], calls: [{ type: 'CALL', from: AH, to: FEE, input: '0x', value: ethers.toQuantity(10n ** 16n), calls: [] }] });
    assert.deepStrictEqual([s4.status, Number(s4.fee_paid_usd)], ['confirmed', 30]);
    // ...not from a batch no node can trace: unverified (no position, exits or fee)...
    const s5 = await sendAs(await approved(eth, [{ step: 'swap', to: AH, data: swapData, value: '0x1' }]), ethers.hexlify(crypto.randomBytes(32)),
      { from: p.E.wallet, to: p.E.wallet, input: '0x34fcd5be' + swapData.slice(2), value: '0x0' }, [log(WETH, AH, p.E.wallet, 1n)]);
    assert.deepStrictEqual([s5.status, s5.fee_paid_usd], ['unverified', null]);
    // ...nor from a Safe fee wallet's SafeReceived event alone: it could be anyone's payment in the same transaction
    // (re-review RR-A2). Traced, the wallet's own call shows what it paid (test/feeProofReReview.test.js).
    const safeReceived = { address: FEE, topics: [ethers.id('SafeReceived(address,uint256)'), pad(AH)], data: ethers.toBeHex(10n ** 16n, 32) };
    const s6 = await sendAs(await approved(eth, [{ step: 'swap', to: AH, data: swapData, value: '0x1' }]), ethers.hexlify(crypto.randomBytes(32)),
      { from: p.E.wallet, to: p.E.wallet, input: '0x34fcd5be' + swapData.slice(2), value: '0x0' }, [safeReceived, log(WETH, AH, p.E.wallet, 1n)]);
    assert.deepStrictEqual([s6.status, s6.fee_paid_usd], ['unverified', null]);
    // A four.meme buy paid in BNB, sent one step at a time: the fee is its own transfer, found by its step's hash.
    const curve = '0x87f27655' + crypto.randomBytes(96).toString('hex');
    const feeHash = ethers.hexlify(crypto.randomBytes(32));
    txs.set(feeHash, { tx: { from: p.E.wallet, to: FEE, input: '0x', value: ethers.toQuantity(5n * 10n ** 15n) }, receipt: { status: '0x1', logs: [] } });
    const swapHash = ethers.hexlify(crypto.randomBytes(32));
    const s7 = await sendAs(await approved(eth, [{ step: 'swap', to: AH, data: curve, value: '0x1' }, { step: 'fee', to: FEE, data: '0x', value: ethers.toQuantity(5n * 10n ** 15n) }]), swapHash,
      { from: p.E.wallet, to: AH, input: curve, value: '0x1' }, [log(WETH, AH, p.E.wallet, 1n)], { swap: swapHash, fee: feeHash });
    assert.deepStrictEqual([s7.status, Number(s7.fee_paid_usd), s7.fee_tx_hash], ['confirmed', 15, feeHash], 'half the planned fee reached the fee wallet: half counts');
    // A step hash that is a stranger's transaction (it paid RektBull a fee for their own trade): not this trade's.
    const strangers = ethers.hexlify(crypto.randomBytes(32));
    txs.set(strangers, { tx: { from: '0x' + '66'.repeat(20), to: FEE, input: '0x', value: ethers.toQuantity(10n ** 16n) }, receipt: { status: '0x1', logs: [] } });
    const swap8 = ethers.hexlify(crypto.randomBytes(32));
    const s8 = await sendAs(await approved(eth, [{ step: 'swap', to: AH, data: curve, value: '0x1' }, { step: 'fee', to: FEE, data: '0x', value: ethers.toQuantity(10n ** 16n) }]), swap8,
      { from: p.E.wallet, to: AH, input: curve, value: '0x1' }, [log(WETH, AH, p.E.wallet, 1n)], { swap: swap8, fee: strangers });
    assert.deepStrictEqual([s8.status, Number(s8.fee_paid_usd)], ['confirmed', 0]);
    // A fee step that never lands (cancelled in the wallet): the trade waits up to 10 minutes for it, then confirms without it.
    const swap9 = ethers.hexlify(crypto.randomBytes(32));
    const id9 = await approved(eth, [{ step: 'swap', to: AH, data: curve, value: '0x1' }, { step: 'fee', to: FEE, data: '0x', value: ethers.toQuantity(10n ** 16n) }]);
    const s9 = await sendAs(id9, swap9, { from: p.E.wallet, to: AH, input: curve, value: '0x1' }, [log(WETH, AH, p.E.wallet, 1n)], { swap: swap9, fee: ethers.hexlify(crypto.randomBytes(32)) });
    assert.strictEqual(s9.status, 'submitted', 'waiting for its fee step');
    await db.query(`UPDATE trade_proposals SET submitted_at = now() - interval '11 minutes' WHERE id = $1`, [id9]);
    await positions.tick();
    const s9b = await status(id9);
    assert.deepStrictEqual([s9b.status, Number(s9b.fee_paid_usd)], ['confirmed', 0]);
  });

  await t.test('F2 (High, fixed) a LI.FI swap counts as delivered only when LI.FI\'s record is this swap: its sender, recipient, token, amount and RektBull\'s integrator name', async () => {
    await reset();
    const p = await pair();
    const crosschain = require('../src/trade/crosschain');
    const make = async () => (await db.query(
      `INSERT INTO crosschain_swaps (account_id, provider, why, from_chain, to_chain, from_token, to_token, sender, recipient, amount_in, amount_in_usd, expected_out, min_out,
         fee_bps, fee_amount, fee_token, fee_chain, fee_usd, calls, checks)
       VALUES ($1, 'lifi', 'Relay could not quote it', 'base', 'arbitrum', $2, $3, $4, $4, '100000000000', 100000, '99000000000', '98000000000', 50, '500000000', $2, 'base', 500, '[]', '[]') RETURNING *`,
      [p.E.id, crosschain.CHAINS.base.tokens.USDC[0], crosschain.CHAINS.arbitrum.tokens.USDC[0], p.E.wallet],
    )).rows[0];
    let record;
    require('../src/providers/lifi').setTransport(async () => record);
    // A stranger's finished LI.FI transfer: another sender, $1, another integrator.
    const swap = await make();
    const foreign = ethers.hexlify(crypto.randomBytes(32));
    record = { status: 'DONE', substatus: 'COMPLETED', fromAddress: '0x' + '99'.repeat(20), toAddress: '0x' + '99'.repeat(20), sending: { txHash: foreign, amount: '1000000', chainId: 8453, token: { address: crosschain.CHAINS.base.tokens.USDC[0] } }, receiving: { txHash: '0x' + 'ab'.repeat(32), amount: '990000' }, metadata: { integrator: 'someone-else' } };
    await crosschain.submitted({ id: p.E.id, wallet: p.E.wallet }, swap.id, foreign);
    const after = await crosschain.get({ id: p.E.id, wallet: p.E.wallet }, swap.id);
    assert.strictEqual(after.status, 'failed');
    assert.match(after.status_detail || after.detail || '', /isn't this swap \(sent from 0x9999/);
    assert.strictEqual(await cash(p.R.id), 0, 'no fee counts');
    // Each field on its own is checked.
    const ok = { ...record, fromAddress: p.E.wallet, toAddress: p.E.wallet, sending: { ...record.sending, amount: '100000000000' }, metadata: { integrator: 'rektbull' } };
    const row = { ...swap, tx_hash: foreign };
    assert.strictEqual(crosschain.lifiMismatch(row, ok), null);
    assert.match(crosschain.lifiMismatch(row, { ...ok, sending: { ...ok.sending, amount: '99000000000' } }), /sending 99000000000/);
    assert.strictEqual(crosschain.lifiMismatch(row, { ...ok, sending: { ...ok.sending, amount: '99500000000' } }), null, 'the amount less RektBull\'s fee, as LI.FI may report it');
    assert.match(crosschain.lifiMismatch(row, { ...ok, metadata: { integrator: 'other' } }), /integrator other/);
    assert.match(crosschain.lifiMismatch(row, { ...ok, sending: { ...ok.sending, token: { address: '0x' + '12'.repeat(20) } } }), /sending 0x1212/);
    assert.match(crosschain.lifiMismatch(row, { ...ok, toAddress: '0x' + '98'.repeat(20) }), /delivered to/);
    assert.strictEqual(crosschain.lifiMismatch(row, { ...ok, status: 'PENDING', fromAddress: null }), null, 'on its way: nothing to judge yet');
    // The real one: the quoted call, sent by the wallet: delivered, and its fee counts.
    const mine = await make();
    const real = ethers.hexlify(crypto.randomBytes(32));
    const quoted = '0x' + crypto.randomBytes(120).toString('hex');
    await db.query('UPDATE crosschain_swaps SET calls = $2 WHERE id = $1', [mine.id, JSON.stringify({ calls: [{ step: 'swap', to: crosschain.LIFI_DIAMOND, data: quoted, value: '0x0' }] })]);
    evm = async (c, method, params) => {
      if (method === 'eth_getTransactionReceipt' && params[0] === real) return { status: '0x1', logs: [] };
      if (method === 'eth_getTransactionByHash' && params[0] === real) return { from: p.E.wallet, to: crosschain.LIFI_DIAMOND, input: quoted, value: '0x0' };
      return chainRpc(c, method, params);
    };
    record = { ...ok, sending: { ...ok.sending, txHash: real } };
    await crosschain.submitted({ id: p.E.id, wallet: p.E.wallet }, mine.id, real);
    assert.strictEqual((await crosschain.get({ id: p.E.id, wallet: p.E.wallet }, mine.id)).status, 'success');
    assert.strictEqual(await cash(p.R.id), 150);
  });

  await t.test('F3 (High, fixed) an old (stolen) admin session stays refused: an unlink needs a fresh signature, and the token it returns keeps the old signing time and expiry', async () => {
    await reset();
    const { rows: [admin] } = await db.query('SELECT * FROM accounts WHERE wallet = $1', [ADMIN]);
    const now = Math.floor(Date.now() / 1000);
    const stolen = jwt.sign({ sub: String(admin.id), wallet: ADMIN, sw: ADMIN, sat: now - 2 * 86400, iat: now - 2 * 86400 }, 'test-secret', { expiresIn: '7d' }); // signed in two days ago
    const change = { payout_daily_usd: 10000000, user_daily_usd: 10000000, review_usd: 10000000, flag_daily_usd: 10000000, reason: 'raised' };
    assert.strictEqual((await call('PUT', '/v1/admin/referrals/limits', stolen, change)).status, 401);
    const unlinked = await call('POST', '/v1/auth/unlink', stolen, { kind: 'solana' });
    assert.strictEqual(unlinked.status, 401);
    assert.strictEqual(unlinked.body.error, 'sign_in_again');
    // A token re-issued some other way without a signature: its `sat` is what counts, never when it was issued.
    const reissued = siwe.issueToken(admin, { signedAt: now - 2 * 86400 });
    assert.strictEqual((await call('PUT', '/v1/admin/referrals/limits', reissued, change)).status, 401);
    // A fresh sign-in can, and an unlink with it hands back the same signing time and expiry: it never extends a session.
    const fresh = siwe.issueToken(admin, { signedAt: now - 60 });
    const again = await call('POST', '/v1/auth/unlink', fresh, { kind: 'solana' });
    assert.strictEqual(again.status, 200);
    assert.strictEqual(jwt.decode(again.body.token).sat, now - 60);
    assert.strictEqual(jwt.decode(again.body.token).exp, jwt.decode(fresh).exp);
    const done = await call('PUT', '/v1/admin/referrals/limits', fresh, change);
    assert.strictEqual(done.status, 200);
    await require('../src/admin/settings').set('referrals', null, { wallet: ADMIN, action: 'referral_limits_default', reason: 'test: back to the defaults' });
  });

  await t.test('F4 (Medium, fixed) a SOL payout that landed stays paid when a lagging node can\'t see it; one that never landed is failed only by the owner, after the stuck alert (re-review RR-B5)', async () => {
    await reset();
    const p = await pair({ solana: true });
    await earn(p, 30);
    const landed = new Map(); let lagging = false; let drop = false; let height = 900; let blockhash = 5;
    evm = chainRpc;
    sol = async (method, params) => {
      if (method === 'getBalance') return { value: 10n ** 11n };
      if (method === 'getLatestBlockhash') return { context: { slot: 5000 }, value: { blockhash: b58encode(Buffer.alloc(32, blockhash++)), lastValidBlockHeight: height + 100 } };
      if (method === 'sendTransaction') { const wire = Buffer.from(params[0], 'base64'); if (!drop) landed.set(b58encode(wire.subarray(1, 65)), wire); return 'ok'; }
      if (method === 'getSignatureStatuses') return { value: [!lagging && landed.has(params[0][0]) ? { confirmationStatus: 'finalized', err: null } : null] };
      if (method === 'getTransaction') return !lagging && landed.has(params[0]) ? { meta: { err: null } } : null;
      if (method === 'minimumLedgerSlot') return 0; // its ledger reaches back past every payout here
      if (method === 'getBlockHeight') return height;
      if (method === 'getSignaturesForAddress') return [...[...landed.keys()].map(signature => ({ signature, blockTime: Math.floor(Date.now() / 1000) })), { signature: 'older', blockTime: 1 }];
      throw new Error(`unexpected Solana RPC ${method}`);
    };
    const ask = async usd => { const pr = await referrals.prepareWithdrawal(p.R, { asset: 'sol', amount_usd: usd }); return referrals.confirmWithdrawal(p.R, pr.id, p.s.sign(pr.message)); };

    const w1 = await ask(15);
    await payouts.tick();
    assert.strictEqual((await wd(w1.id)).status, 'sending');
    lagging = true; height = 1200; // past its last valid height (1000) and the margin, and the node can't see it
    await payouts.tick();
    for (let i = 0; i < 3; i++) await payouts.tick();
    assert.strictEqual((await wd(w1.id)).status, 'sending', 'empty answers settle nothing');
    lagging = false;
    await payouts.tick();
    assert.strictEqual((await wd(w1.id)).status, 'sent');
    assert.strictEqual((await referrals.balance(p.R.id)).withdrawn, 15);

    // One that really never landed: stuck after 30 minutes (the owners are alerted), and failed only when the owner,
    // having checked an explorer, marks it never landed. Then its amount is available again.
    drop = true;
    const w2 = await ask(10);
    await payouts.tick();
    height = 1500;
    for (let i = 0; i < 3; i++) await payouts.tick();
    assert.strictEqual((await wd(w2.id)).status, 'sending');
    await db.query(`UPDATE referral_withdrawals SET sent_at = now() - interval '31 minutes' WHERE id = $1`, [w2.id]);
    await payouts.tick();
    assert.ok((await wd(w2.id)).stuck_at, 'stuck: the owners are told');
    assert.strictEqual((await wd(w2.id)).status, 'sending', 'never failed by itself');
    await payouts.neverLanded(w2.id, { wallet: ADMIN, reason: 'solscan: signature not found' });
    const gone = await wd(w2.id);
    assert.strictEqual(gone.status, 'failed');
    assert.match(gone.status_detail, /never landed/);
    const b = await referrals.balance(p.R.id);
    assert.deepStrictEqual([b.withdrawn, b.withdrawable], [15, 15]);
  });

  await t.test('F5 (Medium, fixed) a stolen session can\'t link a wallet: linking needs a fresh signature from the account\'s wallet, and the owner is told when one is linked', async () => {
    await reset();
    const victim = await pair();
    await earn(victim, 40);
    const now = Math.floor(Date.now() / 1000);
    const stolen = siwe.issueToken(victim.R, { signedAt: now - 3600 }); // a session from an hour ago, never the victim's key
    const mine = solKey();
    const ch = await call('POST', '/v1/auth/link/nonce', stolen, { address: mine.address, kind: 'solana' });
    assert.strictEqual(ch.status, 401);
    assert.strictEqual(ch.body.error, 'sign_in_again');
    // Signed in just now with the account's own wallet: linking works, and an alert goes to the account.
    const fresh = siwe.issueToken(victim.R);
    const ch2 = await call('POST', '/v1/auth/link/nonce', fresh, { address: mine.address, kind: 'solana' });
    assert.strictEqual(ch2.status, 200);
    const linked = await call('POST', '/v1/auth/link/verify', fresh, { challenge_id: ch2.body.challenge_id, signature: mine.sign(ch2.body.message) });
    assert.strictEqual(linked.status, 200);
    const { rows: alerts } = await db.query(`SELECT title FROM monitor_alerts WHERE account_id = $1 AND kind = 'wallet_linked'`, [victim.R.id]);
    assert.strictEqual(alerts.length, 1);
    assert.match(alerts[0].title, /A Solana wallet was linked to your RektBull account/);
    assert.strictEqual((await call('POST', '/v1/referrals/withdrawals', linked.body.token, { asset: 'sol' })).body.error, 'wallet_too_new', 'and the 48-hour wait still applies');
  });

  await t.test('F6 (Low, fixed) withdrawals that can\'t go out yet wait their turn later: the ones behind them are sent', async () => {
    await reset();
    chain.tokenBalance = name => (name === 'bsc' ? 0n : 10n ** 30n); // the BNB Chain float is empty; Base has plenty
    evm = chainRpc;
    const blockers = [];
    for (let i = 0; i < 10; i++) { const p = await pair(); await earn(p, 6); blockers.push(await withdrawEvm(p, 5, 'usdt_bsc')); }
    const honest = await pair(); await earn(honest, 50);
    const q = await withdrawEvm(honest, 50, 'usdc_base');
    for (let i = 0; i < 2; i++) await payouts.tick();
    for (const b of blockers) assert.match((await wd(b.id)).status_detail, /waiting for the payout wallet to be topped up/);
    assert.strictEqual((await wd(q.id)).status, 'sending', 'sent on the next tick');
    mine();
    chain.tokenBalance = () => 10n ** 30n;
  });

  await t.test('F7 (Low, fixed) after a dropped broadcast, the next payout gets the next nonce; a payout whose nonce another transaction took is stuck, and the owner marks it never landed (re-review RR-B5)', async () => {
    await reset();
    evm = chainRpc;
    const a = await pair(); await earn(a, 30);
    const b = await pair(); await earn(b, 30);
    const qa = await withdrawEvm(a, 30);
    const qb = await withdrawEvm(b, 30);
    chain.failSends = 1; // the RPC drops one broadcast
    await payouts.tick();
    const [ra, rb] = [await wd(qa.id), await wd(qb.id)];
    assert.notStrictEqual(transferOf(ra.raw_tx).nonce, transferOf(rb.raw_tx).nonce, 'two payouts, two nonces');
    for (let i = 0; i < 3; i++) { await payouts.tick(); mine(); }
    assert.strictEqual((await wd(qa.id)).status, 'sent');
    assert.strictEqual((await wd(qb.id)).status, 'sent');

    // Another transaction takes a payout's nonce (an owner's manual send from the payout wallet): it can never be mined.
    // It isn't failed by itself; after 30 minutes the owners are alerted, and the owner marks it never landed.
    const c = await pair(); await earn(c, 30);
    const qc = await withdrawEvm(c, 30);
    chain.failSends = 1;
    await payouts.tick();
    const rc = await wd(qc.id);
    chain.minedCount = Number(rc.nonce) + 1; // the nonce is used up by something else: the owner's own send from the payout wallet
    const other = ethers.hexlify(crypto.randomBytes(32));
    chain.others.set(other, { from: payoutEvm.address, nonce: ethers.toQuantity(Number(rc.nonce)) });
    for (let i = 0; i < 3; i++) await payouts.tick();
    await db.query(`UPDATE referral_withdrawals SET sent_at = now() - interval '31 minutes' WHERE id = $1`, [qc.id]);
    await payouts.tick();
    const stuck = await wd(qc.id);
    assert.deepStrictEqual([stuck.status, !!stuck.stuck_at], ['sending', true]);
    await assert.rejects(payouts.neverLanded(qc.id, { wallet: ADMIN, reason: 'basescan' }), /name the transaction that used its nonce/);
    await assert.rejects(payouts.neverLanded(qc.id, { wallet: ADMIN, reason: 'basescan', replacedBy: rc.tx_hash }), /this payout's own transaction/);
    await payouts.neverLanded(qc.id, { wallet: ADMIN, reason: 'basescan: its nonce was used by another transaction', replacedBy: other });
    assert.strictEqual((await wd(qc.id)).status, 'failed');
    assert.strictEqual((await referrals.balance(c.R.id)).withdrawable, 30);
  });

  await t.test('F8 (Low, fixed) freezing an account holds the withdrawal it already queued, and it can\'t be released while frozen', async () => {
    await reset();
    evm = chainRpc;
    const p = await pair(); await earn(p, 100);
    const q = await withdrawEvm(p, 100);
    assert.strictEqual(q.status, 'queued');
    await referrals.setFrozen(p.R.id, true, { wallet: ADMIN, reason: 'wash trading: stop its payouts' });
    await payouts.tick();
    const row = await wd(q.id);
    assert.strictEqual(row.status, 'review');
    assert.strictEqual(row.raw_tx, null, 'nothing signed');
    await assert.rejects(referrals.review(q.id, true, { wallet: ADMIN, reason: 'oops' }), /account is frozen/);
    // Queued in the moment of the freeze (the payout job checks again before signing).
    await db.query(`UPDATE referral_withdrawals SET status = 'queued' WHERE id = $1`, [q.id]);
    await payouts.tick();
    assert.strictEqual((await wd(q.id)).status, 'review');
  });
});
