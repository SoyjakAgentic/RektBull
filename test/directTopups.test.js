/**
 * Direct top-ups (src/payments/directTopups.js) against a real Postgres, with the chains' answers faked:
 * the tagged amount, the transfer the wallet signs, the reported and the scanned path, confirmations, reorgs,
 * other wallets (the admin's "unmatched" list), and transfers to the treasury that aren't top-ups at all.
 * Runs only when TEST_DATABASE_URL is set (it drops and recreates the schema).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { ethers } = require('ethers');

const DB = process.env.TEST_DATABASE_URL;
const USDC_BASE = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const TREASURY = '0x' + 'ee'.repeat(20);
const solKey = () => { const b = crypto.randomBytes(32); b[0] |= 1; return ethers.encodeBase58(b); };
const SOL_TREASURY = solKey();

test('direct top-ups: tagged, matched by the wallet, credited once', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  Object.assign(process.env, {
    DATABASE_URL: DB, JWT_SECRET: 'test', PAYMENT_CHAINS: 'base', RPC_URLS_BASE: 'http://127.0.0.1:9', RPC_URLS_SOLANA: 'http://127.0.0.1:9',
    TOPUP_TREASURY_EVM: TREASURY, TOPUP_TREASURY_SOLANA: SOL_TREASURY, MIN_TOP_UP_CENTS: '500',
  });
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  t.after(() => db.getPool().end());
  const rpc = require('../src/providers/rpc');
  const credits = require('../src/payments/credits');
  const dt = require('../src/payments/directTopups');
  const watcher = require('../src/payments/watcher');

  // The fake chains.
  const chain = { block: 1000, logs: [], receipts: {} };
  const sol = { txs: {}, sigs: [], ata: true, sim: null };
  const calls = [];
  rpc.evmRpc = async (c, method, params) => {
    calls.push(`${c}:${method}`);
    if (method === 'eth_blockNumber') return ethers.toQuantity(chain.block);
    if (method === 'eth_getLogs') {
      const f = params[0];
      return chain.logs.filter(l => Number(l.blockNumber) >= Number(f.fromBlock) && Number(l.blockNumber) <= Number(f.toBlock) && l.address === f.address && l.topics[2] === f.topics[2]);
    }
    if (method === 'eth_getTransactionReceipt') return chain.receipts[params[0]] || null;
    throw new Error('unexpected ' + method);
  };
  rpc.solanaRpc = async (method, params) => {
    calls.push(`solana:${method}`);
    if (method === 'getAccountInfo') return { value: sol.ata ? { owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' } : null };
    if (method === 'getLatestBlockhash') return { value: { blockhash: solKey(), lastValidBlockHeight: 100 } };
    if (method === 'simulateTransaction') return { value: sol.sim || { err: null, logs: [] } };
    if (method === 'getTransaction') return sol.txs[params[0]] || null;
    if (method === 'getSignaturesForAddress') return sol.sigs;
    throw new Error('unexpected ' + method);
  };
  let txn = 0;
  const transfer = (from, to, raw, block) => {
    const hash = '0x' + (++txn).toString(16).padStart(64, '0');
    const log = { address: USDC_BASE, topics: [watcher.TRANSFER, watcher.padTopic(from), watcher.padTopic(to)], data: ethers.toBeHex(BigInt(raw), 32), transactionHash: hash, logIndex: '0x3', blockNumber: ethers.toQuantity(block) };
    chain.logs.push(log);
    chain.receipts[hash] = { status: '0x1', logs: [log] };
    return hash;
  };

  const account = async (wallet, solana = null) => (await db.query('INSERT INTO accounts (wallet, solana_wallet) VALUES ($1, $2) RETURNING id', [wallet, solana])).rows[0].id;
  const alice = ethers.Wallet.createRandom().address.toLowerCase();
  const aliceSol = solKey();
  const bob = ethers.Wallet.createRandom().address.toLowerCase();
  const A = await account(alice, aliceSol);
  const B = await account(bob);

  // ── What the page is offered ──
  assert.deepEqual(dt.methods(), { enabled: true, min_cents: 500, max_cents: 1000000, chains: [{ chain: 'base', tokens: ['USDC'] }, { chain: 'solana', tokens: ['USDC'] }] });
  await assert.rejects(dt.create(A, { chain: 'base', token: 'USDC', amount_cents: 499 }), /smallest top-up is \$5\.00/);
  await assert.rejects(dt.create(A, { chain: 'base', token: 'USDT', amount_cents: 1000 }), /USDT isn't taken on base: USDC/);
  await assert.rejects(dt.create(A, { chain: 'ethereum', token: 'USDC', amount_cents: 1000 }), /isn't switched on/);
  await assert.rejects(dt.create(B, { chain: 'solana', token: 'USDC', amount_cents: 1000 }), /Link your Solana wallet/);

  // ── The tagged amount, and the plain transfer the wallet signs ──
  const one = await dt.create(A, { chain: 'base', token: 'USDC', amount_cents: 1000 });
  const raw1 = ethers.parseUnits(one.amount, 6);
  assert.ok(raw1 > 10_000_000n && raw1 < 10_010_000n, `10 USDC and a tag under a cent: ${one.amount}`);
  assert.deepEqual([one.from, one.status, one.pay.chain_id, one.pay.calls.length, one.pay.calls[0].to], [alice, 'open', '0x2105', 1, USDC_BASE]);
  const [to, amt] = ERC20().decodeFunctionData('transfer', one.pay.calls[0].data);
  assert.deepEqual([to.toLowerCase(), amt], [TREASURY, raw1], 'to the treasury, the tagged amount');
  const tags = new Set([raw1]);
  for (let i = 0; i < 5; i++) tags.add(ethers.parseUnits((await dt.create(B, { chain: 'base', token: 'USDC', amount_cents: 1000 })).amount, 6));
  assert.equal(tags.size, 6, 'no two waiting top-ups share a tagged amount');
  await db.query(`UPDATE direct_topups SET status = 'expired' WHERE account_id = $1`, [B]);

  // ── Reported by the page: found, confirmed, credited once ──
  await assert.rejects(dt.reportSent(A, one.id, 'nope'), /isn't a transaction hash/);
  const h1 = transfer(alice, TREASURY, raw1, 1001);
  chain.block = 1001;
  assert.equal((await dt.reportSent(A, one.id, h1)).status, 'sent');
  await dt.tick();
  assert.equal((await dt.read(A, one.id)).status, 'seen');
  assert.equal(await credits.balance(A), 0, 'not before 12 confirmations');
  chain.block = 1013;
  await dt.tick();
  await dt.tick();
  assert.equal((await dt.read(A, one.id)).status, 'credited');
  assert.equal(await credits.balance(A), 1000, '$10 credited (the tag is under a cent)');

  // ── Not reported (the tab was closed): the treasury scan finds it ──
  const two = await dt.create(A, { chain: 'base', token: 'USDC', amount_cents: 2500 });
  const raw2 = ethers.parseUnits(two.amount, 6);
  // Other transfers to the treasury in the same blocks: an x402 payment from the same wallet (a round amount), and
  // 25 USDC from Bob. Neither is a waiting top-up's tagged amount, so neither is credited or listed.
  transfer(alice, TREASURY, 500_000n, 1014);
  transfer(bob, TREASURY, 25_000_000n, 1014);
  const h2 = transfer(alice, TREASURY, raw2, 1015);
  chain.block = 1015;
  await dt.tick();
  const seen2 = await dt.read(A, two.id);
  assert.deepEqual([seen2.status, seen2.tx_hash], ['seen', h2]);
  chain.block = 1030;
  await dt.tick();
  assert.equal(await credits.balance(A), 3500);
  assert.deepEqual(await dt.listUnmatched(), [], 'an x402 payment or any other transfer is not a top-up');

  // ── Someone reports another account's transfer: never credited to them ──
  // A different amount from Alice's: tags are unique only among waiting top-ups, so the same $25 could draw her
  // credited top-up's tag (1 in 9,999), and her transfer would then be the amount asked, from another wallet.
  const bobs = await dt.create(B, { chain: 'base', token: 'USDC', amount_cents: 2600 });
  const r = await dt.reportSent(B, bobs.id, h2);
  assert.equal(r.status, 'sent');
  await dt.tick();
  const back = await dt.read(B, bobs.id);
  assert.deepEqual([back.status, back.tx_hash, back.note], ['open', null, 'that transaction isn\'t a payment for this top-up']);
  assert.equal(await credits.balance(B), 0);

  // ── The tagged amount from a wallet that isn't the account's: listed, credited by the admin once ──
  const rawB = ethers.parseUnits(bobs.amount, 6);
  const stranger = ethers.Wallet.createRandom().address.toLowerCase();
  const h3 = transfer(stranger, TREASURY, rawB, 1031);
  chain.block = 1031;
  await dt.tick();
  assert.equal((await dt.read(B, bobs.id)).status, 'open', 'not credited by itself');
  const [u] = await dt.listUnmatched();
  assert.deepEqual([u.chain, u.tx_hash, u.from, u.amount_cents, u.topup.account_id, u.topup.wallet], ['base', h3, stranger, 2600, Number(B), bob]);
  assert.match(u.reason, /from a wallet that isn't the account's/);
  await dt.tick();
  assert.equal((await dt.listUnmatched()).length, 1, 'listed once');
  const done = await dt.resolveUnmatched(u.id, 'credit', { wallet: '0xadmin', reason: 'Bob paid from his exchange account' });
  assert.deepEqual(done, { id: u.id, resolution: 'credited', credited_cents: 2600 });
  assert.equal(await credits.balance(B), 2600);
  await assert.rejects(dt.resolveUnmatched(u.id, 'credit', { wallet: '0xadmin', reason: 'again' }), /Already credited/);
  assert.equal((await dt.read(B, bobs.id)).status, 'credited');
  assert.deepEqual(await dt.listUnmatched(), []);
  const { rows: log } = await db.query(`SELECT action, reason FROM admin_log WHERE key = $1`, [`treasury_unmatched:${u.id}`]);
  assert.deepEqual(log, [{ action: 'topup_unmatched_credit', reason: 'Bob paid from his exchange account' }]);

  // ── A reorg: seen, then gone before it's deep enough: back to waiting, never credited ──
  const three = await dt.create(A, { chain: 'base', token: 'USDC', amount_cents: 700 });
  const h4 = transfer(alice, TREASURY, ethers.parseUnits(three.amount, 6), 1032);
  chain.block = 1032;
  await dt.tick();
  assert.equal((await dt.read(A, three.id)).status, 'seen');
  delete chain.receipts[h4];
  chain.logs = chain.logs.filter(l => l.transactionHash !== h4);
  chain.block = 1050;
  await dt.tick();
  const reorged = await dt.read(A, three.id);
  assert.equal(reorged.status, 'sent');
  assert.match(reorged.note, /reorg/);
  assert.equal(await credits.balance(A), 3500);
  await db.query(`UPDATE direct_topups SET expires_at = now() - interval '1 minute' WHERE id = $1`, [three.id]);
  await dt.tick();
  assert.equal((await dt.read(A, three.id)).status, 'expired');

  // ── Nothing waiting: no calls to the chain at all ──
  await db.query(`UPDATE direct_topups SET status = 'expired' WHERE status IN ('open', 'sent', 'seen')`);
  calls.length = 0;
  await dt.tick();
  await dt.tick();
  assert.deepEqual(calls, [], 'idle: not one call');

  // ── Solana: a transferChecked the wallet signs, credited when finalized ──
  sol.ata = false;
  await assert.rejects(dt.create(A, { chain: 'solana', token: 'USDC', amount_cents: 1000 }), /treasury's USDC account on Solana isn't set up yet/);
  sol.ata = true;
  sol.sim = { err: { InstructionError: [0, 'Custom'] }, logs: ['Program log: Error: insufficient funds'] };
  await assert.rejects(dt.create(A, { chain: 'solana', token: 'USDC', amount_cents: 1000 }), /doesn't hold 10\.\d+ USDC/);
  sol.sim = null;
  const s1 = await dt.create(A, { chain: 'solana', token: 'USDC', amount_cents: 1000 });
  assert.equal(s1.from, aliceSol);
  const k = require('@solana/kit');
  const msg = k.getCompiledTransactionMessageDecoder().decode(k.getTransactionDecoder().decode(Buffer.from(s1.pay.transaction, 'base64')).messageBytes);
  assert.equal(String(msg.staticAccounts[0]), aliceSol, 'the user pays the network fee and signs');
  assert.equal(msg.instructions.length, 1, 'one instruction: the transfer');
  const ix = msg.instructions[0];
  assert.equal(String(msg.staticAccounts[ix.programAddressIndex]), dt.SOLANA_USDC.program);
  assert.equal(ix.data[0], 12, 'transferChecked');
  const rawS1 = BigInt(new DataView(Uint8Array.from(ix.data).buffer).getBigUint64(1, true));
  assert.equal(rawS1, ethers.parseUnits(s1.amount, 6));
  const [src, mint, dst] = ix.accountIndices.map(i => String(msg.staticAccounts[i]));
  assert.deepEqual([src, mint, dst], [await dt.ata(aliceSol), dt.SOLANA_USDC.mint, await dt.ata(SOL_TREASURY)], 'from the user\'s USDC account to the treasury\'s');

  const solTx = (sender, raw, slot, err = null) => ({
    slot, meta: { err,
      preTokenBalances: [{ mint: dt.SOLANA_USDC.mint, owner: sender, uiTokenAmount: { amount: '50000000' } }, { mint: dt.SOLANA_USDC.mint, owner: SOL_TREASURY, uiTokenAmount: { amount: '0' } }],
      postTokenBalances: [{ mint: dt.SOLANA_USDC.mint, owner: sender, uiTokenAmount: { amount: String(50000000n - raw) } }, { mint: dt.SOLANA_USDC.mint, owner: SOL_TREASURY, uiTokenAmount: { amount: String(raw) } }] },
  });
  const sig1 = ethers.encodeBase58(crypto.randomBytes(64));
  await dt.reportSent(A, s1.id, sig1);
  await dt.tick();
  assert.equal((await dt.read(A, s1.id)).status, 'sent', 'not finalized yet');
  sol.txs[sig1] = solTx(aliceSol, rawS1, 500);
  await dt.tick();
  assert.equal((await dt.read(A, s1.id)).status, 'credited');
  assert.equal(await credits.balance(A), 4500);

  // Not reported: the scan of the treasury's USDC account finds it.
  const s2 = await dt.create(A, { chain: 'solana', token: 'USDC', amount_cents: 600 });
  const sig2 = ethers.encodeBase58(crypto.randomBytes(64));
  sol.txs[sig2] = solTx(aliceSol, ethers.parseUnits(s2.amount, 6), 520);
  sol.sigs = [{ signature: sig2, slot: 520, blockTime: Math.floor(Date.now() / 1000), err: null }, { signature: sig1, slot: 500, blockTime: Math.floor(Date.now() / 1000), err: null }];
  await dt.tick();
  await dt.tick();
  assert.equal((await dt.read(A, s2.id)).status, 'credited');
  assert.equal(await credits.balance(A), 5100);
  const credited = (await credits.history(A)).filter(h => h.reason === 'deposit').length;
  assert.equal(credited, 4, 'four top-ups paid, four credits: none twice');
});

const ERC20 = () => new ethers.Interface(['function transfer(address to, uint256 amount) returns (bool)']);
