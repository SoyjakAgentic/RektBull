/**
 * Orders on Solana (src/trade/solanaOrders.js): the order program's client
 * and transactions, the executor key, the order's terms and worst case, and
 * the whole path on the real database with a stand-in chain and Jupiter:
 * placed, confirmed from the chain, fired by its price, filled by the
 * executor (signed, checked, sent), confirmed from the program's event;
 * below the floor not sent; Meme Watch exits fired by its alerts; the
 * emergency stop; cancelling. The program itself runs the same transactions
 * in solana/programs/rektbull-orders/tests/js_client.rs.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const k = require('@solana/kit');

const DB = process.env.TEST_DATABASE_URL;
Object.assign(process.env, { DATABASE_URL: DB || '', JWT_SECRET: 'test-secret' });
const env = require('../src/config/env');
const op = require('../src/trade/solanaOrderProgram');
const otx = require('../src/trade/solanaOrderTx');
const ex = require('../src/trade/solanaExecutor');
const orders = require('../src/trade/solanaOrders');
const { wire } = require('./helpers/kmsWire'); // KMS's real wire format and integrity fields
const { encode: b58 } = require('../src/lib/base58');
const cache = require('../src/lib/cache');

const PROGRAM = 'CYiK4necGUc4CZZmGM9CALRAurATaE1qR3dc6UJoUAsZ';
const FEE_WALLET = 'FeeWa11et1111111111111111111111111111111111';
const SOL = 1_000_000_000n;
const sha8 = s => crypto.createHash('sha256').update(s).digest().subarray(0, 8);

test('the client speaks the program\'s layouts: instruction ids, the order account, the Filled event, the price and fee maths', async () => {
  assert.deepEqual(op.DISC.placeOrder, sha8('global:place_order'));
  assert.deepEqual(op.DISC.fill, sha8('global:fill'));
  assert.equal(op.ORDER_SPACE, 186, '8 + Order::INIT_SPACE');
  const user = ex.fromSeed(Buffer.alloc(32, 7)).address;
  assert.equal(user, 'GmaDrppBC7P5ARKV8g3djiwP89vz1jLK23V2GBjuAEGB', 'the Rust tests\' user key');
  const { instruction, order } = await op.placeOrder({ program: PROGRAM, owner: user, nonce: 5n, executor: user, inputMint: op.WSOL, outputMint: FEE_WALLET, outputNative: false, amountIn: 7n, minAmountOut: 3n, validUntil: 99 });
  assert.equal(instruction.data.length, 8 + 8 + 32 * 3 + 1 + 8 * 4);
  assert.equal(order, await op.orderOf(PROGRAM, user, 5n));
  // An order account as the program writes it, read back.
  const acct = Buffer.concat([op.DISC.order, ...[user, user, op.WSOL, FEE_WALLET].map(a => Buffer.from(k.getAddressEncoder().encode(a))), Buffer.from([1]),
    ...[10n, 9n, 4n, 0n, 1234n, 5n].map(n => { const b = Buffer.alloc(8); b.writeBigInt64LE(n); return b; }), Buffer.from([254])]);
  assert.deepEqual(op.decodeOrder(acct), { owner: user, executor: user, inputMint: op.WSOL, outputMint: FEE_WALLET, outputNative: true, amountIn: 10n, minAmountOut: 9n, filledIn: 4n, validAfter: 0n, validUntil: 1234n, nonce: 5n, bump: 254 });
  assert.equal(op.decodeOrder(Buffer.alloc(186)), null, 'not an order');
  const ev = Buffer.concat([op.DISC.filled, Buffer.from(k.getAddressEncoder().encode(order)), Buffer.from(k.getAddressEncoder().encode(user)), ...[50n, 5n, 495n, 450n].map(n => { const b = Buffer.alloc(8); b.writeBigUInt64LE(n); return b; })]);
  assert.deepEqual(op.filledEvents(['Program log: x', `Program data: ${ev.toString('base64')}`]), [{ order, owner: user, amountIn: 50n, fee: 5n, delivered: 495n, minimum: 450n }]);
  // The user's price for part of an order rounds up, as the program's mul_div_ceil; the fee rounds down.
  assert.equal(op.minimumFor(1000n, 1n, 3n), 334n);
  assert.equal(op.minimumFor(1n, 1n, 1_000_000n), 1n);
  assert.equal(op.feeOf(99n), 0n);
  assert.equal(op.feeOf(SOL), SOL / 100n);
});

test('the transactions the program\'s own test runs are today\'s code (solana/programs/rektbull-orders/tests/js_client.json)', async () => {
  const fixture = require('../solana/scripts/js_client_fixture');
  assert.equal(fs.readFileSync(fixture.OUT, 'utf8'), await fixture.text(), 'rebuild it: node solana/scripts/js_client_fixture.js');
});

test('the executor key: KMS Ed25519 checked before use, a dev key only off mainnet and never in production', async () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  const pem = publicKey.export({ format: 'pem', type: 'spki' });
  const calls = [];
  const client = (algorithm = 'EC_SIGN_ED25519', bad = false) => wire({
    getPublicKey: async () => [{ pem, algorithm }],
    asymmetricSign: async ({ name, data }) => { calls.push(name); return [{ name, signature: bad ? Buffer.alloc(64, 1) : crypto.sign(null, data, privateKey) }]; },
  });
  const kms = await ex.fromKms('projects/p/locations/l/keyRings/r/cryptoKeys/executor/cryptoKeyVersions/1', client());
  assert.equal(kms.address, b58(raw));
  const msg = Buffer.from('a fill');
  assert.ok(crypto.verify(null, msg, publicKey, await kms.sign(msg)));
  await assert.rejects(ex.fromKms('v', client('EC_SIGN_SECP256K1_SHA256')), /not EC_SIGN_ED25519/);
  await assert.rejects((await ex.fromKms('v', client(undefined, true))).sign(msg), /doesn't verify/);

  const saved = { ...env };
  const user = () => ex.fromSeed(Buffer.alloc(32, 7)).address;
  try {
    Object.assign(env, { kmsSolanaExecutorKeyVersion: '', devSolanaExecutorKey: Buffer.alloc(32, 9).toString('hex'), solanaOrdersExecutor: '', databaseUrl: '' });
    ex._reset();
    await assert.rejects(ex.executor({ rpc: { solanaRpc: async () => ex.MAINNET_GENESIS } }), /only sign off mainnet/);
    ex._reset();
    Object.assign(env, { nodeEnv: 'production' });
    await assert.rejects(ex.executor({ rpc: { solanaRpc: async () => 'devnet' } }), /refused in production/);
    ex._reset();
    Object.assign(env, { nodeEnv: 'test', solanaOrdersExecutor: 'J2xccRtuG43drESLYznHhLhQkLTdfepcKYbiQ9BsJVaf' });
    assert.equal((await ex.executor({ rpc: { solanaRpc: async () => 'devnet' } })).address, 'J2xccRtuG43drESLYznHhLhQkLTdfepcKYbiQ9BsJVaf');
    ex._reset();
    Object.assign(env, { solanaOrdersExecutor: user() });
    await assert.rejects(ex.executor({ rpc: { solanaRpc: async () => 'devnet' } }), /users' orders name the latter/);
  } finally { Object.assign(env, saved); ex._reset(); }
});

test('tips never through a lookup table: masked in place, so every other entry keeps its index', () => {
  const T = 'SysvarC1ock11111111111111111111111111111111';
  const [A, B, TIP, EXEC] = ['So11111111111111111111111111111111111111112', 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', '96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5', 'SysvarRent111111111111111111111111111111111'];
  const r = orders.chain.addTips([], { [T]: [A, TIP, B] }, [{ route: 'jito', account: TIP, lamports: 1000 }], EXEC);
  assert.deepEqual(r.tables[T], [A, T, B], 'B is still at index 2, where the chain has it');
  assert.equal(r.instructions.length, 1);
  // Compiled: an instruction's B is read from the table at index 2 (removing the tip would have made it 1: the tip's).
  const k = require('@solana/kit');
  const ix = { programAddress: k.address('ComputeBudget111111111111111111111111111111'), accounts: [{ address: k.address(B), role: k.AccountRole.WRITABLE }], data: new Uint8Array([1]) };
  const t = orders.chain.addTips([ix], { [T]: [A, TIP, B] }, [{ route: 'jito', account: TIP, lamports: 1000 }], EXEC);
  const c = require('../src/trade/solanaOrderTx').compile({ payer: EXEC, instructions: t.instructions, blockhash: 'GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi', lastValidBlockHeight: 1, tables: t.tables });
  const lookups = k.getCompiledTransactionMessageDecoder().decode(c.tx.messageBytes).addressTableLookups;
  assert.deepEqual(lookups.map(l => [l.lookupTableAddress, [...l.writableIndexes], [...l.readonlyIndexes]]), [[T, [2], []]], 'and the tip account is named in the transaction itself');
  assert.deepEqual(orders.chain.addTips([], { [T]: [A] }, [], EXEC).tables, { [T]: [A] });
});

test('an order\'s terms: the trigger, the floor after the 1% fee, and the worst case in plain words', () => {
  const s = { stop_loss_pct: 20, take_profit_pct: 50 };
  const stop = orders.terms('stop_loss', SOL, {}, s);
  assert.equal(stop.triggerOut, 8n * SOL / 10n, 'down 20%');
  assert.equal(stop.minOut, 65n * SOL / 100n - 65n * SOL / 10000n, 'the floor: down 35% by default, less the 1% fee');
  assert.throws(() => orders.terms('stop_loss', SOL, { stop_pct: 30, floor_pct: 25 }, s), /floor must be below your stop/);
  const take = orders.terms('take_profit', SOL, { take_pct: 100, slippage_pct: 5 }, s);
  assert.equal(take.triggerOut, 2n * SOL);
  assert.equal(take.minOut, 19n * SOL / 10n - 19n * SOL / 1000n);
  const exit = orders.terms('meme_watch_exit', SOL, {}, s);
  assert.equal(exit.triggerOut, null);
  assert.equal(exit.minOut, SOL / 2n - SOL / 200n, 'down 50% by default');
  const w = orders.worstCase({ kind: 'stop_loss', amountWhole: 1000, symbol: 'BULL', minOut: exit.minOut, validUntil: Date.UTC(2026, 11, 24) });
  assert.match(w[0], /Worst case, even if RektBull were hacked: your 1,000 BULL are sold for 0\.495 SOL after the 1% fee \(your floor\), at a moment RektBull picks before 2026-12-24, even if the market is higher then\./);
  assert.match(w[1], /only these coins/);
  assert.match(w[2], /can't fill below it: you keep the coins/);
});

test('off until set up: a plain reason, and nothing runs', async () => {
  const saved = { ...env };
  try {
    Object.assign(env, { solanaOrdersEnabled: false });
    assert.match(orders.config().off, /open once RektBull's order program has been audited and deployed/);
    assert.deepEqual(Object.keys(await orders.tick()), ['skipped']);
    Object.assign(env, { solanaOrdersEnabled: true, solanaOrdersProgramId: PROGRAM, solanaOrdersExecutor: '', solanaOrdersFeeWallet: FEE_WALLET });
    assert.match(orders.config().off, /SOLANA_ORDERS_EXECUTOR/);
  } finally { Object.assign(env, saved); }
});

/* ── The whole path, on the real database, with a stand-in chain and Jupiter ── */

const TOKEN = 'Ce9JBbxPQx2cAJjhFi9NEkmqGJGTVFBTHmYSGFTwpump';
const SEED_USER = Buffer.alloc(32, 7);
const SEED_EXEC = Buffer.alloc(32, 9);

/** A token account's 165 bytes. */
function tokenAccountData({ mint, owner, amount, delegate = null, delegated = 0n }) {
  const b = Buffer.alloc(165);
  const e = k.getAddressEncoder();
  b.set(e.encode(mint), 0); b.set(e.encode(owner), 32); b.writeBigUInt64LE(BigInt(amount), 64);
  if (delegate) { b.writeUInt32LE(1, 72); b.set(e.encode(delegate), 76); }
  b[108] = 1; b.writeBigUInt64LE(BigInt(delegated), 121);
  return b;
}
/** The instructions of a wire transaction: [{ program, accounts, data }]. */
function decodeTx(base64) {
  const t = k.getTransactionDecoder().decode(Buffer.from(base64, 'base64'));
  const m = k.getCompiledTransactionMessageDecoder().decode(t.messageBytes);
  return { t, m, ixs: m.instructions.map(i => ({ program: m.staticAccounts[i.programAddressIndex], accounts: (i.accountIndices || []).map(x => m.staticAccounts[x]), data: Buffer.from(i.data || []) })) };
}
/** The order account place_order would write, from its instruction. */
function orderFromPlace(ix) {
  const d = ix.data;
  const keyAt = at => d.subarray(at, at + 32);
  const owner = Buffer.from(k.getAddressEncoder().encode(ix.accounts[0]));
  return Buffer.concat([op.DISC.order, owner, keyAt(16), keyAt(48), keyAt(80), d.subarray(112, 113), d.subarray(113, 129), Buffer.alloc(8), d.subarray(129, 145), d.subarray(8, 16), Buffer.from([255])]);
}

test('orders on Solana, end to end: placed, confirmed, fired, filled by the executor, confirmed; below the floor; Meme Watch exits; the stop; cancelling', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  const user = ex.fromSeed(SEED_USER);
  const exec = ex.fromSeed(SEED_EXEC);
  const saved = { ...env };
  Object.assign(env, {
    solanaOrdersEnabled: true, solanaOrdersProgramId: PROGRAM, solanaOrdersExecutor: exec.address, solanaOrdersFeeWallet: FEE_WALLET,
    devSolanaExecutorKey: SEED_EXEC.toString('hex'), kmsSolanaExecutorKeyVersion: '', nodeEnv: 'test',
  });
  ex._reset();
  const rpc = require('../src/providers/rpc');
  const jupiter = require('../src/providers/jupiter');
  const dexscreener = require('../src/providers/dexscreener');
  const prices = require('../src/providers/prices');
  const orig = { rpc: rpc.solanaRpc, build: jupiter.build, quote: jupiter.quote, pairs: dexscreener.pairs, usd: prices.usdPrice };
  t.after(async () => {
    Object.assign(rpc, { solanaRpc: orig.rpc }); Object.assign(jupiter, { build: orig.build, quote: orig.quote });
    dexscreener.pairs = orig.pairs; prices.usdPrice = orig.usd; Object.assign(env, saved); ex._reset();
    await db.getPool().end();
  });

  const { rows: [{ id: acct }] } = await db.query(`INSERT INTO accounts (wallet, solana_wallet) VALUES ('0x${'ab'.repeat(20)}', $1) RETURNING id`, [user.address]);
  const account = { id: acct, wallet: `0x${'ab'.repeat(20)}`, solana_wallet: user.address };
  const source = await op.ataOf(user.address, op.P.token, TOKEN);
  const delegate = await op.delegateOf(PROGRAM);
  const transit = await op.transitOf(PROGRAM, user.address);

  // The stand-in chain: accounts by address, and what was sent.
  const chain = new Map();
  const put = (address, data, owner = op.P.token, lamports = 2_039_280) => chain.set(address, { data: [Buffer.from(data).toString('base64'), 'base64'], owner, lamports, executable: false });
  const mint = Buffer.alloc(82); mint[44] = 6; mint[45] = 1;
  put(TOKEN, mint);
  put(source, tokenAccountData({ mint: TOKEN, owner: user.address, amount: 1_000_000_000n })); // 1,000 coins
  const sent = [];
  let notLanded = false; // a fill not seen onchain yet
  let landed = null; // the Filled event the next confirmed fill shows
  let quoteNow = SOL; // what Jupiter would pay for all 1,000 coins
  rpc.solanaRpc = async (method, params) => {
    switch (method) {
      case 'getAccountInfo': return { value: params[0] === PROGRAM ? { executable: true, data: { parsed: { info: { programData: 'PD' } } } } : { data: { parsed: { info: { authority: null } } } } };
      case 'getGenesisHash': return 'devnet-genesis';
      case 'getMultipleAccounts': return { value: params[0].map(a => chain.get(a) || null) };
      case 'getLatestBlockhash': return { value: { blockhash: 'GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi', lastValidBlockHeight: 500 } };
      case 'getBlockHeight': return 400;
      case 'getRecentPrioritizationFees': return [{ prioritizationFee: 2000 }];
      case 'simulateTransaction': {
        const { ixs } = decodeTx(params[0]);
        // Each order account asked for, as the program would write it (one per place_order: take-profits in steps place several).
        const placed = ixs.filter(i => i.program === PROGRAM && i.data.subarray(0, 8).equals(op.DISC.placeOrder));
        return { value: { err: null, unitsConsumed: 60_000, logs: [], accounts: placed.map(place => ({ data: [orderFromPlace(place).toString('base64'), 'base64'] })) } };
      }
      case 'sendTransaction': sent.push(params[0]); return 'ok';
      case 'getSignatureStatuses': return { value: params[0].map(() => (notLanded ? null : { confirmationStatus: 'confirmed', err: null })) };
      case 'getTransaction': return { meta: { err: null, logMessages: landed ? [`Program ${PROGRAM} invoke [1]`, `Program data: ${landed.toString('base64')}`, `Program ${PROGRAM} success`] : [] } };
      default: throw new Error(`unexpected RPC ${method}`);
    }
  };
  // Selling 1,000 coins brings quoteNow lamports; buying, a lamport of SOL brings buyRate raw units of the coin.
  let buyRate = 1;
  const quoted = (inputMint, amount) => (inputMint === op.WSOL ? BigInt(Math.floor(Number(amount) * buyRate)) : quoteNow * BigInt(amount) / 1_000_000_000n);
  jupiter.quote = async ({ inputMint, amount }) => quoted(inputMint, amount);
  jupiter.build = async ({ inputMint, outputMint, amount, slippageBps, taker }) => {
    const out = quoted(inputMint, amount);
    const data = Buffer.alloc(8 + 22); require('../src/trade/solana').ROUTE_V2.copy(data, 0);
    data.writeBigUInt64LE(BigInt(amount), 8); data.writeBigUInt64LE(out, 16); data.writeUInt16LE(slippageBps, 24);
    const acc = (pubkey, isSigner = false, isWritable = false) => ({ pubkey, isSigner, isWritable });
    return {
      outAmount: String(out), routePlan: [{ swapInfo: { label: 'PumpSwap' } }], addressesByLookupTableAddress: {},
      swapInstruction: { programId: op.P.jupiter, data: data.toString('base64'), accounts: [
        acc(taker, true, true), acc(await op.ataOf(taker, op.P.token, inputMint), false, true), acc(await op.ataOf(taker, op.P.token, outputMint), false, true),
        acc(inputMint), acc(outputMint), acc(op.P.token), acc(op.P.token), acc(op.P.jupiter), acc('D8cy77BBepLMngZx6ZukaTff5hCt1HrWyKk3Hnd9oitf'), acc(op.P.jupiter),
        // A sale routed through pump.fun: its volume account for the trader (transit), which doesn't exist yet.
        ...(inputMint !== op.WSOL ? [acc(await op.volumeOf(op.P.pumpFun, taker), false, true)] : []),
      ] },
    };
  };
  let priceUsd = 0.15; // a coin's price: 1,000 coins = $150 = 1 SOL at $150
  dexscreener.pairs = async () => ({ [TOKEN]: { price_usd: priceUsd, symbol: 'BULL' } });
  prices.usdPrice = async () => 150;

  // 1. A stop-loss: the checks, the worst case, and a transaction for the user's wallet that places the order and approves only these coins.
  const p = await orders.prepare(account, { kind: 'stop_loss', token: TOKEN, stop_pct: 20, floor_pct: 40, days: 7 });
  assert.equal(p.order.state, 'prepared');
  assert.equal(p.order.trigger_sol, '0.8');
  assert.equal(p.order.floor_sol, '0.594', 'down 40%, less the 1% fee');
  assert.match(p.worst_case[0], /your 1,000 BULL are sold for 0\.594 SOL after the 1% fee \(your floor\)/);
  assert.equal(p.costs.order_deposit_sol, '0.00218544');
  const placed = decodeTx(p.solana.transaction);
  assert.deepEqual(Object.keys(placed.t.signatures), [user.address], 'only the user signs it');
  const approve = placed.ixs.find(i => i.program === op.P.token);
  assert.equal(approve.data[0], 13, 'ApproveChecked');
  assert.equal(approve.data.readBigUInt64LE(1), 1_000_000_000n, 'for exactly the coins this order sells');
  assert.equal(approve.accounts[2], delegate, 'to the program\'s delegate, nobody else');
  const placeIx = placed.ixs.find(i => i.program === PROGRAM);
  assert.equal(placeIx.accounts[1], p.order.order_address);
  assert.equal(Buffer.from(placeIx.data.subarray(16, 48)).equals(Buffer.from(k.getAddressEncoder().encode(exec.address))), true, 'it names RektBull\'s executor');

  // 2. The wallet sent it: confirmed from the chain.
  assert.equal((await orders.confirm(account, p.order.id)).waiting, true, 'not on the chain yet');
  put(p.order.order_address, orderFromPlace(placeIx), PROGRAM);
  put(source, tokenAccountData({ mint: TOKEN, owner: user.address, amount: 1_000_000_000n, delegate, delegated: 1_000_000_000n }));
  assert.equal((await orders.confirm(account, p.order.id)).state, 'open');

  // 3. The price falls past the trigger: it fires, and the executor fills it. The sale quotes below the floor first: nothing is sent.
  priceUsd = 0.11; // $110 of coins = 0.733 SOL: below the 0.8 SOL trigger
  quoteNow = 55n * SOL / 100n; // but Jupiter pays 0.55 SOL: below the 0.594 floor
  await orders.tick();
  let [row] = (await db.query('SELECT * FROM solana_orders WHERE id = $1', [p.order.id])).rows;
  assert.equal(row.state, 'triggered');
  assert.match(row.trigger_reason.source, /DexScreener/);
  assert.match(row.last_error, /below the floor/);
  assert.equal(sent.length, 0, 'nothing sent below the floor');
  const { rows: floorAlerts } = await db.query(`SELECT title FROM monitor_alerts WHERE kind = 'solana_order'`);
  assert.match(floorAlerts[0].title, /Stop-loss on BULL: it can't fill at your floor/);

  // The market comes back above the floor, but the route goes through pump.fun and the user's order address has no
  // volume account there yet: RektBull doesn't pay for it. Nothing is sent; the user is asked for the one-time setup.
  quoteNow = 70n * SOL / 100n;
  await db.query('UPDATE solana_orders SET next_attempt_at = now() WHERE id = $1', [p.order.id]);
  await orders.tick();
  assert.equal(sent.length, 0, 'nothing sent: the setup is the user\'s');
  assert.match((await db.query('SELECT last_error FROM solana_orders WHERE id = $1', [p.order.id])).rows[0].last_error, /^needs a one-time setup/);
  assert.equal((await orders.list(account)).setup_needed, true);
  const { rows: setupAlerts } = await db.query(`SELECT title FROM monitor_alerts WHERE kind = 'solana_order' AND title LIKE '%setup%'`);
  assert.deepEqual(setupAlerts.map(a => a.title), ['Stop-loss on BULL: it needs a one-time setup from your wallet']);
  const setup = await orders.setup(account);
  assert.deepEqual(setup.needed, [op.P.pumpFun, op.P.pumpAmm]);
  const setupIxs = decodeTx(setup.solana.transaction);
  assert.deepEqual(Object.keys(setupIxs.t.signatures), [user.address], 'the user signs it');
  assert.deepEqual(setupIxs.ixs.map(i => [i.program, i.accounts[0], i.accounts[1]]), [[op.P.pumpFun, user.address, transit], [op.P.pumpAmm, user.address, transit]], 'paid by the user, for their order address');
  assert.ok(setupIxs.ixs.every(i => i.data.equals(op.DISC.initVolume)));
  // Their wallet sent it: the fill is built, checked, simulated, signed by the executor and sent.
  for (const v of [op.P.pumpFun, op.P.pumpAmm]) put(await op.volumeOf(v, transit), Buffer.alloc(137), v);
  // Through Jito (privateSend.js): a single-transaction bundle, the executor's tip in the fill itself, not the usual way.
  const privateSend = require('../src/trade/privateSend');
  const TIPS = Array.from({ length: 8 }, () => b58(crypto.randomBytes(32)));
  const jito = [];
  let jitoAnswer = () => ({ jsonrpc: '2.0', id: 1, result: 'accepted' });
  privateSend._setTransport(async (url, body) => { jito.push({ url, body }); return body.method === 'getTipAccounts' ? { result: TIPS } : jitoAnswer(); },
    async url => (url === 'https://bundles.jito.wtf/api/v1/bundles/tip_floor' ? [{ landed_tips_50th_percentile: 0.00001, landed_tips_75th_percentile: 0.00005 }] : null));
  t.after(() => privateSend._setTransport(async () => { throw new Error('no network in tests'); }));
  env.solanaJitoUrl = 'https://mainnet.block-engine.jito.wtf';
  // And Helius Sender's staked route at the same time (its key is in the URL, a secret), with its own tip.
  env.heliusSenderUrl = 'https://beta.helius-rpc.com/fast?api-key=test';
  env.solanaSenderTipLamports = 5000;
  notLanded = true;
  await db.query('UPDATE solana_orders SET next_attempt_at = now() WHERE id = $1', [p.order.id]);
  await orders.tick();
  assert.equal(sent.length, 0, 'not sent the usual way');
  const toJito = jito.filter(j => j.body.method === 'sendTransaction' && j.url.includes('jito'));
  const toSender = jito.filter(j => j.body.method === 'sendTransaction' && j.url.includes('helius'));
  assert.deepEqual([toJito.length, toSender.length], [1, 1], 'both routes, at the same time');
  assert.equal(toJito[0].url, 'https://mainnet.block-engine.jito.wtf/api/v1/transactions?bundleOnly=true');
  assert.equal(toSender[0].body.params[0], toJito[0].body.params[0], 'the same signed transaction (one signature: it lands once)');
  assert.match(toSender[0].url, /swqos_only=true/);
  const tipIxs = decodeTx(toJito[0].body.params[0]).ixs.filter(i => i.program === op.P.system);
  const tipIx = tipIxs[0];
  assert.ok(tipIx, 'the tip is in the fill itself, so it\'s paid only if the fill lands');
  assert.deepEqual([tipIx.accounts[0], privateSend.JITO_TIP_ACCOUNTS.includes(tipIx.accounts[1]), TIPS.includes(tipIx.accounts[1])], [exec.address, true, false], 'from the executor to one of Jito\'s pinned tip accounts (not one the block engine named, TS-6), named in the transaction itself');
  assert.equal(tipIx.data.readBigUInt64LE(4), 50_000n, 'a stop-loss tips what most bundles that landed lately paid (the 75th percentile)');
  assert.deepEqual([tipIxs.length, tipIxs[1].accounts[0], privateSend.SENDER_TIP_ACCOUNTS.includes(tipIxs[1].accounts[1]), tipIxs[1].data.readBigUInt64LE(4)], [2, exec.address, true, 5000n], 'and Sender\'s tip, from the executor');
  assert.ok(decodeTx(toJito[0].body.params[0]).ixs.some(i => i.program === op.P.compute && i.data[0] === 3), 'with a compute-unit price (Sender refuses one without)');
  await orders.tick();
  assert.equal(sent.length, 0, 'within the grace period: Jito only');
  // Not landed after the grace period: the same signed transaction the usual way (the same signature: it lands once);
  // noted only once the RPC took it.
  await db.query(`UPDATE solana_order_fills SET created_at = now() - interval '20 seconds'`);
  await orders.tick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0], toJito[0].body.params[0]);
  const { rows: [jf] } = await db.query('SELECT sent_via, tip, public_at FROM solana_order_fills');
  assert.deepEqual([jf.sent_via, Number(jf.tip), !!jf.public_at], ['jito+sender', 55_000, true]);
  // Under the emergency stop (it holds every fill), never the usual way, and not once it's lifted either: a row can't
  // tell whether a relay ever had it, and what the stop held isn't sent after it (#204 review). It's still confirmed if a
  // relay had it, until its blockhash expires.
  await db.query(`INSERT INTO solana_order_fills (order_id, signature, amount_in, quoted_out, route, last_valid_block_height, raw_tx, sent_via, tip, created_at)
    SELECT order_id, 'HELDSIG', amount_in, quoted_out, route, last_valid_block_height, 'HELDRAW', sent_via, tip, now() - interval '20 seconds' FROM solana_order_fills LIMIT 1`);
  await require('../src/admin/stops').set('auto_trading', true, { wallet: 'admin', reason: 'test' });
  await orders.tick();
  await require('../src/admin/stops').set('auto_trading', false, { wallet: 'admin', reason: 'test' });
  await orders.tick();
  const { rows: [heldFill] } = await db.query(`SELECT state, raw_tx, public_at FROM solana_order_fills WHERE signature = 'HELDSIG'`);
  assert.deepEqual([sent.length, heldFill.state, heldFill.raw_tx, heldFill.public_at], [1, 'sent', null, null], 'held by the stop: kept to be confirmed, never sent the usual way');
  await db.query(`DELETE FROM solana_order_fills WHERE signature = 'HELDSIG'`);
  notLanded = false;
  env.solanaJitoUrl = '';
  env.heliusSenderUrl = '';
  const fill = decodeTx(sent[0]);
  assert.deepEqual(Object.keys(fill.t.signatures), [exec.address], 'the executor alone signs');
  assert.ok(crypto.verify(null, Buffer.from(fill.t.messageBytes), crypto.createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(k.getAddressEncoder().encode(exec.address))]), format: 'der', type: 'spki' }), Buffer.from(fill.t.signatures[exec.address])));
  const fillIx = fill.ixs.find(i => i.program === PROGRAM);
  assert.equal(fill.ixs.filter(i => i.program === op.P.pumpFun || i.program === op.P.pumpAmm).length, 0, 'the executor never pays for a volume account');
  assert.ok(fillIx.data.subarray(0, 8).equals(op.DISC.fill));
  assert.equal(fillIx.data.readBigUInt64LE(8), 1_000_000_000n, 'all of it: what\'s left, held and approved');
  assert.deepEqual(fillIx.accounts.slice(0, 6), [exec.address, p.order.order_address, user.address, delegate, transit, source]);
  assert.equal(fillIx.accounts[13], FEE_WALLET);
  assert.equal(fillIx.accounts[16], op.P.jupiter, 'the venue');
  const { rows: [f] } = await db.query('SELECT * FROM solana_order_fills');
  assert.equal(f.state, 'sent');
  const { rows: sigs } = await db.query(`SELECT signer, purpose FROM key_signatures`);
  assert.deepEqual(sigs, [{ signer: exec.address, purpose: `solana_fill:${p.order.id}` }], 'each signature logged first');

  // 4. It lands: the program's Filled event says what reached the user; the order is filled and the user told.
  const e = k.getAddressEncoder();
  landed = Buffer.concat([op.DISC.filled, Buffer.from(e.encode(p.order.order_address)), Buffer.from(e.encode(user.address)), ...[1_000_000_000n, 7_000_000n, 693_000_000n, 594_000_000n].map(n => { const b = Buffer.alloc(8); b.writeBigUInt64LE(n); return b; })]);
  chain.delete(p.order.order_address); // a filled order closes
  await orders.tick();
  [row] = (await db.query('SELECT * FROM solana_orders WHERE id = $1', [p.order.id])).rows;
  assert.equal(row.state, 'filled');
  assert.equal(row.delivered, '693000000');
  const mine = await orders.list(account);
  assert.equal(mine.orders[0].delivered_sol, '0.693');
  assert.equal(mine.orders[0].fills[0].state, 'confirmed');
  const { rows: soldAlerts } = await db.query(`SELECT title, detail FROM monitor_alerts WHERE kind = 'solana_order' ORDER BY id`);
  assert.equal(soldAlerts.at(-1).title, 'Stop-loss on BULL: sold');
  assert.match(soldAlerts.at(-1).detail.reasons[0].text, /^Sold 1,000 BULL for 0\.693 SOL, sent to your wallet \(RektBull's fee: 0\.007 SOL\)\.$/);
  // RektBull Points: 30% of the 0.007 SOL fee ($1.05 at $150), at $0.10 a point, once per fill.
  const { rows: pts } = await db.query(`SELECT points::float AS p, fee_usd::float AS fee, source, ref FROM reward_points`);
  assert.deepEqual(pts, [{ p: 3.15, fee: 1.05, source: 'solana_order_fill', ref: mine.orders[0].fills[0].signature }]);

  // 5. A Meme Watch exit needs Meme Watch on; it fires on its critical alerts. With the emergency stop on, nothing is filled.
  await assert.rejects(orders.prepare(account, { kind: 'meme_watch_exit', token: TOKEN }), /Switch on Meme Watch/);
  await db.query(`INSERT INTO agent_settings (account_id, agent, enabled) VALUES ($1, 'meme_watch', true)`, [acct]);
  const mw = await orders.prepare(account, { kind: 'meme_watch_exit', token: TOKEN, floor_pct: 60 });
  const mwPlace = decodeTx(mw.solana.transaction).ixs.find(i => i.program === PROGRAM);
  put(mw.order.order_address, orderFromPlace(mwPlace), PROGRAM);
  await orders.confirm(account, mw.order.id);
  assert.equal(await orders.memeWatchSignal(TOKEN, { source: 'Meme Watch (the stream)', alert: 'BULL on solana: launch-bundle wallets are selling (40% of what they bought is gone)' }), 1);
  await require('../src/admin/stops').set('auto_trading', true, { wallet: 'admin', reason: 'test' });
  assert.deepEqual(await orders.tick(), { stopped: true });
  assert.equal(sent.length, 1, 'the stop holds every fill');
  await require('../src/admin/stops').set('auto_trading', false, { wallet: 'admin', reason: 'test' });

  // 6. Cancelling: the transaction closes the order and, being the last on that account, revokes the approval; then it's cancelled.
  const c = await orders.cancel(account, mw.order.id);
  assert.equal(c.revokes_approval, true);
  const cancelIxs = decodeTx(c.solana.transaction).ixs;
  assert.ok(cancelIxs[0].data.equals(op.DISC.cancelOrder));
  assert.deepEqual([cancelIxs[1].program, cancelIxs[1].data[0]], [op.P.token, 5], 'Revoke');
  chain.delete(mw.order.order_address);
  assert.equal((await orders.refresh(account, mw.order.id)).state, 'cancelled');

  // Download my data includes them.
  const data = await require('../src/privacy/myData').exportAll(account);
  assert.equal(data.solana_orders.length, 2);

  // 7. A limit buy: the Trade desk's buy checks, then the user's SOL wrapped and approved, for at least their limit in coins.
  const dd = require('../src/services/dueDiligence');
  const launches = require('../src/services/launches');
  let verdict = { verdict: 'low', flags: [] };
  dd.quickCheck = async () => verdict;
  launches.forTrade = async () => ({ young: false, risk: 'ok', detail: 'its first pool opened 30 days ago (test)', flags: [] });
  quoteNow = SOL; // selling straight back: 1,000 coins for 1 SOL
  chain.set(user.address, { lamports: 5_000_000_000, owner: '11111111111111111111111111111111', data: ['', 'base64'], executable: false });
  await assert.rejects(orders.prepare(account, { kind: 'limit_buy', token: TOKEN, spend_sol: 5 }), /\$750 is over your per-trade amount of \$500/);
  verdict = { verdict: 'high', flags: [{ id: 'mint', severity: 'high', title: 'Its supply can still be increased' }] };
  await assert.rejects(orders.prepare(account, { kind: 'limit_buy', token: TOKEN, spend_sol: 1 }), err => err.needsAcknowledgement && /Its supply can still be increased/.test(err.message));
  // Confirmed by id: a blanket yes is a 400, and a risk not confirmed (another id) is asked again.
  for (const kind of ['limit_buy', 'stop_loss']) {
    await assert.rejects(orders.prepare(account, { kind, token: TOKEN, spend_sol: 1, acknowledge_risks: true }), err => err.status === 400 && /list of risk ids/.test(err.message));
  }
  await assert.rejects(orders.prepare(account, { kind: 'limit_buy', token: TOKEN, spend_sol: 1, acknowledge_risks: ['bundle'] }), err => err.needsAcknowledgement && err.risks.map(r => r.id).join() === 'mint');
  verdict = { verdict: 'high', flags: [{ id: 'mint', severity: 'high', title: 'Its supply can still be increased' }, { id: 'freeze', severity: 'high', title: 'Its tokens can be frozen' }] };
  await assert.rejects(orders.prepare(account, { kind: 'limit_buy', token: TOKEN, spend_sol: 1, acknowledge_risks: ['mint'] }), err => err.needsAcknowledgement && err.risks.map(r => r.id).join() === 'freeze' && /found 1 high risk: Its tokens can be frozen\./.test(err.message));
  verdict = { verdict: 'high', flags: [{ id: 'mint', severity: 'high', title: 'Its supply can still be increased' }] };
  const lb = await orders.prepare(account, { kind: 'limit_buy', token: TOKEN, spend_sol: 1, dip_pct: 20, slippage_pct: 3, acknowledge_risks: ['mint'] });
  verdict = { verdict: 'low', flags: [] };
  assert.equal(lb.order.side, 'buy');
  assert.equal(lb.order.spend_sol, '1');
  assert.equal(lb.order.coins_when_placed, 990, '0.99 SOL of coins now (the rest is room for the 1%)');
  assert.equal(lb.order.trigger_coins, 1237.5, 'the price down 20%');
  assert.equal(lb.order.min_coins, 1200.375, 'less 3% slippage');
  assert.match(lb.worst_case[0], /^Worst case, even if RektBull were hacked: your 1 SOL buys 1,200\.38 BULL \(your limit less your slippage\), the 1% fee included/);
  assert.match(lb.worst_case[2], /nothing is bought, and your SOL stays in your wallet, wrapped, until you cancel/);
  const wsol = await op.ataOf(user.address, op.P.token, op.WSOL);
  const lbTx = decodeTx(lb.solana.transaction);
  assert.deepEqual(Object.keys(lbTx.t.signatures), [user.address]);
  const wrap = lbTx.ixs.find(i => i.program === '11111111111111111111111111111111');
  assert.deepEqual([wrap.accounts[1], wrap.data.readBigUInt64LE(4)], [wsol, SOL], 'the SOL wrapped into the user\'s own account');
  assert.ok(lbTx.ixs.some(i => i.program === op.P.token && i.data[0] === 17), 'SyncNative');
  const lbApprove = lbTx.ixs.find(i => i.program === op.P.token && i.data[0] === 13);
  assert.deepEqual([lbApprove.accounts[0], lbApprove.accounts[2], lbApprove.data.readBigUInt64LE(1)], [wsol, delegate, SOL], 'only that SOL, to the delegate');
  const lbPlace = lbTx.ixs.find(i => i.program === PROGRAM);
  put(lb.order.order_address, orderFromPlace(lbPlace), PROGRAM);
  put(wsol, tokenAccountData({ mint: op.WSOL, owner: user.address, amount: SOL, delegate, delegated: SOL }));
  assert.equal((await orders.confirm(account, lb.order.id)).state, 'open');

  // The price falls to the limit: it fires. A critical risk found now stops it; a quote below the limit sends nothing.
  priceUsd = 0.1;
  verdict = { verdict: 'critical', flags: [{ severity: 'critical', title: 'It can no longer be sold (a honeypot)' }] };
  await orders.tick();
  [row] = (await db.query('SELECT * FROM solana_orders WHERE id = $1', [lb.order.id])).rows;
  assert.equal(row.state, 'triggered');
  assert.match(row.last_error, /critical risk: It can no longer be sold/);
  assert.equal(sent.length, 1, 'nothing bought');
  verdict = { verdict: 'low', flags: [] };
  buyRate = 1; // 990 coins: below the 1,200.375 limit
  await db.query('UPDATE solana_orders SET next_attempt_at = now() WHERE id = $1', [lb.order.id]);
  await orders.tick();
  assert.match((await db.query('SELECT last_error FROM solana_orders WHERE id = $1', [lb.order.id])).rows[0].last_error, /below the limit/);
  assert.equal(sent.length, 1);
  const { rows: buyAlerts } = await db.query(`SELECT title FROM monitor_alerts WHERE kind = 'solana_order' AND title LIKE 'Limit buy%' ORDER BY id`);
  assert.deepEqual(buyAlerts.map(a => a.title), ['Limit buy on BULL: RektBull\'s token check stopped it', 'Limit buy on BULL: it can\'t fill at your limit']);

  // The price is there: the buy is filled, the coins going only to the user's own account, the 1% in wrapped SOL.
  buyRate = 1.3;
  // Jito refuses it: the usual way at once, never held.
  env.solanaJitoUrl = 'https://mainnet.block-engine.jito.wtf';
  privateSend._resetSpacing(); // (the last send through Jito was moments ago in this test, not a second)
  jitoAnswer = () => ({ jsonrpc: '2.0', id: 1, error: { code: -32097, message: 'Network congested. Endpoint is globally rate limited.' } });
  await db.query('UPDATE solana_orders SET next_attempt_at = now() WHERE id = $1', [lb.order.id]);
  await orders.tick();
  env.solanaJitoUrl = '';
  assert.equal(sent.length, 2);
  assert.equal(sent[1], jito.filter(j => j.body.method === 'sendTransaction').pop().body.params[0], 'the transaction Jito refused, sent the usual way at once');
  const { rows: [bj] } = await db.query('SELECT sent_via, tip, public_at FROM solana_order_fills f JOIN solana_orders o ON o.id = f.order_id WHERE o.id = $1', [lb.order.id]);
  assert.deepEqual([bj.sent_via, Number(bj.tip), !!bj.public_at], ['jito', 10_000, true], 'a limit buy tips the median');
  const bf = decodeTx(sent[1]).ixs.find(i => i.program === PROGRAM);
  assert.equal(bf.data.readBigUInt64LE(8), SOL);
  assert.deepEqual([bf.accounts[5], bf.accounts[6], bf.accounts[9], bf.accounts[11], bf.accounts[14]],
    [wsol, op.WSOL, TOKEN, source, await op.ataOf(FEE_WALLET, op.P.token, op.WSOL)], 'from the user\'s wrapped SOL, the coins to their own account, the fee to the fee wallet\'s');
  landed = Buffer.concat([op.DISC.filled, Buffer.from(e.encode(lb.order.order_address)), Buffer.from(e.encode(user.address)), ...[SOL, 9_900_000n, 1_287_000_000n, 1_200_375_000n].map(n => { const b = Buffer.alloc(8); b.writeBigUInt64LE(n); return b; })]);
  chain.delete(lb.order.order_address);
  await orders.tick();
  [row] = (await db.query('SELECT * FROM solana_orders WHERE id = $1', [lb.order.id])).rows;
  assert.equal(row.state, 'filled');
  const bought = (await orders.list(account)).orders.find(o => o.id === lb.order.id);
  assert.equal(bought.bought_coins, 1287);
  assert.equal(bought.fills[0].coins, 1287);
  const { rows: [boughtAlert] } = await db.query(`SELECT title, detail FROM monitor_alerts WHERE kind = 'solana_order' ORDER BY id DESC LIMIT 1`);
  assert.equal(boughtAlert.title, 'Limit buy on BULL: bought');
  assert.match(boughtAlert.detail.reasons[0].text, /^Bought 1,287 BULL, sent to your wallet, for about 0\.9999 SOL of your wrapped SOL \(RektBull's fee: 0\.0099 SOL\)/);

  // Cancelling the last buy closes the order, revokes the approval and unwraps the SOL.
  const lb2 = await orders.prepare(account, { kind: 'limit_buy', token: TOKEN, spend_sol: 0.5 });
  put(lb2.order.order_address, orderFromPlace(decodeTx(lb2.solana.transaction).ixs.find(i => i.program === PROGRAM)), PROGRAM);
  await orders.confirm(account, lb2.order.id);
  const c2 = await orders.cancel(account, lb2.order.id);
  assert.deepEqual([c2.revokes_approval, c2.unwraps_sol], [true, true]);
  const c2ixs = decodeTx(c2.solana.transaction).ixs;
  assert.deepEqual(c2ixs.map(i => [i.program, i.data[0]]).slice(1), [[op.P.token, 5], [op.P.token, 9]], 'Revoke, then CloseAccount');
  assert.deepEqual([c2ixs[2].accounts[0], c2ixs[2].accounts[1]], [wsol, user.address], 'the wrapped SOL back to the user as SOL');

  // 8. A trailing stop (exitRules.trail): 25% under the value now, following it up once two checks agree, never down.
  quoteNow = SOL; priceUsd = 0.15; // 1,000 coins = 1 SOL
  const near = (x, want) => assert.ok(Math.abs(Number(x) - want) < 1e-6, `${x} is about ${want}`);
  const ts = await orders.prepare(account, { kind: 'stop_loss', token: TOKEN, share_pct: 10, trail_pct: 25, floor_pct: 50 });
  assert.deepEqual([ts.order.trail_pct, ts.order.trigger_sol, ts.order.peak_sol, ts.order.floor_sol], [25, '0.075', '0.1', '0.0495']);
  assert.match(ts.notes[0], /^This stop trails: it starts at 0\.075 SOL/);
  put(ts.order.order_address, orderFromPlace(decodeTx(ts.solana.transaction).ixs.find(i => i.program === PROGRAM)), PROGRAM);
  assert.equal((await orders.confirm(account, ts.order.id)).state, 'open');
  const trailing = async usd => { priceUsd = usd; cache._memory.clear(); await db.query('DELETE FROM cache'); await orders.tick(); return (await db.query('SELECT * FROM solana_orders WHERE id = $1', [ts.order.id])).rows[0]; };
  let tr = await trailing(0.15);
  tr = await trailing(0.3); // its 100 coins worth 0.2 SOL, once
  near(Number(tr.trigger_out) / 1e9, 0.075);
  tr = await trailing(0.3); // twice: 25% under 0.2
  near(Number(tr.peak_out) / 1e9, 0.2); near(Number(tr.trigger_out) / 1e9, 0.15);
  quoteNow = 40n * SOL / 100n; // Jupiter would pay 0.04 SOL for them, under the 0.0495 floor: nothing is sent
  const sentNow = sent.length;
  tr = await trailing(0.2); // worth 0.133 SOL: under the stop at 0.15
  assert.equal(tr.state, 'triggered');
  near(Number(tr.trigger_reason.trigger_sol), 0.15);
  assert.match(tr.last_error, /below the floor/);
  assert.equal(sent.length, sentNow, 'never below the signed floor');

  // 9. Take-profits in steps: all of them placed in one transaction, with one approval for all.
  quoteNow = SOL; priceUsd = 0.15;
  const lad = await orders.prepare(account, { kind: 'take_profit', token: TOKEN, share_pct: 90, slippage_pct: 3, steps: [{ take_pct: 100, part_pct: 40 }, { take_pct: 200, part_pct: 30 }, { take_pct: 400, part_pct: 30 }] });
  assert.deepEqual(lad.orders.map(o => [o.amount_whole, o.step, o.steps, o.trigger_sol]), [[360, 1, 3, '0.72'], [270, 2, 3, '0.81'], [270, 3, 3, '1.35']]);
  assert.deepEqual(lad.steps.map(x => [x.step, x.take_pct, x.part_pct]), [[1, 100, 40], [2, 200, 30], [3, 400, 30]]);
  assert.equal(lad.costs.order_deposit_sol, '0.00655632', 'a deposit for each of the 3 order accounts');
  assert.ok(lad.solana.bytes <= otx.MAX_TX_BYTES);
  const ladTx = decodeTx(lad.solana.transaction);
  assert.deepEqual(Object.keys(ladTx.t.signatures), [user.address], 'one signature, the user\'s');
  const places = ladTx.ixs.filter(i => i.program === PROGRAM);
  assert.deepEqual(places.map(i => i.accounts[1]), lad.orders.map(o => o.order_address));
  const approvals = ladTx.ixs.filter(i => i.program === op.P.token && i.data[0] === 13);
  const { rows: [{ left: othersLeft }] } = await db.query(`SELECT COALESCE(sum(amount_in - filled_in), 0)::text AS left FROM solana_orders WHERE source = $1 AND state IN ('prepared', 'open', 'triggered') AND ladder IS DISTINCT FROM $2`, [source, lad.orders[0].ladder]);
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].data.readBigUInt64LE(1), 900_000_000n + BigInt(othersLeft), 'one approval: all three steps and what the other orders on the account have left');
  for (const [i, o] of lad.orders.entries()) {
    put(o.order_address, orderFromPlace(places[i]), PROGRAM);
    assert.equal((await orders.confirm(account, o.id)).state, 'open');
  }
  await assert.rejects(orders.prepare(account, { kind: 'take_profit', token: TOKEN, steps: [1, 2, 3, 4].map(i => ({ take_pct: i * 50, part_pct: 20 })) }), /2 or 3 steps/);
  await assert.rejects(orders.prepare(account, { kind: 'take_profit', token: TOKEN, steps: [{ take_pct: 100, part_pct: 60 }, { take_pct: 200, part_pct: 60 }] }), /add up to 120%/);
});
