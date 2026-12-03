/**
 * Final pre-launch review of referral cash withdrawals, end to end (rewards/referrals.js, rewards/payouts.js, their
 * routes, sign-in and sessions as they guard them, migrations 058 to 066). Each "FR-B" test was a finding's proof
 * (3 December 2026), turned into a regression test once it was fixed: its title says what now holds. The variants that
 * held are tests asserting the safe behaviour ("(held)").
 *
 * Nothing here touches a real key, network or funds: RPC, prices and the payout signers are replaced. The EVM payout
 * signer is a stub (as in test/payoutsReview3.test.js), except in FR-B1, where it is a real ethers Wallet populating its
 * transactions against a fake BNB Chain node (base fee 0, as BNB Chain's blocks report it), so ethers' own fee logic runs.
 *
 *   TEST_DATABASE_URL=postgres://rb:rb@localhost:5432/rektbull_test node --test test/payoutsFinalReview.test.js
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
const { encode: b58encode, decode: b58decode } = require('../src/lib/base58');

/* ── A strict reader of a legacy Solana message (the layout the runtime parses), for checking what was signed ── */
const cu16 = (b, o) => { let v = 0; let s = 0; let i = 0; for (;;) { const x = b[o + i]; if (x === undefined) throw new Error('truncated'); v |= (x & 0x7f) << s; i++; if (!(x & 0x80)) break; s += 7; } return [v, o + i]; };
function parseLegacy(msg) {
  let o = 3; let n; let m;
  const header = [...msg.subarray(0, 3)];
  [n, o] = cu16(msg, o);
  const keys = [];
  for (let i = 0; i < n; i++) { keys.push(b58encode(msg.subarray(o, o + 32))); o += 32; }
  const blockhash = b58encode(msg.subarray(o, o + 32)); o += 32;
  [m, o] = cu16(msg, o);
  const ixs = [];
  for (let i = 0; i < m; i++) {
    const program = msg[o++]; let a; let d;
    [a, o] = cu16(msg, o);
    const accounts = [...msg.subarray(o, o + a)]; o += a;
    [d, o] = cu16(msg, o);
    const data = msg.subarray(o, o + d);
    if (data.length !== d) throw new Error('truncated instruction data');
    o += d;
    ixs.push({ program: keys[program], accounts: accounts.map(k => keys[k]), data });
  }
  if (o !== msg.length) throw new Error(`${msg.length - o} trailing bytes`);
  return { header, keys, blockhash, ixs };
}
// A System Program transfer's lamports (its data is a u32 2 then a u64, read as the runtime's bincode reads it).
const transferLamports = ix => (ix.data.readUInt32LE(0) === 2 ? ix.data.readBigUInt64LE(4) : null);

test('referral withdrawals: final review (FR)', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();

  const rpc = require('../src/providers/rpc');
  let evm = async (chain, method) => { throw new Error(`unexpected RPC ${chain} ${method}`); };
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

  const server = http.createServer(require('../src/app').createApp());
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { server.close(); await db.getPool().end(); });
  const call = async (method, path, token, body) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json().catch(() => null) };
  };

  /* ── helpers (as in test/payoutsReview3.test.js) ── */
  const solKey = () => {
    const seed = crypto.randomBytes(32);
    const priv = crypto.createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8' });
    return { address: fromSeed(seed).address, sign: m => b58encode(crypto.sign(null, Buffer.from(m, 'utf8'), priv)) };
  };
  const ins = (wallet, solana = null) => db.query(
    `INSERT INTO accounts (wallet, solana_wallet, wallet_linked_at, solana_linked_at) VALUES ($1, $2, now() - interval '3 days', CASE WHEN $2::text IS NULL THEN NULL ELSE now() - interval '3 days' END) RETURNING *`, [wallet, solana],
  ).then(r => r.rows[0]);
  const pair = async ({ solana = false, wallet = null } = {}) => {
    const w = ethers.Wallet.createRandom(); const s = solana ? solKey() : null;
    const R = await ins(wallet || w.address.toLowerCase(), s?.address || null);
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

  // Fake EVM chains, one per name: a mempool by nonce, mined transactions, the mined count. `minFee`: the least fee per
  // gas a node accepts (a transaction under it is refused as underpriced, as BNB Chain's nodes refuse one).
  const chains = new Map();
  const C = name => {
    if (!chains.has(name)) chains.set(name, { mined: new Map(), pool: new Map(), minedCount: 0, gas: 10n ** 18n, minFee: 0n, sends: [], refused: [] });
    return chains.get(name);
  };
  const feeOf = raw => { const tx = ethers.Transaction.from(raw); return tx.type === 2 ? tx.maxFeePerGas : tx.gasPrice; };
  const mine = name => {
    const c = C(name);
    while (c.pool.has(c.minedCount)) {
      const raw = c.pool.get(c.minedCount); c.pool.delete(c.minedCount);
      c.mined.set(ethers.keccak256(raw), { raw, status: '0x1' }); c.minedCount++;
    }
  };
  const evmFake = async (name, method, params) => {
    const c = C(name);
    if (method === 'eth_call') return ethers.toBeHex(10n ** 30n, 32);
    if (method === 'eth_gasPrice') return ethers.toBeHex(c.price || 1n);
    if (method === 'eth_getBalance') return ethers.toBeHex(c.gas);
    if (method === 'eth_getTransactionReceipt') { const m = c.mined.get(params[0]); return m ? { status: m.status } : null; }
    if (method === 'eth_getTransactionCount') return ethers.toBeHex(c.minedCount);
    if (method === 'eth_blockNumber') return ethers.toBeHex(c.minedCount + 100);
    if (method === 'eth_getTransactionByHash') return null;
    if (method === 'eth_sendRawTransaction') {
      const raw = params[0]; const n = ethers.Transaction.from(raw).nonce;
      c.sends.push(ethers.keccak256(raw));
      if (feeOf(raw) < c.minFee) { c.refused.push(ethers.keccak256(raw)); throw new Error('transaction underpriced'); }
      if (n < c.minedCount) throw new Error('nonce too low');
      if (c.pool.has(n) && c.pool.get(n) !== raw) {
        if (feeOf(raw) * 10n < feeOf(c.pool.get(n)) * 11n) { c.refused.push(ethers.keccak256(raw)); throw new Error('replacement transaction underpriced'); }
      }
      c.pool.set(n, raw);
      return ethers.keccak256(raw);
    }
    throw new Error(`unexpected RPC ${method}`);
  };
  const minedTo = (name, addr) => [...C(name).mined.values()].filter(m => m.status === '0x1' && transferOf(m.raw).to === addr.toLowerCase());

  // A fake Solana chain: each transfer that landed, by signature. `history`: the payout wallet's history beyond its own
  // transfers (transactions that merely mention it), newest first.
  const solChain = {};
  const resetSol = () => Object.assign(solChain, { landed: new Map(), height: 1000, slot: 5000, firstSlot: 0, drop: false, balance: 10n ** 13n, hashes: new Map(), blockhash: null, spam: 0, sent: [] });
  const solFake = async (method, params) => {
    if (method === 'getBalance') return { value: solChain.balance };
    if (method === 'getLatestBlockhash') {
      const blockhash = solChain.blockhash || b58encode(crypto.randomBytes(32));
      if (!solChain.hashes.has(blockhash)) solChain.hashes.set(blockhash, solChain.height + 150);
      return { context: { slot: solChain.slot }, value: { blockhash, lastValidBlockHeight: solChain.hashes.get(blockhash) } };
    }
    if (method === 'minimumLedgerSlot') return solChain.firstSlot;
    if (method === 'sendTransaction') {
      const wire = Buffer.from(params[0], 'base64');
      solChain.sent.push(wire);
      const msg = parseLegacy(wire.subarray(65));
      const expired = solChain.height > (solChain.hashes.get(msg.blockhash) ?? 0);
      if (!solChain.drop && !expired) solChain.landed.set(b58encode(wire.subarray(1, 65)), { to: msg.keys[1], lamports: transferLamports(msg.ixs[0]) });
      return 'ok';
    }
    if (method === 'getSignatureStatuses') return { value: [solChain.landed.has(params[0][0]) ? { confirmationStatus: 'finalized', err: null } : null] };
    if (method === 'getBlockHeight') return solChain.height;
    if (method === 'getSignaturesForAddress') {
      const now = Math.floor(Date.now() / 1000);
      const all = [
        ...Array.from({ length: solChain.spam }, (_, i) => ({ signature: `spam${i}`, blockTime: now })),
        ...[...solChain.landed.keys()].map(signature => ({ signature, blockTime: now })),
        { signature: 'older', blockTime: 1 },
      ];
      const { limit, before } = params[1];
      const from = before ? all.findIndex(x => x.signature === before) + 1 : 0;
      return all.slice(from, from + limit);
    }
    throw new Error(`unexpected Solana RPC ${method}`);
  };
  const solPaidTo = addr => [...solChain.landed.values()].filter(x => x.to === addr);

  const payoutEvm = ethers.Wallet.createRandom();
  const payoutSol = fromSeed(crypto.randomBytes(32));
  const evmSigner = key => ({
    provider: {}, getAddress: async () => key.address,
    populateTransaction: async tx => ({ ...tx, gasLimit: 80000n, maxFeePerGas: 2n, maxPriorityFeePerGas: 1n, type: 2 }),
    signTransaction: async tx => key.signTransaction(tx),
  });
  const reset = async () => {
    await db.query('DELETE FROM referral_withdrawals');
    await db.query('DELETE FROM monitor_alerts');
    chains.clear(); resetSol();
    prices.usdPrice = async () => 150;
    prices.coinbasePrice = async () => 150;
    evm = evmFake; sol = solFake;
    payouts.setSigners({ evm: evmSigner(payoutEvm), solana: payoutSol });
  };

  const admin = await ins(ADMIN);
  const freshAdmin = () => siwe.issueToken(admin, { signer: ADMIN });
  const neverLanded = (id, body = {}) => call('POST', `/v1/admin/referrals/withdrawals/${id}/never-landed`, freshAdmin(), { reason: 'checked the explorer', ...body });
  const speedUp = id => call('POST', `/v1/admin/referrals/withdrawals/${id}/speed-up`, freshAdmin(), { reason: 'stuck: fees rose' });

  /* ───────────────────────────────────────────── findings ───────────────────────────────────────────── */

  await t.test('FR-B1 (Medium) Speed up on BNB Chain re-signs a legacy payout as legacy, from its own price and the node\'s, at least 10% higher, and every transaction signed for it keeps going out', async () => {
    await reset();
    // A fake BNB Chain node for ethers' own populateTransaction: blocks with baseFeePerGas 0 (as BNB Chain reports
    // them), eth_gasPrice the network's price.
    const bsc = { gasPrice: 100_000_000n }; // 0.1 gwei
    class FakeBsc extends ethers.JsonRpcProvider {
      constructor() { super('http://bsc.invalid', 56, { staticNetwork: true, batchMaxCount: 1 }); }
      async _send(payload) {
        const answer = p => {
          if (p.method === 'eth_chainId') return '0x38';
          if (p.method === 'eth_gasPrice') return ethers.toBeHex(bsc.gasPrice);
          if (p.method === 'eth_maxPriorityFeePerGas') return '0x0';
          if (p.method === 'eth_estimateGas') return ethers.toBeHex(60000);
          if (p.method === 'eth_getBlockByNumber') {
            return { number: '0x100', hash: `0x${'11'.repeat(32)}`, parentHash: `0x${'22'.repeat(32)}`, timestamp: '0x6560', nonce: '0x0000000000000000', difficulty: '0x2', gasLimit: '0x8000000', gasUsed: '0x0', miner: `0x${'33'.repeat(20)}`, extraData: '0x', baseFeePerGas: '0x0', transactions: [] };
          }
          throw new Error(`unexpected node call ${p.method}`);
        };
        return (Array.isArray(payload) ? payload : [payload]).map(p => ({ jsonrpc: '2.0', id: p.id, result: answer(p) }));
      }
    }
    const provider = new FakeBsc();
    t.after(() => provider.destroy());
    payouts.setSigners({ evm: payoutEvm.connect(provider) });
    C('bsc').minFee = 50_000_000n; // nodes accept 0.05 gwei and up

    const p = await pair(); await earn(p, 60);
    const q = await withdrawEvm(p, 30, 'usdt_bsc');
    await payouts.tick();
    const a = await wd(q.id);
    const txA = ethers.Transaction.from(a.raw_tx);
    assert.strictEqual(txA.type, 0, 'ethers signs a legacy transaction on BNB Chain');
    assert.strictEqual(txA.gasPrice, 100_000_000n);
    assert.strictEqual(txA.maxFeePerGas, null);
    // The network's price rises past it before it's mined: nodes drop it and refuse it again ("underpriced").
    C('bsc').pool.clear(); C('bsc').minFee = 200_000_000n; bsc.gasPrice = 200_000_000n;
    await backdateSent(q.id, 31); await payouts.tick();
    assert.ok((await wd(q.id)).stuck_at, 'stuck');

    // The owner's Speed up: the node reports 0.2 gwei, the payout went out at 0.1 gwei. The replacement is legacy too, at
    // the node's price (over 125% of the original's), and the node takes it.
    C('bsc').price = 200_000_000n;
    assert.strictEqual((await speedUp(q.id)).status, 200);
    await payouts.tick();
    const b = await wd(q.id);
    assert.deepStrictEqual(b.prior_hashes, [a.tx_hash]);
    assert.deepStrictEqual(b.prior_raw, [a.raw_tx], 'the original is kept, to be broadcast again');
    const txB = ethers.Transaction.from(b.raw_tx);
    assert.strictEqual(txB.type, 0, 'legacy, like the original');
    assert.strictEqual(txB.gasPrice, 200_000_000n, 'the node\'s price');
    assert.strictEqual(txB.nonce, txA.nonce);
    assert.strictEqual(txB.data, txA.data, 'the same transfer');
    assert.ok(!C('bsc').refused.includes(b.tx_hash), 'the node takes it');

    // Every transaction signed for it is broadcast again, the original too.
    C('bsc').sends.length = 0;
    await payouts.tick();
    assert.ok(C('bsc').sends.includes(b.tx_hash) && C('bsc').sends.includes(a.tx_hash));
    mine('bsc'); await payouts.tick();
    assert.strictEqual((await wd(q.id)).status, 'sent');
    assert.strictEqual(minedTo('bsc', p.R.wallet).length, 1, 'paid once');

    // A speed-up that can't raise the fee by 10% under the chain's ceiling signs nothing: the current one keeps going out.
    // The network's price is back at 0.1 gwei (set here, not left to ethers' short cache of the last answer).
    bsc.gasPrice = 100_000_000n;
    const p2 = await pair(); await earn(p2, 30);
    const q2 = await withdrawEvm(p2, 20, 'usdt_bsc');
    await payouts.tick();
    C('bsc').pool.clear();
    await backdateSent(q2.id, 31); await payouts.tick();
    assert.strictEqual(ethers.Transaction.from((await wd(q2.id)).raw_tx).gasPrice, 100_000_000n);
    process.env.PAYOUT_MAX_FEE_GWEI_BSC = '0.105'; // a ceiling 5% over what it went out at
    try {
      assert.strictEqual((await speedUp(q2.id)).status, 200);
      await payouts.tick();
      const w2 = await wd(q2.id);
      assert.deepStrictEqual(w2.prior_hashes, [], 'nothing re-signed');
      assert.match(w2.status_detail, /can't be raised enough/);
    } finally { delete process.env.PAYOUT_MAX_FEE_GWEI_BSC; }
    payouts.setSigners({ evm: evmSigner(payoutEvm) });
  });

  await t.test('FR-B2 (Medium) a stuck SOL payout is settled as never landed from the slot it was sent at, however long the payout wallet\'s history is made', async () => {
    await reset();
    const p = await pair({ solana: true }); await earn(p, 60);
    solChain.drop = true; // dropped before its blockhash expired: it never landed
    const s = await askSol(p, 30);
    await payouts.tick();
    await backdateSent(s.id, 31); await payouts.tick();
    assert.ok((await wd(s.id)).stuck_at, 'stuck');
    solChain.height += 400; // its blockhash expired: it can't land
    // An attacker (any user who sees "an earlier payout on this chain is being checked by the team") sends 20,000 tiny
    // transactions listing the payout wallet: each lands in its history (getSignaturesForAddress lists every transaction
    // naming the address). At the 5,000-lamport base fee, 20,000 x 5,000 = 0.1 SOL.
    solChain.spam = 20_000;
    assert.strictEqual(Number((await wd(s.id)).sent_slot), 5000, 'the slot its blockhash was read at');
    // A node whose ledger starts after that slot can't tell.
    solChain.firstSlot = 5001;
    const r = await neverLanded(s.id);
    assert.strictEqual(r.status, 409);
    assert.match(r.body.message, /ledger starts at slot 5001/);
    solChain.firstSlot = 0;
    // Every SOL payout waits behind it.
    const p2 = await pair({ solana: true }); await earn(p2, 30);
    solChain.drop = false;
    const s2 = await askSol(p2, 20);
    await payouts.tick();
    const w2 = await wd(s2.id);
    assert.strictEqual(w2.status, 'queued');
    assert.match(w2.status_detail, /earlier payout on this chain is being checked/);
    assert.strictEqual(solPaidTo(p2.s.address).length, 0);
    // A node whose ledger reaches back to it, and doesn't hold it: settled, whatever mentions the payout wallet.
    assert.strictEqual((await neverLanded(s.id)).status, 200);
  });

  await t.test('FR-B3 (Low) the SOL transfer message is exactly one plain transfer: a blockhash of any other length is refused before signing, and it is read only from our own endpoint', async () => {
    await reset();
    const p = await pair({ solana: true }); await earn(p, 60);
    // A lying or broken node (rpcUrls: our own endpoints, then the public fallback after a 429 or 5xx): a 32-byte
    // blockhash followed by 35 bytes of its own.
    const BIG = 10_000n * 10n ** 9n; // 10,000 SOL: whatever the float holds
    const t1 = Buffer.alloc(12); t1.writeUInt32LE(2, 0); t1.writeBigUInt64LE(BIG, 4);
    const t0 = Buffer.alloc(12); t0.writeUInt32LE(2, 0); // a 0-lamport transfer whose data runs over the real instruction
    const real = crypto.randomBytes(32);
    const tail = Buffer.concat([Buffer.from([2]), Buffer.from([2, 2, 0, 1, 12]), t1, Buffer.from([2, 2, 0, 1, 12 + 18]), t0]);
    solChain.blockhash = b58encode(Buffer.concat([real, tail]));
    const s = await askSol(p, 30);
    await payouts.tick();
    let w = await wd(s.id);
    assert.strictEqual(w.status, 'queued', 'nothing signed');
    assert.strictEqual(w.raw_tx, null);
    assert.match(w.status_detail, /blockhash isn't 32 bytes/);
    assert.strictEqual(solChain.sent.length, 0);
    assert.throws(() => payouts.solTransferMessage(payoutSol.address, p.s.address, 1n, solChain.blockhash), /isn't 32 bytes/);
    // Without an endpoint of our own (only the public fallback), it waits.
    solChain.blockhash = null;
    const own = process.env.RPC_URLS_SOLANA;
    delete process.env.RPC_URLS_SOLANA;
    try {
      await db.query('UPDATE referral_withdrawals SET next_try_at = NULL WHERE id = $1', [s.id]);
      await payouts.tick();
      w = await wd(s.id);
      assert.strictEqual(w.status, 'queued');
      assert.match(w.status_detail, /no Solana RPC endpoint of our own/);
    } finally { process.env.RPC_URLS_SOLANA = own; }
    await db.query('UPDATE referral_withdrawals SET next_try_at = NULL WHERE id = $1', [s.id]);
    await payouts.tick();
    w = await wd(s.id);
    assert.strictEqual(w.status, 'sending');
    assert.strictEqual(Buffer.from(w.raw_tx, 'base64').length, 1 + 64 + 150);
    assert.strictEqual(transferLamports(parseLegacy(Buffer.from(w.raw_tx, 'base64').subarray(65)).ixs[0]), 200_000_000n);
  });

  await t.test('FR-B4 (Low) a smart wallet signs in only on the chain its account first proved it on, and never on a testnet in production', async () => {
    await reset();
    // The victim's account: a smart wallet S, owned on Base (and every payout chain) by the victim's key.
    const victimOwner = ethers.Wallet.createRandom();
    const attacker = ethers.Wallet.createRandom();
    const S = ethers.getAddress(`0x${crypto.randomBytes(20).toString('hex')}`).toLowerCase();
    const p = await pair({ wallet: S }); await earn(p, 60);
    // The same address on Base Sepolia (in SIGNIN_CHAINS) is a different contract, the attacker's: a CREATE-deployed
    // proxy replayed there, or one whose factory doesn't bind the owner. Each chain's wallet answers EIP-1271 for its owner.
    const ownerOn = { base: victimOwner.address, 'base-sepolia': attacker.address };
    const I1271 = new ethers.Interface(['function isValidSignature(bytes32,bytes)']);
    evm = async (chain, method, params) => {
      if (method === 'eth_getCode' && params[0].toLowerCase() === S) return ownerOn[chain] ? '0x6080' : '0x';
      if (method === 'eth_call' && params[0].to?.toLowerCase() === S && ownerOn[chain]) {
        const [hash, sig] = I1271.decodeFunctionData('isValidSignature', params[0].data);
        let who = null; try { who = ethers.recoverAddress(hash, sig); } catch { /* not a signature */ }
        return who === ownerOn[chain] ? `0x1626ba7e${'0'.repeat(56)}` : `0x${'0'.repeat(64)}`;
      }
      return evmFake(chain, method, params);
    };
    const signIn = async (chainId, key) => {
      const ch = await call('POST', '/v1/auth/nonce', null, { address: S, chain_id: chainId });
      assert.strictEqual(ch.status, 200);
      return call('POST', '/v1/auth/verify', null, { challenge_id: ch.body.challenge_id, signature: key.signingKey.sign(ethers.hashMessage(ch.body.message)).serialized });
    };
    // The victim signs in on Base: the account's smart wallet is proven there, and pinned to it.
    const mine = await signIn(8453, victimOwner);
    assert.strictEqual(mine.status, 200, JSON.stringify(mine.body));
    assert.strictEqual(String(mine.body.account.id), String(p.R.id));
    assert.strictEqual((await db.query('SELECT contract_chain_id FROM accounts WHERE id = $1', [p.R.id])).rows[0].contract_chain_id, 8453);
    // The attacker, naming chain 84532, where the same address is their contract: refused.
    const v = await signIn(84532, attacker);
    assert.strictEqual(v.status, 401, JSON.stringify(v.body));
    assert.match(v.body.message || v.body.error || '', /chain 8453/);
    assert.strictEqual((await signIn(8453, attacker)).status, 401, 'and on Base the address is the victim\'s');
    assert.strictEqual((await signIn(8453, victimOwner)).status, 200, 'the victim still signs in');
    // In production a testnet never proves a smart wallet, even for an account not yet pinned.
    const env = require('../src/config/env');
    const saved = env.nodeEnv;
    await db.query('UPDATE accounts SET contract_chain_id = NULL WHERE id = $1', [p.R.id]);
    env.nodeEnv = 'production';
    try {
      assert.strictEqual((await signIn(84532, attacker)).status, 401);
    } finally { env.nodeEnv = saved; }
  });

  await t.test('FR-B5 (Low) the payout job is its own: a trade tick that throws never holds payouts up', async () => {
    const env = require('../src/config/env');
    const saved = { role: env.serviceRole, port: env.port, si: global.setInterval, cs: http.createServer };
    const stubbed = [];
    const stub = (path, name, fn) => { const m = require(path); stubbed.push([m, name, m[name]]); m[name] = fn; };
    const ran = [];
    const ticks = ['../src/trade/positions', '../src/trade/exits', '../src/trade/solanaOrders', '../src/trade/sniper', '../src/trade/memeOrders', '../src/trade/memeBudgets', '../src/trade/autonomous', '../src/yield/auto', '../src/hyperliquid/copy', '../src/hyperliquid/auto', '../src/aster/auto'];
    let failing = null;
    for (const path of ticks) stub(path, 'tick', async () => { ran.push(path); if (path === failing) throw new Error('getAccountInfo on solana: every endpoint failed (503)'); });
    stub('../src/rewards/payouts', 'tick', async () => { ran.push('payouts'); });
    stub('../src/trade/memeStream', 'start', () => {});
    stub('../src/trade/sniper', 'listen', async () => {});
    stub('../src/trade/memeBudgets', 'listen', async () => {});
    const intervals = [];
    try {
      env.serviceRole = 'trade'; env.port = 0;
      global.setInterval = (fn, ms) => { intervals.push({ fn, ms }); return { unref() {} }; };
      http.createServer = () => ({ listen() { return this; } });
      require('../src/server');
      for (let i = 0; i < 200 && intervals.filter(x => x.ms === env.tradeTickMs).length < 2; i++) await new Promise(r => setTimeout(r, 25));
    } finally {
      global.setInterval = saved.si; http.createServer = saved.cs; env.serviceRole = saved.role; env.port = saved.port;
    }
    const [trade, payoutJob] = intervals.filter(x => x.ms === env.tradeTickMs);
    assert.ok(trade && payoutJob, 'the trade job and the payout job were both scheduled');
    try {
      await trade.fn();
      assert.ok(!ran.includes('payouts'), 'payouts aren\'t part of the trade tick');
      for (const f of ['../src/trade/solanaOrders', '../src/trade/positions']) {
        ran.length = 0; failing = f;
        await trade.fn(); await payoutJob.fn();
        assert.ok(ran.includes('payouts'), `${f} failing: payouts still run`);
      }
    } finally {
      for (const [m, name, fn] of stubbed.reverse()) m[name] = fn;
    }
  });

  await t.test('FR-B6 (Info) a withdrawal is in whole cents, rounded down: what the wallet signs is exactly what is paid', async () => {
    await reset();
    const p = await pair(); await earn(p, 10.01);
    const b = await referrals.balance(p.R.id);
    const pr = await referrals.prepareWithdrawal(p.R, { asset: 'usdc_base', amount_usd: 10.004999 });
    assert.ok(b.withdrawable >= 10.004999);
    assert.match(pr.message, /Send \$10\.00 in USDC on Base/);
    assert.strictEqual(pr.amount_usd, 10);
    await referrals.confirmWithdrawal(p.R, pr.id, await p.w.signMessage(pr.message));
    await payouts.tick();
    const w = await wd(pr.id);
    assert.strictEqual(transferOf(w.raw_tx).amount, 10_000_000n, '$10.00 signed, $10.00 paid');
    await earn(p, 10);
    assert.strictEqual((await referrals.prepareWithdrawal(p.R, { asset: 'usdc_base', amount_usd: 8.29 })).amount_usd, 8.29, 'no float error in the rounding (8.29 x 100 is 828.999…)');
  });

  await t.test('FR-B7 (Info) the schema refuses two payouts on their way, or sent, at the same nonce from the same wallet', async () => {
    await reset();
    const p = await pair();
    const row = (id, hash) => db.query(
      `INSERT INTO referral_withdrawals (id, account_id, asset, to_address, amount_usd, message, status, from_address, nonce, tx_hash, prior_hashes, sent_at)
       VALUES ($1, $2, 'usdc_base', $3, 5, 'm', 'sending', $4, 7, $5, $6::jsonb, now())`,
      [id, p.R.id, p.R.wallet, payoutEvm.address.toLowerCase(), hash, JSON.stringify(id === 'b0000000-0000-4000-8000-000000000002' ? ['0xaa'] : [])]);
    await row('a0000000-0000-4000-8000-000000000001', '0xaa');
    await assert.rejects(row('b0000000-0000-4000-8000-000000000002', '0xbb'), /referral_withdrawals_one_nonce/);
  });

  await t.test('FR-B8 (Info) two confirmations of one withdrawal at once: one queues it, the other is refused (409)', async () => {
    await reset();
    const p = await pair(); await earn(p, 60);
    const pr = await referrals.prepareWithdrawal(p.R, { asset: 'usdc_base', amount_usd: 20 });
    const signature = await p.w.signMessage(pr.message);
    const token = siwe.issueToken(p.R);
    // Both get past the pre-checks while another transaction holds the account row; then it lets go.
    const c = await db.getPool().connect();
    await c.query('BEGIN'); await c.query('SELECT id FROM accounts WHERE id = $1 FOR UPDATE', [p.R.id]);
    const both = [call('POST', `/v1/referrals/withdrawals/${pr.id}/sign`, token, { signature }), call('POST', `/v1/referrals/withdrawals/${pr.id}/sign`, token, { signature })];
    await new Promise(r => setTimeout(r, 400));
    await c.query('COMMIT'); c.release();
    const out = (await Promise.all(both)).map(x => x.status).sort();
    assert.deepStrictEqual(out, [200, 409]);
    assert.strictEqual((await wd(pr.id)).status, 'queued', 'queued once');
  });

  /* ───────────────────────────────────────────── what held ───────────────────────────────────────────── */

  await t.test('(held) the SOL transfer message, byte for byte: 150 bytes, one System Program transfer of the recorded lamports from the payout wallet to the account\'s wallet, signed by the payout key; a recipient whose key starts with zero bytes keeps all 32', async () => {
    await reset();
    // A Solana wallet whose public key starts with two zero bytes (base58 "11..."): signs like any other.
    let s = null;
    for (let i = 0; i < 200000 && !s; i++) { const k = solKey(); if (k.address.startsWith('1')) s = k; }
    assert.ok(s, 'found a key starting with a zero byte');
    const R = await ins(ethers.Wallet.createRandom().address.toLowerCase(), s.address);
    const ew = ethers.Wallet.createRandom(); const E = await ins(ew.address.toLowerCase());
    await referrals.attach(E, (await referrals.codeFor(R.id)).code);
    const p = { R, E, s };
    await earn(p, 60);
    const q = await askSol(p, 33.33);
    await payouts.tick();
    const w = await wd(q.id);
    const wire = Buffer.from(w.raw_tx, 'base64');
    assert.strictEqual(wire[0], 1, 'one signature');
    const sig = wire.subarray(1, 65); const msg = wire.subarray(65);
    assert.strictEqual(msg.length, 150);
    assert.strictEqual(w.tx_hash, b58encode(sig));
    const parsed = parseLegacy(msg);
    assert.deepStrictEqual(parsed.header, [1, 0, 1], 'one signer (the payer), no read-only signer, one read-only account');
    assert.deepStrictEqual(parsed.keys, [payoutSol.address, s.address, '11111111111111111111111111111111']);
    assert.strictEqual(parsed.ixs.length, 1);
    assert.strictEqual(parsed.ixs[0].program, '11111111111111111111111111111111');
    assert.deepStrictEqual(parsed.ixs[0].accounts, [payoutSol.address, s.address]);
    assert.strictEqual(parsed.ixs[0].data.length, 12);
    assert.strictEqual(transferLamports(parsed.ixs[0]), BigInt(w.amount_raw));
    assert.strictEqual(BigInt(w.amount_raw), BigInt(Math.floor(33.33 / 150 * 1e9)));
    assert.ok(crypto.verify(null, msg, crypto.createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), b58decode(payoutSol.address)]), format: 'der', type: 'spki' }), sig));
    assert.strictEqual(solPaidTo(s.address).length, 1);
    assert.throws(() => payouts.solTransferMessage(payoutSol.address, payoutSol.address, 1n, b58encode(crypto.randomBytes(32))), /can't pay itself/);
  });

  await t.test('(held) ERC-20 payouts, per asset: to the token contract, no value, transfer(account wallet, dollars (in whole cents) x 10^decimals) in exactly 68 bytes of calldata (USDT on Ethereum\'s payload check), on the asset\'s own chain id', async () => {
    await reset();
    const expect = { usdt_bsc: { chainId: 56n, decimals: 18, token: '0x55d398326f99059ff775485246999027b3197955' }, usdc_base: { chainId: 8453n, decimals: 6, token: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913' }, usdt_ethereum: { chainId: 1n, decimals: 6, token: '0xdac17f958d2ee523a2206206a8ac4cdbad831ec7' } };
    for (const [asset, e] of Object.entries(expect)) {
      const p = await pair(); await earn(p, 40);
      const q = await withdrawEvm(p, 32.345678, asset);
      await payouts.tick();
      const w = await wd(q.id);
      const tx = ethers.Transaction.from(w.raw_tx);
      assert.strictEqual(tx.chainId, e.chainId, asset);
      assert.strictEqual(tx.to.toLowerCase(), e.token, asset);
      assert.strictEqual(tx.value, 0n);
      assert.strictEqual(tx.from.toLowerCase(), payoutEvm.address.toLowerCase());
      assert.strictEqual(tx.data.slice(0, 10), '0xa9059cbb');
      assert.strictEqual(ethers.getBytes(tx.data).length, 68);
      const { to, amount } = transferOf(w.raw_tx);
      assert.strictEqual(to, p.R.wallet);
      assert.strictEqual(amount, ethers.parseUnits('32.34', e.decimals), asset);
      assert.strictEqual(BigInt(w.amount_raw), amount);
    }
  });

  await t.test('(held) the withdrawal signature: one request\'s signature confirms no other (another asset, chain or account); a smart wallet is checked on the payout chain the message names, EIP-1271 if deployed there, EIP-6492 if not', async () => {
    await reset();
    const p = await pair(); await earn(p, 60);
    const a = await referrals.prepareWithdrawal(p.R, { asset: 'usdc_base', amount_usd: 10 });
    const b = await referrals.prepareWithdrawal(p.R, { asset: 'usdt_bsc', amount_usd: 10 });
    assert.match(a.message, /\nChain ID: 8453\n/); assert.match(b.message, /\nChain ID: 56\n/);
    const sigA = await p.w.signMessage(a.message);
    await assert.rejects(referrals.confirmWithdrawal(p.R, b.id, sigA), /isn't from the receiving wallet/);
    const other = await pair(); await earn(other, 60);
    await assert.rejects(referrals.confirmWithdrawal(other.R, a.id, sigA), /No such withdrawal/);
    assert.strictEqual((await referrals.confirmWithdrawal(p.R, a.id, sigA)).status, 'queued');

    // A smart wallet S owned by an EOA: deployed on Base only.
    const owner = ethers.Wallet.createRandom();
    const S = ethers.getAddress(`0x${crypto.randomBytes(20).toString('hex')}`).toLowerCase();
    const sw = await pair({ wallet: S }); await earn(sw, 60);
    const asked = [];
    const I1271 = new ethers.Interface(['function isValidSignature(bytes32,bytes)']);
    const erc6492 = require('../src/auth/erc6492');
    evm = async (chain, method, params) => {
      if (method === 'eth_getCode') { asked.push(`${chain}:code`); return chain === 'base' ? '0x6080' : '0x'; }
      if (method === 'eth_call' && params[0].to?.toLowerCase() === S) {
        asked.push(`${chain}:1271`);
        const [hash, sig] = I1271.decodeFunctionData('isValidSignature', params[0].data);
        return chain === 'base' && ethers.recoverAddress(hash, sig) === owner.address ? `0x1626ba7e${'0'.repeat(56)}` : `0x${'0'.repeat(64)}`;
      }
      if (method === 'eth_call' && !params[0].to) { asked.push(`${chain}:6492`); return '0x00'; } // no wallet the factory call makes there
      return evmFake(chain, method, params);
    };
    const onBase = await referrals.prepareWithdrawal(sw.R, { asset: 'usdc_base', amount_usd: 10 });
    const sigBase = owner.signingKey.sign(ethers.hashMessage(onBase.message)).serialized;
    assert.strictEqual((await referrals.confirmWithdrawal(sw.R, onBase.id, sigBase)).status, 'queued');
    assert.deepStrictEqual(asked, ['base:code', 'base:1271']);
    asked.length = 0;
    const onBsc = await referrals.prepareWithdrawal(sw.R, { asset: 'usdt_bsc', amount_usd: 10 });
    const sigBsc = owner.signingKey.sign(ethers.hashMessage(onBsc.message)).serialized;
    await assert.rejects(referrals.confirmWithdrawal(sw.R, onBsc.id, sigBsc), /isn't from the receiving wallet/);
    const wrapped = ethers.AbiCoder.defaultAbiCoder().encode(['address', 'bytes', 'bytes'], [ethers.Wallet.createRandom().address, '0x1234', sigBsc]) + erc6492.SUFFIX;
    const again = await referrals.prepareWithdrawal(sw.R, { asset: 'usdt_bsc', amount_usd: 10 });
    await assert.rejects(referrals.confirmWithdrawal(sw.R, again.id, wrapped), /isn't from the receiving wallet/);
    assert.ok(asked.every(x => x.startsWith('bsc:')) && asked.includes('bsc:6492'), `checked on BNB Chain only: ${asked}`);
  });

  await t.test('(held) concurrency: two withdrawals confirmed at once over the balance (one is refused); a confirmation that queues just as the account is frozen is held by the payout job, unsigned', async () => {
    await reset();
    const p = await pair(); await earn(p, 40);
    const [a, b] = [await referrals.prepareWithdrawal(p.R, { asset: 'usdc_base', amount_usd: 30 }), await referrals.prepareWithdrawal(p.R, { asset: 'usdc_base', amount_usd: 30 })];
    const out = await Promise.allSettled([referrals.confirmWithdrawal(p.R, a.id, await p.w.signMessage(a.message)), referrals.confirmWithdrawal(p.R, b.id, await p.w.signMessage(b.message))]);
    assert.deepStrictEqual(out.map(o => o.status).sort(), ['fulfilled', 'rejected']);
    assert.match(out.find(o => o.status === 'rejected').reason.message, /ready to withdraw now/);
    assert.strictEqual((await referrals.balance(p.R.id)).withdrawable, 10);

    // The freeze commits right after the confirmation read the account unfrozen (inside its transaction).
    const p2 = await pair(); await earn(p2, 40);
    const c2 = await referrals.prepareWithdrawal(p2.R, { asset: 'usdc_base', amount_usd: 20 });
    const origTx = db.tx;
    db.tx = fn => origTx(async c => fn({ query: async (text, params) => {
      const r = await c.query(text, params);
      if (/SELECT frozen_at, partner_bps/.test(text)) await referrals.setFrozen(p2.R.id, true, { wallet: ADMIN, reason: 'test: a freeze racing the confirmation' });
      return r;
    } }));
    let done;
    try { done = await referrals.confirmWithdrawal(p2.R, c2.id, await p2.w.signMessage(c2.message)); } finally { db.tx = origTx; }
    assert.strictEqual(done.status, 'queued', 'queued for a frozen account');
    await payouts.tick();
    const w = await wd(c2.id);
    assert.strictEqual(w.status, 'review');
    assert.strictEqual(w.tx_hash, null, 'nothing signed');
    assert.strictEqual(minedTo('base', p2.R.wallet).length, 0);
  });
});
