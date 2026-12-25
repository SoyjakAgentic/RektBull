/**
 * Copy buys on DEX pools and launchpads (docs/SNIPER.md, "Copy buys on any venue"), end to end on the real database
 * with a stand-in chain and a real Raydium AMM v4 buy captured from mainnet: a copy budget placed naming the checks
 * service's key and a pool depth, with the worst case on DEX pools in its disclosure; the followed wallet's buy seen
 * with its own swap; the checks service refusing a least out too far under its own price (skipped, nothing sent);
 * then the copy bought with the wallet's swap and the budget's accounts, the checker's Ed25519 instruction right
 * before dex_buy, signed by the executor only; the wallet selling, and the copy sold through dex_sell with the swap
 * turned around and the checker's signature of that sale.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const k = require('@solana/kit');

const DB = process.env.TEST_DATABASE_URL;
Object.assign(process.env, { DATABASE_URL: DB || '', JWT_SECRET: 'test-secret' });
const env = require('../src/config/env');
const op = require('../src/trade/solanaOrderProgram');
const ex = require('../src/trade/solanaExecutor');
const dex = require('../src/trade/solanaDex');
const keys = require('../src/checks/keys');
const { encode: b58 } = require('../src/lib/base58');

const PROGRAM = 'CYiK4necGUc4CZZmGM9CALRAurATaE1qR3dc6UJoUAsZ';
const FEE_WALLET = 'FeeWa11et1111111111111111111111111111111111';
const ALT = 'AddressLookupTab1e1111111111111111111111111';
const SOL = 1_000_000_000n;
const SUPPLY = 1_000_000_000_000_000n;
const fx = require('./fixtures/solanaDexSwaps.json').raydium_amm;
const poolFx = require('../solana/programs/rektbull-orders/tests/dex_pools.json').raydium_amm;
const key = a => Buffer.from(k.getAddressEncoder().encode(k.address(a)));
const u64 = n => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const i64 = n => { const b = Buffer.alloc(8); b.writeBigInt64LE(BigInt(n)); return b; };
const addr = () => b58(crypto.randomBytes(32));

function tokenAccountData({ mint, owner, amount, delegate = null, delegated = 0n }) {
  const b = Buffer.alloc(165);
  b.set(key(mint), 0); b.set(key(owner), 32); b.writeBigUInt64LE(BigInt(amount), 64);
  if (delegate) { b.writeUInt32LE(1, 72); b.set(key(delegate), 76); }
  b[108] = 1; b.writeBigUInt64LE(BigInt(delegated), 121);
  return b;
}
function budgetFromPlace(ix) {
  const d = ix.data;
  return Buffer.concat([op.DISC.budget, key(ix.accounts[0]), d.subarray(16, 48), d.subarray(48, 72), d.subarray(72, 73), d.subarray(73, 81), u64(0), d.subarray(81, 97), d.subarray(97, 99), Buffer.alloc(512), d.subarray(8, 16), Buffer.from([255]), d.subarray(99, 131), d.subarray(131, 139)]);
}
function positionData({ owner, budget, executor, mint, checker, cost, amount }) {
  return Buffer.concat([op.DISC.position, key(owner), key(budget), key(executor), key(executor), key(mint), Buffer.from([0x88, 0x13]), u64(cost), u64(amount), i64(1), Buffer.from([254]), key(checker)]);
}
function mintData(supply) { const m = Buffer.alloc(82); m.writeBigUInt64LE(BigInt(supply), 36); m[44] = 6; m[45] = 1; return m; }
function altData(addresses) { return Buffer.concat([Buffer.alloc(56), ...addresses.map(key)]); }
/** A sent transaction's instructions, its lookup tables resolved from the stand-in chain. */
function decode(base64, tables) {
  const t = k.getTransactionDecoder().decode(Buffer.from(base64, 'base64'));
  const m = k.getCompiledTransactionMessageDecoder().decode(t.messageBytes);
  const msg = k.decompileTransactionMessage(m, { addressesByLookupTableAddress: tables });
  return { t, ixs: msg.instructions.map(i => ({ program: i.programAddress, accounts: (i.accounts || []).map(a => a.address), data: Buffer.from(i.data || []) })) };
}

test('copy buys on a DEX pool: the wallet\'s own swap with the budget\'s accounts, the checks service\'s signature, a sale through the same pool', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  const user = ex.fromSeed(Buffer.alloc(32, 7));
  const exec = ex.fromSeed(Buffer.alloc(32, 9));
  const checker = ex.fromSeed(Buffer.alloc(32, 11));
  const ownTable = addr();
  const saved = { ...env };
  Object.assign(env, {
    sniperEnabled: true, solanaOrdersEnabled: true, solanaOrdersProgramId: PROGRAM, solanaOrdersExecutor: exec.address, solanaOrdersFeeWallet: FEE_WALLET,
    devSolanaExecutorKey: Buffer.alloc(32, 9).toString('hex'), kmsSolanaExecutorKeyVersion: '', nodeEnv: 'test', solanaJitoUrl: '', sniperSlippageBps: 1500,
    devSolanaCheckerKey: Buffer.alloc(32, 11).toString('hex'), kmsSolanaCheckerKeyVersion: '', solanaBudgetsChecker: checker.address,
    serviceRole: 'all', checksServiceUrl: '', checksMaxPriceGapBps: 2000, checksTtlSeconds: 120, solanaOrdersLookupTable: ownTable,
  });
  ex._reset(); keys._reset();
  const sniper = require('../src/trade/sniper');
  const rpc = require('../src/providers/rpc');
  const jupiter = require('../src/providers/jupiter');
  const stubs = {
    dd: require('../src/services/dueDiligence'), launches: require('../src/services/launches'), sl: require('../src/services/solanaLaunches'),
    dexs: require('../src/providers/dexscreener'), prices: require('../src/providers/prices'),
  };
  const orig = { rpc: rpc.solanaRpc, qc: stubs.dd.quickCheck, ft: stubs.launches.forTrade, mf: stubs.sl.mintFlags, pairs: stubs.dexs.pairs, usd: stubs.prices.usdPrice };
  t.after(async () => {
    rpc.solanaRpc = orig.rpc; stubs.dd.quickCheck = orig.qc; stubs.launches.forTrade = orig.ft; stubs.sl.mintFlags = orig.mf; stubs.dexs.pairs = orig.pairs; stubs.prices.usdPrice = orig.usd;
    jupiter.setTransport(null);
    Object.assign(env, saved); ex._reset(); keys._reset();
    await db.getPool().end();
  });

  const { rows: [{ id: acct }] } = await db.query(`INSERT INTO accounts (wallet, solana_wallet) VALUES ('0x${'ab'.repeat(20)}', $1) RETURNING id`, [user.address]);
  const account = { id: acct, wallet: `0x${'ab'.repeat(20)}`, solana_wallet: user.address };
  const delegate = await op.delegateOf(PROGRAM);
  const transit = await op.transitOf(PROGRAM, user.address);
  const wsol = await op.ataOf(user.address, op.P.token, op.WSOL);
  const coin = fx.coin;
  const leaderTx = dex.fromRpc(fx.tx);
  const leaderSwap = dex.swapsIn(leaderTx, coin).find(s => s.pool === fx.pool);
  const leader = leaderTx.tokenAccounts.get(leaderSwap.template.accounts[leaderSwap.template.coinAt].address).owner;

  // The stand-in chain: the real pool, its wrapped-SOL vault, the coin's mint, and lookup tables (RektBull's own, and the
  // wallet's, holding its swap's accounts).
  const chain = new Map();
  const put = (address, data, owner = op.P.token, lamports = 2_039_280) => chain.set(address, { data: [Buffer.from(data).toString('base64'), 'base64'], owner, lamports, executable: false });
  chain.set(user.address, { data: ['', 'base64'], owner: op.P.system, lamports: Number(5n * SOL), executable: false });
  put(fx.pool, Buffer.from(poolFx.data, 'base64'), poolFx.owner);
  put(poolFx.wsol_vault, tokenAccountData({ mint: op.WSOL, owner: addr(), amount: 100n * SOL }));
  put(coin, mintData(SUPPLY));
  const tables = {};
  const table = (address, list) => { put(address, altData(list), ALT); tables[address] = list.map(a => k.address(a)); };
  table(ownTable, [op.P.system, op.P.token, op.P.ata, op.WSOL, FEE_WALLET, op.P.instructions, delegate, PROGRAM, op.P.token2022]);
  for (const tb of leaderSwap.template.tables) table(tb, [...new Set(leaderTx.keys.filter(a => a !== leaderTx.keys[0]))].slice(0, 200));
  const sent = [];
  rpc.solanaRpc = async (method, params) => {
    switch (method) {
      case 'getAccountInfo': return { value: params[0] === PROGRAM ? { executable: true, data: { parsed: { info: { programData: 'PD' } } } } : { data: { parsed: { info: { authority: null } } } } };
      case 'getGenesisHash': return 'devnet-genesis';
      case 'getMultipleAccounts': return { value: params[0].map(a => chain.get(a) || null) };
      case 'getLatestBlockhash': return { value: { blockhash: 'GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi', lastValidBlockHeight: 500 } };
      case 'getRecentPrioritizationFees': return [{ prioritizationFee: 1000 }];
      case 'simulateTransaction': {
        const { ixs } = decode(params[0], tables);
        const place = ixs.find(i => i.program === PROGRAM && i.data.subarray(0, 8).equals(op.DISC.placeBudget));
        return { value: { err: null, unitsConsumed: 50_000, logs: [], accounts: place ? [{ data: [budgetFromPlace(place).toString('base64'), 'base64'] }] : [] } };
      }
      case 'sendTransaction': sent.push(params[0]); return 'ok';
      default: throw new Error(`unexpected RPC ${method}`);
    }
  };
  stubs.prices.usdPrice = async () => 150;
  stubs.dexs.pairs = async (_c, mints) => Object.fromEntries(mints.map(m => [m, { symbol: 'DEXC' }]));
  stubs.sl.mintFlags = async mints => Object.fromEntries(mints.map(m => [m, { flags: [{ level: 'ok', text: 'No mint or freeze authority left', source: 'Solana RPC (the mint)' }] }]));
  stubs.dd.quickCheck = async () => ({ verdict: 'low', flags: [] });
  stubs.launches.forTrade = async () => ({ young: false, risk: 'ok', detail: 'its first pool opened 40 days ago (DexScreener)' });
  // Jupiter's prices: 1,000,000 coins (6 decimals) for the buy; 0.2 SOL for the sale. `checksPrice` is what the checks
  // service is told, the second ask of each pair.
  let asks = 0; let checksBuyOut = null;
  jupiter.setTransport(async (_path, params) => {
    asks++;
    if (params.inputMint === op.WSOL) return { outAmount: String(checksBuyOut !== null && asks % 2 === 0 ? checksBuyOut : 1_000_000_000_000n) };
    return { outAmount: String(SOL / 5n) };
  });

  // 1. The copy budget: it names the checks service's key and a pool depth; its disclosure says what that means.
  const p = await sniper.prepare(account, { kind: 'copy', ceiling_sol: 100_000 });
  assert.equal(p.budget.dex, true);
  assert.equal(p.budget.min_pool_sol, 20, 'the default depth of a DEX pool');
  assert.match(p.disclosure.dex, /someone with both of RektBull's keys could spend your budget, within its limits, in pools they set up\. The most you can lose is still your budget\./);
  assert.match(p.disclosure.contract, /Raydium, Orca, Meteora.*at least 20 SOL deep/);
  const place = decode(p.solana.transaction, tables).ixs.find(i => i.program === PROGRAM);
  const placed = op.decodeBudget(budgetFromPlace(place));
  assert.equal(placed.checker, checker.address, 'the budget names the checks service\'s key');
  assert.equal(placed.minLiquidity, 20n * SOL);
  put(p.budget.address, budgetFromPlace(place), PROGRAM);
  assert.equal((await sniper.confirm(account, p.budget.id)).state, 'open');
  put(wsol, tokenAccountData({ mint: op.WSOL, owner: user.address, amount: SOL, delegate, delegated: SOL }));

  // 2. The followed wallet buys on Raydium AMM v4: the signal keeps its swap.
  const { rows: [fw] } = await db.query(`INSERT INTO followed_wallets (account_id, address, family, auto_copy) VALUES ($1, $2, 'solana', true) RETURNING id`, [acct, leader]);
  assert.ok(fw.id);
  const s1 = await sniper.onFollowedBuy(leader, coin, 'sig-dex-1', leaderTx);
  const { rows: [sg] } = await db.query('SELECT * FROM copy_signals WHERE id = $1', [s1]);
  assert.deepEqual([sg.venue, sg.pool, sg.template.side], ['raydium_amm', fx.pool, 'buy']);

  // 3. The checks service's own price is far better than the trade service's: the least out is too low, so it refuses.
  checksBuyOut = 2_000_000_000_000n; asks = 0;
  const r1 = await sniper.fireCopy(s1);
  assert.equal(r1.sent, 0);
  assert.match(r1.results[0].skipped, /checks service refused it: Its least out is more than 3% under Jupiter's price/);
  assert.equal(sent.length, 0, 'nothing sent');
  const { rows: [refused] } = await db.query(`SELECT * FROM check_decisions WHERE verdict = 'refused'`);
  assert.deepEqual([refused.side, refused.target, refused.coin], ['buy', p.budget.address, coin]);

  // 4. Again, with prices that agree: bought with the wallet's swap and the budget's accounts, the checker's signature
  //    just before.
  checksBuyOut = null;
  const s2 = await sniper.onFollowedBuy(leader, coin, 'sig-dex-2', leaderTx);
  const r2 = await sniper.fireCopy(s2);
  assert.equal(r2.sent, 1, JSON.stringify(r2));
  const buy = decode(sent.at(-1), tables);
  assert.deepEqual(Object.keys(buy.t.signatures), [exec.address], 'only RektBull\'s executor signs it');
  const at = buy.ixs.findIndex(i => i.program === PROGRAM);
  const db0 = buy.ixs[at];
  assert.ok(db0.data.subarray(0, 8).equals(op.DISC.dexBuy), 'dex_buy');
  assert.equal(db0.data.readBigUInt64LE(8), SOL / 10n, 'the budget\'s per-buy amount');
  assert.equal(db0.data.readBigUInt64LE(16), 985_000_000_000n, 'its least out: Jupiter\'s price less half the checks service\'s 3% gap (CK2-1)');
  const ed = buy.ixs[at - 1];
  assert.equal(ed.program, op.P.ed25519, 'the checker\'s instruction is right before it');
  const msg = ed.data.subarray(112);
  const deadline = Number(msg.readBigInt64LE(msg.length - 8));
  assert.deepEqual(msg, op.checkMessage({ program: PROGRAM, target: p.budget.address, coin, venue: op.P.raydiumAmm, pool: fx.pool, sell: false, amount: SOL / 10n, minOut: 985_000_000_000n, seq: 0n, deadline }));
  const pub = crypto.createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), key(checker.address)]), format: 'der', type: 'spki' });
  assert.ok(crypto.verify(null, msg, pub, ed.data.subarray(48, 112)), 'signed by the checks service\'s key');
  assert.deepEqual(ed.data.subarray(16, 48), key(checker.address));
  // The signature's once-only record (Opus 5.5 audit, OS-2 and OS-3): dex_buy takes the message's SHA-256 last and
  // makes the record at it (after the instructions sysvar), so the same signature can't buy twice.
  const rec = await op.checkRecordOf(PROGRAM, msg);
  assert.deepEqual(db0.data.subarray(-32), crypto.createHash('sha256').update(msg).digest(), 'the signed message\'s hash, last');
  const sysvarAt = db0.accounts.indexOf(op.P.instructions);
  assert.deepEqual(db0.accounts.slice(sysvarAt, sysvarAt + 3), [op.P.instructions, rec.used, op.P.system], 'the sysvar, the record, the system program');
  const { rows: [bt] } = await db.query(`SELECT check_record, extract(epoch FROM check_deadline)::bigint AS deadline FROM sol_budget_trades WHERE side = 'buy'`);
  assert.deepEqual([bt.check_record, Number(bt.deadline)], [rec.used, deadline], 'kept, to close after its deadline');
  // The venue's accounts: the wallet's swap, with transit and its accounts in place of the wallet's.
  const venueAccounts = db0.accounts.slice(-leaderSwap.template.accounts.length);
  assert.equal(venueAccounts.at(-1), transit, 'transit trades');
  assert.equal(venueAccounts[1], fx.pool);
  assert.ok(!venueAccounts.includes(leader), 'nothing of the copied wallet\'s');
  assert.ok(!venueAccounts.includes(leaderSwap.template.accounts[leaderSwap.template.coinAt].address));
  const { rows: [pos] } = await db.query('SELECT * FROM sol_budget_positions WHERE mint = $1', [coin]);
  assert.deepEqual([pos.venue, pos.dex_venue, pos.pool, pos.copy_wallet], ['dex', 'raydium_amm', fx.pool, leader]);
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM check_decisions WHERE verdict = 'signed'`)).rows[0].n, 1);
  // Another copy signal for the same coin while that buy is in flight (#206 review): its position isn't replaced, so a
  // sale decided for it still matches it. Just opened; then its buy sent and not read back; then landed meanwhile.
  const lifetime = async () => (await db.query('SELECT opened_at FROM sol_budget_positions WHERE id = $1', [pos.id])).rows[0].opened_at.toISOString();
  const first = await lifetime();
  // Read back before its buy is recorded (the program has no account for it yet): never deleted as never bought, so
  // the buy that lands has its row (#206 review). Nor once recorded, while it's sent.
  await db.query(`CREATE TABLE first_buys AS SELECT * FROM sol_budget_trades WHERE side = 'buy'`);
  await db.query(`DELETE FROM sol_budget_trades WHERE side = 'buy'`);
  await sniper.reconcile();
  assert.equal(await lifetime(), first, 'kept: just opened');
  await db.query(`INSERT INTO sol_budget_trades SELECT * FROM first_buys`);
  await db.query(`DROP TABLE first_buys`);
  await db.query(`UPDATE sol_budget_positions SET opened_at = now() - interval '1 hour' WHERE id = $1`, [pos.id]);
  const { rows: [{ k: sentLifetime }] } = await db.query('SELECT opened_at::text AS k FROM sol_budget_positions WHERE id = $1', [pos.id]);
  await sniper.reconcile();
  assert.equal((await db.query('SELECT opened_at::text AS k FROM sol_budget_positions WHERE id = $1', [pos.id])).rows[0]?.k, sentLifetime, 'kept: its buy sent');
  await db.query(`UPDATE sol_budget_positions SET opened_at = $2::timestamptz WHERE id = $1`, [pos.id, first]);
  const r2a = await sniper.fireCopy(await sniper.onFollowedBuy(leader, coin, 'sig-dex-2a', leaderTx));
  assert.equal(r2a.sent, 0, JSON.stringify(r2a));
  assert.match(JSON.stringify(r2a), /still in flight/);
  await db.query(`UPDATE sol_budget_positions SET opened_at = now() - interval '1 hour' WHERE id = $1`, [pos.id]);
  const backdated = await lifetime();
  const r2b = await sniper.fireCopy(await sniper.onFollowedBuy(leader, coin, 'sig-dex-2b', leaderTx));
  assert.equal(r2b.sent, 0, JSON.stringify(r2b));
  assert.match(JSON.stringify(r2b), /still in flight/);
  assert.equal(await lifetime(), backdated, 'the same lifetime');
  assert.notEqual(backdated, first);
  const realAccounts = require('../src/trade/solanaOrders').chain.accounts;
  let reads = 0;
  require('../src/trade/solanaOrders').chain.accounts = async addrs => { const got = await realAccounts(addrs); if (addrs.includes(pos.address)) reads++; if (addrs.length === 1 && addrs[0] === pos.address) return [{ landed: true }]; return got; };
  await db.query(`CREATE TABLE first_buys AS SELECT * FROM sol_budget_trades WHERE side = 'buy'`);
  await db.query(`DELETE FROM sol_budget_trades WHERE side = 'buy'`);
  let r2c;
  try { r2c = await sniper.fireCopy(await sniper.onFollowedBuy(leader, coin, 'sig-dex-2c', leaderTx)); } finally { require('../src/trade/solanaOrders').chain.accounts = realAccounts; }
  await db.query(`INSERT INTO sol_budget_trades SELECT * FROM first_buys`);
  await db.query(`DROP TABLE first_buys`);
  assert.equal(r2c.sent, 0, JSON.stringify(r2c));
  assert.match(JSON.stringify(r2c), /already holds this coin/, 'landed while it was checked: read again before replacing');
  assert.equal(reads, 2, 'read with the budget, then again just before its row');
  assert.equal(await lifetime(), backdated, 'the same lifetime');
  // Bought again while the program has no account for it, though the row is still open (a withdrawal not read back
  // yet): a fresh position, so a sale decided for the old one never matches it (#206 review).
  // The first buy set aside meanwhile (this test's chain may sign the same transaction again, in the same second), and
  // put back after: the rest of the test follows it, not this one.
  await db.query(`CREATE TABLE first_buys AS SELECT * FROM sol_budget_trades WHERE side = 'buy'`);
  await db.query(`DELETE FROM sol_budget_trades WHERE side = 'buy'`);
  const s3 = await sniper.onFollowedBuy(leader, coin, 'sig-dex-3', leaderTx);
  const r3 = await sniper.fireCopy(s3);
  assert.equal(r3.sent, 1, JSON.stringify(r3));
  const { rows: [again] } = await db.query(`SELECT id, state, extract(epoch FROM now() - opened_at) AS age FROM sol_budget_positions WHERE id = $1`, [pos.id]);
  assert.deepEqual([again.state, Number(again.age) < 60], ['open', true], 'a new opened_at: a new lifetime');
  await db.query(`DELETE FROM sol_budget_trades WHERE side = 'buy'`);
  await db.query(`INSERT INTO sol_budget_trades SELECT * FROM first_buys`);
  await db.query(`DROP TABLE first_buys`);

  // 5. It lands; then the wallet sells: the copy sells through the same pool, its swap turned around, with the checker's
  //    signature of that sale.
  put(pos.address, positionData({ owner: user.address, budget: p.budget.address, executor: exec.address, mint: coin, checker: checker.address, cost: SOL / 10n, amount: 900_000_000_000n }), PROGRAM);
  await db.query(`UPDATE sol_budget_positions SET amount = 900000000000, cost = $2 WHERE id = $1`, [pos.id, String(SOL / 10n)]);
  await db.query(`UPDATE sol_budget_trades SET state = 'landed'`);
  // A sale that waited for its confirmation sells only the positions open when it was seen (#203 review).
  assert.equal(await sniper.copySellSignal(leader, coin, []), 0, 'none was open then: nothing');
  // Bound as solanaTracker keeps it: each position with its opened_at then (#206 review).
  const { rows: [{ b }] } = await db.query(`SELECT jsonb_build_object('id', id, 'opened_at', opened_at) AS b FROM sol_budget_positions WHERE id = $1`, [pos.id]);
  assert.equal(await sniper.copySellSignal(leader, coin, [{ ...b, id: Number(pos.id) + 1 }]), 0, 'opened since: not sold');
  assert.equal(await sniper.copySellSignal(leader, coin, [{ ...b, opened_at: '2020-01-01T00:00:00+00:00' }]), 0, 'closed and reopened under the same row since: not sold');
  assert.equal(await sniper.copySellSignal(leader, coin, [b]), 1);
  const before = sent.length;
  await sniper.exits(sniper.config(), () => ex.executor());
  assert.equal(sent.length, before + 1, JSON.stringify((await db.query('SELECT last_error FROM sol_budget_positions')).rows));
  const sale = decode(sent.at(-1), tables);
  const sat = sale.ixs.findIndex(i => i.program === PROGRAM);
  assert.ok(sale.ixs[sat].data.subarray(0, 8).equals(op.DISC.dexSell), 'dex_sell');
  assert.equal(sale.ixs[sat].data.readBigUInt64LE(8), 900_000_000_000n, 'all of it');
  assert.equal(sale.ixs[sat - 1].program, op.P.ed25519);
  const smsg = sale.ixs[sat - 1].data.subarray(112);
  assert.equal(smsg[16 + 32 * 5], 1, 'a sale');
  assert.equal(smsg.readBigUInt64LE(16 + 32 * 5 + 1 + 16), 900_000_000_000n, 'its sequence: the position\'s coins');
  assert.deepEqual(smsg.subarray(16 + 32, 16 + 64), key(pos.address), 'for the position');
  const sv = sale.ixs[sat].accounts.slice(-leaderSwap.template.accounts.length);
  const [transitCoin, transitWsol] = await Promise.all([op.ataOf(transit, op.P.token, coin), op.ataOf(transit, op.P.token, op.WSOL)]);
  assert.deepEqual([sv.at(-3), sv.at(-2), sv.at(-1)], [transitCoin, transitWsol, transit], 'the coin in, the wrapped SOL out, transit trading');
  assert.equal((await db.query('SELECT exit_reason FROM sol_budget_positions WHERE id = $1', [pos.id])).rows[0].exit_reason, 'copy_sell');
  const srec = await op.checkRecordOf(PROGRAM, smsg);
  assert.deepEqual(sale.ixs[sat].data.subarray(-32), srec.check, 'the sale\'s own once-only record');
  assert.ok(sale.ixs[sat].accounts.includes(srec.used));

  // 6. After their deadlines, the trade service closes the records, the rent back to the executor. The buy's landed
  //    (its record is there, the executor's); the sale failed (no record): only marked done.
  const checkUsed = (payer, dl) => Buffer.concat([op.DISC.checkUsed, key(payer), i64(dl)]);
  put(rec.used, checkUsed(exec.address, deadline), PROGRAM);
  await db.query(`UPDATE sol_budget_trades SET state = CASE WHEN side = 'buy' THEN 'landed' ELSE 'failed' END, check_deadline = now() - interval '1 minute'`);
  const n0 = sent.length;
  const execOf = async () => exec;
  assert.equal(await sniper.closeChecks(sniper.config(), execOf), 1);
  assert.equal(sent.length, n0 + 1, 'one transaction');
  const closing = decode(sent.at(-1), {});
  assert.deepEqual(Object.keys(closing.t.signatures), [exec.address]);
  const cc = closing.ixs.filter(i => i.program === PROGRAM);
  assert.equal(cc.length, 1);
  assert.ok(cc[0].data.equals(op.DISC.closeCheck), 'close_check');
  assert.deepEqual(cc[0].accounts, [rec.used, exec.address], 'the record, its rent to the executor that paid it');
  const marks = (await db.query('SELECT side, check_closed_at IS NOT NULL AS done FROM sol_budget_trades ORDER BY id')).rows.map(r => `${r.side}:${r.done}`);
  assert.deepEqual(marks, ['buy:false', 'sell:true'], 'the sale\'s record never existed; the buy\'s waits until it\'s read back gone');
  chain.delete(rec.used);
  assert.equal(await sniper.closeChecks(sniper.config(), execOf), 0);
  assert.equal(sent.length, n0 + 1, 'nothing more to send');
  assert.equal((await db.query('SELECT count(*)::int AS n FROM sol_budget_trades WHERE check_closed_at IS NULL')).rows[0].n, 0, 'all done');
});
