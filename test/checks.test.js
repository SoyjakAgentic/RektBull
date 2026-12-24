/**
 * The checks service (src/checks/, docs/BUDGET_ORDERS.md): the second key on DEX budget trades. On a stand-in chain
 * with a real Raydium CPMM pool account from mainnet: it signs the program's exact check message for a trade that
 * passes, with its own key (never the executor's); it refuses a budget or position that doesn't name it, a pool of
 * another coin, a vault that isn't the pool's or isn't in the swap, a thin pool, a coin that fails its checks, a least
 * out too far under Jupiter's price, a trade Jupiter has no price for, a sale of more than the position holds. On EVM
 * it signs the contract's EIP-712 check for the pool the contract finds, and a sale after its budget is gone. Its
 * route answers only the trade service, and the trade service reaches it in-process only when one process runs all.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const k = require('@solana/kit');
const { ethers } = require('ethers');

const env = require('../src/config/env');
const op = require('../src/trade/solanaOrderProgram');
const ex = require('../src/trade/solanaExecutor');
const keys = require('../src/checks/keys');
const service = require('../src/checks/service');
const solanaOrders = require('../src/trade/solanaOrders');
const { encode: b58 } = require('../src/lib/base58');

const PROGRAM = 'CYiK4necGUc4CZZmGM9CALRAurATaE1qR3dc6UJoUAsZ';
const SOL = 1_000_000_000n;
const pools = require('../solana/programs/rektbull-orders/tests/dex_pools.json');
const key = a => Buffer.from(k.getAddressEncoder().encode(k.address(a)));
const u64 = n => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const i64 = n => { const b = Buffer.alloc(8); b.writeBigInt64LE(BigInt(n)); return b; };
const addr = () => b58(crypto.randomBytes(32));
const acct = (owner, data) => ({ owner, data: [Buffer.from(data).toString('base64'), 'base64'] });

function budgetData({ owner, executor, checker, totalUsed = 0n, minLiquidity = 0n }) {
  return Buffer.concat([op.DISC.budget, key(owner), key(executor), u64(SOL), u64(SOL), i64(86400), Buffer.from([5]), u64(10n * SOL), u64(totalUsed), u64(1000n * SOL),
    i64(2_000_000_000), Buffer.from([0x88, 0x13]), Buffer.alloc(512), u64(1), Buffer.from([255]), key(checker), u64(minLiquidity)]);
}
function positionData({ owner, budget, executor, mint, checker, amount }) {
  return Buffer.concat([op.DISC.position, key(owner), key(budget), key(executor), key(executor), key(mint), Buffer.from([0x88, 0x13]), u64(SOL / 10n), u64(amount), i64(1), Buffer.from([254]), key(checker)]);
}
function tokenAccountData(mint, owner, amount) {
  const b = Buffer.alloc(165); key(mint).copy(b, 0); key(owner).copy(b, 32); b.writeBigUInt64LE(BigInt(amount), 64); b[108] = 1; return b;
}

function world() {
  const p = pools.raydium_cpmm;
  const user = addr(); const exec = ex.fromSeed(Buffer.alloc(32, 9)); const budget = addr(); const position = addr();
  const checker = ex.fromSeed(Buffer.alloc(32, 11));
  const store = new Map();
  store.set(p.pool, acct(p.owner, Buffer.from(p.data, 'base64')));
  store.set(p.wsol_vault, acct(op.P.token, tokenAccountData(op.WSOL, addr(), 50n * SOL)));
  store.set(budget, acct(PROGRAM, budgetData({ owner: user, executor: exec.address, checker: checker.address, totalUsed: 3n * SOL, minLiquidity: 20n * SOL })));
  store.set(position, acct(PROGRAM, positionData({ owner: user, budget, executor: exec.address, mint: p.coin, checker: checker.address, amount: 1_000_000n })));
  const orders = { chain: { accounts: async list => list.map(a => store.get(a) || null), dataOf: solanaOrders.chain.dataOf }, tokenAccount: solanaOrders.tokenAccount };
  // The swap's accounts: CPMM's, with the pool fourth and both vaults in it.
  const data = Buffer.from(p.data, 'base64');
  const vaultA = b58(data.subarray(72, 104)); const vaultB = b58(data.subarray(104, 136));
  const swap = { programId: p.venue, data: Buffer.concat([Buffer.from(crypto.createHash('sha256').update('global:swap_base_input').digest().subarray(0, 8)), u64(SOL), u64(1)]).toString('base64'),
    accounts: [addr(), addr(), addr(), p.pool, addr(), addr(), vaultA, vaultB].map(pubkey => ({ pubkey })) };
  const quotes = { buy: 1_000_000n, sell: SOL / 5n };
  const jupiter = { quote: async ({ inputMint }) => (inputMint === op.WSOL ? quotes.buy : quotes.sell) };
  const passed = { n: 0, result: { passed: true, checks: [{ check: 'token_risk', ok: true, detail: 'fine', source: 'stand-in' }] } };
  const coinCheck = async () => { passed.n++; return passed.result; };
  return { p, user, exec, budget, position, checker, store, orders, swap, quotes, jupiter, passed, coinCheck };
}

test('the checks service signs a Solana trade that passes, with its own key, the program\'s exact message, once', async t => {
  const saved = { ...env };
  t.after(() => { Object.assign(env, saved); keys._reset(); });
  const w = world();
  Object.assign(env, { solanaOrdersProgramId: PROGRAM, solanaOrdersExecutor: w.exec.address, devSolanaCheckerKey: Buffer.alloc(32, 11).toString('hex'), kmsSolanaCheckerKeyVersion: '',
    solanaBudgetsChecker: w.checker.address, nodeEnv: 'test', databaseUrl: '', checksMaxPriceGapBps: 2000, checksTtlSeconds: 120 });
  keys._reset();
  const rpc = require('../src/providers/rpc');
  const orig = rpc.solanaRpc;
  rpc.solanaRpc = async m => (m === 'getGenesisHash' ? 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG' : null); // devnet's
  t.after(() => { rpc.solanaRpc = orig; });
  const deps = { orders: w.orders, jupiter: w.jupiter, coinCheck: w.coinCheck, now: () => 1_800_000_000 };

  const buy = { side: 'buy', target: w.budget, coin: w.p.coin, pool: w.p.pool, amount: String(SOL / 10n), minOut: '985000', swap: w.swap }; // 1.5% under Jupiter's 1,000,000: what the trade service asks
  const r = await service.checkSolana(buy, deps);
  assert.equal(r.checker, w.checker.address);
  assert.equal(r.deadline, 1_800_000_120);
  assert.equal(r.seq, String(3n * SOL), 'a buy\'s sequence is the budget\'s spend so far, read from the chain');
  const expected = op.checkMessage({ program: PROGRAM, target: w.budget, coin: w.p.coin, venue: w.p.venue, pool: w.p.pool, sell: false, amount: SOL / 10n, minOut: 985_000n, seq: 3n * SOL, deadline: 1_800_000_120 });
  assert.deepEqual(Buffer.from(r.message, 'base64'), expected);
  const pub = crypto.createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), key(w.checker.address)]), format: 'der', type: 'spki' });
  assert.ok(crypto.verify(null, expected, pub, Buffer.from(r.signature, 'base64')), 'the signature is the checker\'s, of exactly that message');
  assert.equal(w.passed.n, 1, 'a buy runs the coin\'s checks here');
  assert.ok(r.checks.some(c => c.check === 'price' && c.source === 'Jupiter (quote)'));
  // The instruction the trade service puts just before dex_buy.
  const ix = op.checkInstruction({ checker: r.checker, signature: Buffer.from(r.signature, 'base64'), message: expected });
  assert.equal(ix.programAddress, op.P.ed25519);

  // A sale: the position's coins are its sequence; no coin checks.
  const sale = { side: 'sell', target: w.position, coin: w.p.coin, pool: w.p.pool, amount: '1000000', minOut: String(SOL / 5n * 99n / 100n * 985n / 1000n), swap: w.swap };
  const s = await service.checkSolana(sale, deps);
  assert.equal(s.seq, '1000000');
  assert.equal(w.passed.n, 1, 'a sale doesn\'t run the coin\'s checks');

  const refused = async (req, re, d = deps) => assert.rejects(service.checkSolana(req, d), err => err instanceof service.CheckRefused && re.test(err.message));
  // A budget that doesn't name it.
  w.store.set(w.budget, acct(PROGRAM, budgetData({ owner: w.user, executor: w.exec.address, checker: addr() })));
  await refused(buy, /doesn't name this service as its checker/);
  w.store.set(w.budget, acct(PROGRAM, budgetData({ owner: w.user, executor: w.exec.address, checker: w.checker.address, minLiquidity: 20n * SOL })));
  // Another program's account as the budget.
  w.store.set(w.budget, { ...w.store.get(w.budget), owner: addr() });
  await refused(buy, /budget couldn't be read/);
  w.store.set(w.budget, acct(PROGRAM, budgetData({ owner: w.user, executor: w.exec.address, checker: w.checker.address, minLiquidity: 20n * SOL })));
  // A pool of another coin.
  await refused({ ...buy, coin: addr() }, /isn't a pool of this coin and wrapped SOL/);
  // Its own copy of a CPMM pool, owned by someone else's program.
  const real = w.store.get(w.p.pool);
  w.store.set(w.p.pool, { ...real, owner: addr() });
  await refused(buy, /isn't Raydium CPMM's/);
  w.store.set(w.p.pool, real);
  // The swap names another pool, or leaves out the wrapped-SOL vault.
  await refused({ ...buy, pool: addr() }, /isn't in the pool it names/);
  await refused({ ...buy, swap: { ...w.swap, accounts: w.swap.accounts.filter(a => a.pubkey !== w.p.wsol_vault) } }, /wrapped-SOL vault isn't in the swap/);
  // Not one of the venue's single-pool swaps.
  await refused({ ...buy, swap: { ...w.swap, data: Buffer.alloc(24).toString('base64') } }, /single-pool swaps/);
  // A thin pool.
  w.store.set(w.p.wsol_vault, acct(op.P.token, tokenAccountData(op.WSOL, addr(), 5n * SOL)));
  await refused(buy, /holds 5 SOL, under the budget's depth of 20 SOL/);
  w.store.set(w.p.wsol_vault, acct(op.P.token, tokenAccountData(op.WSOL, addr(), 50n * SOL)));
  // A coin that fails its checks.
  w.passed.result = { passed: false, checks: [{ check: 'token_risk', ok: false, detail: 'honeypot', source: 'stand-in' }], reason: 'The token check found a critical risk: honeypot.' };
  await refused(buy, /critical risk: honeypot/);
  w.passed.result = { passed: true, checks: [] };
  // A least out too far under Jupiter's price (more than CHECKS_POOL_PRICE_GAP_BPS, 3%: the checks audit, CK2-1; it was
  // 20%), and no price at all.
  await refused({ ...buy, minOut: '969999' }, /more than 3% under Jupiter's price/);
  await refused({ ...buy, minOut: '800000' }, /more than 3% under Jupiter's price/);
  await refused(buy, /no price/, { ...deps, jupiter: { quote: async () => null } });
  await refused({ ...sale, minOut: String(SOL / 6n) }, /more than 3% under Jupiter's price/);
  // A sale of more than the position holds, or of another coin.
  await refused({ ...sale, amount: '1000001' }, /more than the position holds/);
  await refused({ ...sale, coin: addr() }, /another coin/);
  // Never the executor's key.
  Object.assign(env, { solanaOrdersExecutor: w.checker.address }); keys._reset();
  await assert.rejects(service.checkSolana(buy, deps), /checker key is the executor's/);
  Object.assign(env, { solanaOrdersExecutor: w.exec.address, solanaBudgetsChecker: addr() }); keys._reset();
  await assert.rejects(service.checkSolana(buy, deps), /SOLANA_BUDGETS_CHECKER says/);
  // A dev key never on mainnet, or in production.
  Object.assign(env, { solanaBudgetsChecker: '' }); keys._reset();
  rpc.solanaRpc = async () => ex.MAINNET_GENESIS;
  await assert.rejects(service.checkSolana(buy, deps), /may only sign off mainnet/);
  Object.assign(env, { nodeEnv: 'production' }); keys._reset();
  await assert.rejects(service.checkSolana(buy, deps), /refused in production/);
});

test('the checks service signs the DEX Budgets contract\'s EIP-712 check for the contract\'s own pool, and a sale after its budget is gone', async t => {
  const saved = { ...env };
  t.after(() => { Object.assign(env, saved); keys._reset(); });
  const contract = ethers.Wallet.createRandom().address;
  const checker = new ethers.Wallet('0x' + '11'.repeat(32));
  Object.assign(env, { dexBudgets: { base: contract }, devCheckerKey: checker.privateKey, kmsCheckerKeyVersion: '', dexBudgetsChecker: checker.address.toLowerCase(),
    nodeEnv: 'test', databaseUrl: '', memeBudgetsExecutor: '', memeOrdersExecutor: '', sessionKeyAddress: '', checksTtlSeconds: 120 });
  keys._reset();
  const iface = new ethers.Interface(service.DEX_BUDGETS_ABI);
  const token = ethers.Wallet.createRandom().address.toLowerCase(); const owner = ethers.Wallet.createRandom().address; const weth = '0x4200000000000000000000000000000000000006';
  const pool = ethers.Wallet.createRandom().address;
  const state = { budgetChecker: checker.address, budgetOwner: owner, posChecker: checker.address, posAmount: 5n, posBudget: 7n, pool };
  const provider = {
    call: async tx => {
      const p = iface.parseTransaction({ data: tx.data });
      if (p.name === 'budgets') return iface.encodeFunctionResult('budgets', [state.budgetOwner, 2_000_000_000, 5000, 300, 5, ethers.ZeroAddress, 86400, state.budgetChecker, weth, 1, 1, 1, 0, 0, 1]);
      if (p.name === 'positions') return iface.encodeFunctionResult('positions', [state.posBudget, ethers.ZeroAddress, state.posChecker, 1, 5000, weth, 2_000_000_000, 0, 1, state.posAmount]);
      return iface.encodeFunctionResult('poolOf', [state.pool]);
    },
  };
  // Tests run on Base's chain id; a dev key is only for test networks.
  const params = require('../src/trade/dexBudgetParams').PARAMS;
  const chainId = params.base.chainId;
  params.base.chainId = 84532;
  t.after(() => { params.base.chainId = chainId; });
  const passed = { result: { passed: true, checks: [] } };
  // The service's own price for the trade: 10 out (the stand-in for DexScreener's price against the quote's).
  const fair = { out: 10n, asked: [] };
  // And its own 0x price for the same trade, across the chain's pools (the checks audit, CK2-1): 9 out.
  const zx0 = { out: 9n, asked: [] };
  const deps = { provider, now: () => 1_800_000_000, coinCheck: async () => passed.result, fairOut: async a => { fair.asked.push(a); return fair.out; },
    priceZeroEx: async a => { zx0.asked.push(a); if (zx0.out instanceof Error) throw zx0.out; return zx0.out; },
    // A sale's fallback when 0x can't price it (#238, test/checksAudit2.test.js): here, no pool to simulate.
    poolsOf: async () => ({ pools: [], unread: [] }) };
  const route = { venue: 2, fee: 3000, tickSpacing: 0, native: false };
  const BUY = { chain: 'base', budgetId: '7', token, route, side: 'buy', amount: '1', minOut: '9' };
  const SELL = { chain: 'base', budgetId: '7', token, route, side: 'sell', owner, amount: '5', minOut: '9' };
  const r = await service.checkEvm(BUY, deps);
  // One exact trade, at the budget's spend so far, signed once (Opus 5.5 audit, OP-1).
  const digest = service.evmCheckDigest({ chainId: 84532, contract, budgetId: 7n, token, route, sell: false, amount: 1n, minOut: 9n, seq: 0n, deadline: 1_800_000_120 });
  assert.equal(ethers.recoverAddress(digest, r.signature), checker.address, 'the checker signed the contract\'s Check for this exact buy');
  assert.deepEqual([r.deadline, r.seq], [1_800_000_120, '0']);
  assert.deepEqual([fair.asked[0].side, fair.asked[0].amount, fair.asked[0].quote], ['buy', 1n, weth], 'priced by the service itself');
  const s = await service.checkEvm(SELL, deps);
  assert.equal(ethers.recoverAddress(service.evmCheckDigest({ chainId: 84532, contract, budgetId: 7n, token, route, sell: true, amount: 5n, minOut: 9n, seq: 5n, deadline: 1_800_000_120 }), s.signature), checker.address, 'a sale at the position\'s coins');
  // A least out more than CHECKS_MAX_PRICE_GAP_BPS (20%) under the service's price: refused, either side.
  await assert.rejects(service.checkEvm({ ...BUY, minOut: '7' }, deps), /more than 20% under DexScreener's price for the same trade \(7 against 10\)/);
  await assert.rejects(service.checkEvm({ ...SELL, minOut: '7' }, deps), /more than 20% under DexScreener's price/);
  // In a pool, a least out more than CHECKS_POOL_PRICE_GAP_BPS (3%) under the service's own 0x price: refused, either
  // side, whichever pool the route names; and 0x not pricing it refuses it too.
  assert.deepEqual([zx0.asked[0].side, zx0.asked[0].amount, zx0.asked[0].quote], ['buy', 1n, weth]);
  zx0.out = 11n;
  await assert.rejects(service.checkEvm(BUY, deps), /more than 3% under 0x's price for the same trade, across the chain's pools \(9 against 11\)/);
  await assert.rejects(service.checkEvm(SELL, deps), /more than 3% under 0x's price/);
  zx0.out = new Error('0x found no liquidity for this trade.');
  await assert.rejects(service.checkEvm(BUY, deps), /The price couldn't be checked against 0x: 0x found no liquidity for this trade\./);
  await assert.rejects(service.checkEvm(SELL, deps), /The price couldn't be checked against 0x/);
  zx0.out = 9n;
  fair.out = null;
  deps.fairOut = async () => { throw new Error('DexScreener has no price for the coin'); };
  await assert.rejects(service.checkEvm(BUY, deps), /The price couldn't be checked: DexScreener has no price for the coin/);
  // A simulation's signature (a least out no trade meets) needs no price, and no coin check: it can never fill.
  passed.result = { passed: false, checks: [], reason: 'not checked' };
  const sim = await service.checkEvm({ ...BUY, minOut: undefined, simulate: true }, deps);
  assert.equal(ethers.recoverAddress(service.evmCheckDigest({ chainId: 84532, contract, budgetId: 7n, token, route, sell: false, amount: 1n, minOut: ethers.MaxUint256, seq: 0n, deadline: 1_800_000_120 }), sim.signature), checker.address);
  passed.result = { passed: true, checks: [] };
  deps.fairOut = async () => 10n;
  // More than the per-buy limit, or than the position holds: refused.
  await assert.rejects(service.checkEvm({ ...BUY, amount: '2' }, deps), /per-buy limit/);
  await assert.rejects(service.checkEvm({ ...SELL, amount: '6' }, deps), /more than the position holds/);
  // A sale works with the budget gone: only the position is read.
  state.budgetOwner = ethers.ZeroAddress;
  await service.checkEvm(SELL, deps);
  await assert.rejects(service.checkEvm(BUY, deps), /no such budget/);
  state.budgetOwner = owner;
  // Refused: no pool on that venue, a budget or position naming another checker, another budget's position, a coin that fails.
  state.pool = ethers.ZeroAddress;
  await assert.rejects(service.checkEvm(BUY, deps), /has no pool for this coin/);
  state.pool = pool;
  state.budgetChecker = owner;
  await assert.rejects(service.checkEvm(BUY, deps), /doesn't name this service/);
  state.posBudget = 8n;
  await assert.rejects(service.checkEvm(SELL, deps), /another budget's/);
  state.budgetChecker = checker.address;
  passed.result = { passed: false, checks: [], reason: 'The token check found a high risk: owner can mint.' };
  await assert.rejects(service.checkEvm(BUY, deps), /owner can mint/);
  await assert.rejects(service.checkEvm({ ...BUY, route: { ...route, venue: 99 } }, deps), /no venue the contract has/);
  // Never an executor's key, and a dev key only on a test network.
  Object.assign(env, { memeBudgetsExecutor: checker.address.toLowerCase() }); keys._reset();
  await assert.rejects(service.checkEvm(BUY, deps), /an executor's/);
  Object.assign(env, { memeBudgetsExecutor: '' }); keys._reset();
  params.base.chainId = 8453;
  await assert.rejects(service.checkEvm(BUY, deps), /only sign on test networks/);
});

test('the checks route answers only the trade service, and the trade service reaches it in-process only when one process runs all', async t => {
  const saved = { ...env };
  t.after(() => Object.assign(env, saved));
  const { caller } = require('../src/routes/checks');
  const jwt = require('jsonwebtoken');
  const run = (auth) => new Promise(resolve => {
    const res = { status: code => ({ json: body => resolve({ code, body }) }) };
    caller({ get: h => (h.toLowerCase() === 'authorization' ? auth : undefined) }, res, () => resolve({ code: 'next' }));
  });
  Object.assign(env, { checksCaller: '', nodeEnv: 'production' });
  assert.equal((await run('')).code, 503, 'in production, no CHECKS_CALLER answers no one');
  Object.assign(env, { checksCaller: 'trade@rektbull.iam.gserviceaccount.com' });
  assert.equal((await run('')).code, 403);
  assert.equal((await run(`Bearer ${jwt.sign({ email: 'web@rektbull.iam.gserviceaccount.com', email_verified: true }, 'x')}`)).code, 403);
  assert.equal((await run(`Bearer ${jwt.sign({ email: 'trade@rektbull.iam.gserviceaccount.com', email_verified: true }, 'x')}`)).code, 'next');

  const client = require('../src/checks/client');
  Object.assign(env, { checksServiceUrl: '', serviceRole: 'trade' });
  await assert.rejects(client.solana({}), client.ChecksUnavailable, 'the trade service never signs checks itself');
  Object.assign(env, { serviceRole: 'all', solanaOrdersProgramId: '' });
  await assert.rejects(client.solana({ side: 'buy' }), err => err.refused === true && /order program isn't set up/.test(err.message));
});

test('the checks service\'s own EVM price: DexScreener\'s price of the coin against the quote asset\'s, after the 1% fee', async t => {
  const dexs = require('../src/providers/dexscreener');
  const prices = require('../src/providers/prices');
  const orig = { pairs: dexs.pairs, usd: prices.usdPrice };
  t.after(() => { dexs.pairs = orig.pairs; prices.usdPrice = orig.usd; });
  const coin = ethers.Wallet.createRandom().address.toLowerCase();
  const params = require('../src/trade/dexBudgetParams').PARAMS.base;
  const usdc = params.stableQuotes[0].toLowerCase();
  const dec = new ethers.Interface(['function decimals() view returns (uint8)']);
  const provider = { call: async x => dec.encodeFunctionResult('decimals', [x.to.toLowerCase() === usdc ? 6 : 18]) };
  dexs.pairs = async (_c, tokens) => Object.fromEntries(tokens.map(x => [x, { price_usd: 0.5 }]));
  prices.usdPrice = async id => (id === 'coingecko:ethereum' ? 2500 : null);
  const fair = a => service.evmFairOut({ chain: 'base', params, provider, coin, ...a });
  // 100 USDC buys 99 USDC's worth after the fee: 198 coins at $0.50. 10 coins bring $5 of USDC, less 1%.
  assert.equal(await fair({ side: 'buy', quote: usdc, amount: 100_000_000n }), 198n * 10n ** 18n);
  assert.equal(await fair({ side: 'sell', quote: usdc, amount: 10n * 10n ** 18n }), 4_950_000n);
  // In WETH at $2,500: 1 WETH buys $2,475 of coins (4,950); 5,000 coins bring 1 WETH, less 1%.
  assert.equal(await fair({ side: 'buy', quote: params.wrapped, amount: 10n ** 18n }), 4950n * 10n ** 18n);
  assert.equal(await fair({ side: 'sell', quote: params.wrapped, amount: 5000n * 10n ** 18n }), 99n * 10n ** 16n);
  dexs.pairs = async () => ({});
  await assert.rejects(fair({ side: 'buy', quote: usdc, amount: 1n, coin: ethers.Wallet.createRandom().address.toLowerCase() }), /DexScreener has no price/);
});

test('through 0x: the checks service quotes the trade itself and signs only its own calldata, refuses calldata sent to it, checks the venues, the depth and the price, and sells only what it bought through 0x', async t => {
  const saved = { ...env };
  t.after(() => { Object.assign(env, saved); keys._reset(); });
  const zx = require('../src/trade/dexBudgetZeroEx');
  const contract = ethers.Wallet.createRandom().address.toLowerCase();
  const checker = new ethers.Wallet('0x' + '11'.repeat(32));
  Object.assign(env, { dexBudgets: { base: contract }, devCheckerKey: checker.privateKey, kmsCheckerKeyVersion: '', dexBudgetsChecker: checker.address.toLowerCase(),
    nodeEnv: 'test', databaseUrl: '', memeBudgetsExecutor: '', memeOrdersExecutor: '', sessionKeyAddress: '', checksTtlSeconds: 120, checksMaxPriceGapBps: 2000, checksZeroExGapBps: 150 });
  keys._reset();
  const iface = new ethers.Interface(service.DEX_BUDGETS_ABI);
  const token = ethers.Wallet.createRandom().address.toLowerCase(); const owner = ethers.Wallet.createRandom().address; const weth = '0x4200000000000000000000000000000000000006';
  const hold = ethers.Wallet.createRandom().address.toLowerCase();
  const provider = {
    call: async tx => {
      const p = iface.parseTransaction({ data: tx.data });
      // maxImpactBps 300 (3%), minLiquidity 2 WETH; the position opened at 1,799,999,000.
      if (p.name === 'budgets') return iface.encodeFunctionResult('budgets', [owner, 2_000_000_000, 5000, 300, 5, ethers.ZeroAddress, 86400, checker.address, weth, 100, 100, 100, 0, 2n * 10n ** 18n, 1]);
      if (p.name === 'positions') return iface.encodeFunctionResult('positions', [7n, ethers.ZeroAddress, checker.address, 1_799_999_000, 5000, weth, 2_000_000_000, 0, 1, 5n]);
      if (p.name === 'holdOf') { assert.equal(p.args[0], owner, 'the budget owner\'s hold'); return iface.encodeFunctionResult('holdOf', [hold]); }
      throw new Error(`unexpected ${p.name}`);
    },
  };
  const params = require('../src/trade/dexBudgetParams').PARAMS;
  const chainId = params.base.chainId;
  params.base.chainId = 84532;
  t.after(() => { params.base.chainId = chainId; });
  const settlerCall = (recipient, buyToken) => zx.SETTLER.encodeFunctionData('execute', [[recipient, buyToken, 1n], ['0x1234'], ethers.ZeroHash]);
  // The checks service's own quote from 0x: what it was asked, and what 0x answers (100 out; calldata to the recipient).
  const quoted = []; const zq = { out: '100', payTo: null, fail: null };
  const listed = { pools: [], unread: [], fail: null, asked: 0 };
  const bought = { ok: true, fail: null, asked: [] };
  const depth = { ok: true, haveUsd: 9000, wantUsd: 7000 };
  let fair = 100n;
  const deps = {
    provider, now: () => 1_800_000_000, coinCheck: async () => ({ passed: true, checks: [] }), fairOut: async () => fair, depthOf: async () => depth,
    quoteZeroEx: async q => {
      quoted.push(q);
      if (zq.fail) throw new Error(zq.fail);
      return { swapData: settlerCall(zq.payTo || (q.side === 'buy' ? q.hold : q.contract), q.side === 'buy' ? q.coin : q.quote), buyAmount: BigInt(zq.out), minBuyAmount: 1n };
    },
    poolsOf: async q => { listed.asked++; assert.equal(q.provider, provider, 'its own connection'); if (listed.fail) throw new Error(listed.fail); return { pools: listed.pools, unread: listed.unread }; },
    boughtViaZeroEx: async q => { bought.asked.push(q); if (bought.fail) throw new Error(bought.fail); return bought.ok; },
    keep: async d => { if (kept.fail) throw new Error(kept.fail); kept.push(d); },
  };
  const kept = [];
  const route = { venue: 255, fee: 0, tickSpacing: 0, native: false };
  const BUY = { chain: 'base', budgetId: '7', token, route, side: 'buy', amount: '50', minOut: '99' };

  // Signed: its own quote for what the contract trades (the amount less the fee), the coins to the owner's hold; the
  // calldata it signed comes back with the signature.
  const r = await service.checkEvm(BUY, deps);
  assert.deepEqual([quoted.at(-1).side, quoted.at(-1).amount, quoted.at(-1).hold, quoted.at(-1).contract, quoted.at(-1).slippageBps], ['buy', zx.buyToTrade(50n), hold, contract, 150]);
  assert.equal(r.swapData, settlerCall(hold, token));
  const digest = service.evmCheckDigest({ chainId: 84532, contract, budgetId: 7n, token, route, sell: false, amount: 50n, minOut: 99n, seq: 0n, deadline: 1_800_000_120, swapData: r.swapData });
  assert.equal(ethers.recoverAddress(digest, r.signature), checker.address, 'the check names its own calldata\'s hash');
  assert.deepEqual(r.checks.map(c => c.check), ['budget', 'venues', 'route', 'depth', 'price']);
  // Recorded before it's returned (its position's sale through 0x needs the record); not signed without it.
  assert.deepEqual([kept.at(-1).venue, kept.at(-1).verdict, kept.at(-1).target, kept.at(-1).minOut], ['0x', 'signed', '7', '99']);
  kept.fail = 'the database is down';
  await assert.rejects(service.checkEvm(BUY, deps), /It wasn't recorded, which its sale through 0x needs: the database is down/);
  kept.fail = null;
  // Calldata sent to it is refused, whoever it pays (the 0x audit, ZX-1): it never signs calldata it didn't get itself.
  await assert.rejects(service.checkEvm({ ...BUY, swapData: settlerCall(hold, token) }, deps), /a trade through 0x carries no calldata: this service asks 0x for it itself/);
  await assert.rejects(service.checkEvm({ ...BUY, route: { venue: 2, fee: 3000, tickSpacing: 0, native: false }, swapData: settlerCall(hold, token) }, deps), /only a trade through 0x carries calldata/);
  // 0x's own calldata paying anyone else, or no quote: refused.
  zq.payTo = ethers.Wallet.createRandom().address;
  await assert.rejects(service.checkEvm(BUY, deps), /0x's calldata was refused: the 0x calldata pays/);
  zq.payTo = null; zq.fail = '0x found no liquidity for this trade.';
  await assert.rejects(service.checkEvm(BUY, deps), /0x couldn't quote it: 0x found no liquidity/);
  zq.fail = null;
  // The price: within 1.5% of its own quote (97 is more than 1.5% under 100), not only DexScreener's 20%.
  await assert.rejects(service.checkEvm({ ...BUY, minOut: '97' }, deps), /more than 1.5% under 0x's quote for the same trade \(97 against 100\)/);
  // And within the budget's price impact (3%) of DexScreener's price: 99 is more than 3% under 104.
  fair = 104n;
  await assert.rejects(service.checkEvm(BUY, deps), /more than 3% under DexScreener's price for the same trade \(99 against 104\): over the budget's price impact through 0x/);
  fair = 100n;
  // The venues (ZX-2, ZX-3): a pool at least the budget's depth on any listed venue keeps it there; a thinner one doesn't;
  // one that couldn't be read, or a lookup that failed, refuses it.
  listed.pools = [{ name: 'Uniswap v4', venue: 7, fee: 8000, tickSpacing: 80, depth: String(2n * 10n ** 18n) }];
  await assert.rejects(service.checkEvm(BUY, deps), /Uniswap v4 has a pool for this coin and the budget's quote, at least the budget's depth: it is bought there, not through 0x/);
  listed.pools = [{ name: 'Uniswap v4', venue: 7, fee: 8000, tickSpacing: 80, depth: String(2n * 10n ** 18n - 1n) }];
  const thin = await service.checkEvm(BUY, deps);
  assert.match(thin.checks.find(c => c.check === 'venues').detail, /^1 pool on the contract's venues, each under the budget's depth/);
  listed.unread = ['DexScreener\'s uniswap pair 0xabc: its settings can\'t be read'];
  await assert.rejects(service.checkEvm(BUY, deps), /Not every pool of it could be read, so it isn't bought through 0x: DexScreener's uniswap pair 0xabc/);
  listed.unread = []; listed.pools = []; listed.fail = 'RPC timeout';
  await assert.rejects(service.checkEvm(BUY, deps), /The venues' pools couldn't be read to allow 0x: RPC timeout/);
  listed.fail = null;
  // The depth: under the budget's, refused; unreadable, refused.
  depth.ok = false; depth.haveUsd = 1000;
  await assert.rejects(service.checkEvm(BUY, deps), /about \$1000 on the quote side, under the budget's depth of \$7000/);
  depth.ok = true;
  deps.depthOf = async () => { throw new Error('DexScreener has no liquidity for the coin'); };
  await assert.rejects(service.checkEvm(BUY, deps), /liquidity couldn't be checked: DexScreener has no liquidity/);
  deps.depthOf = async () => depth;
  // A simulation gets its own calldata too (but needs no price or depth).
  const sim = await service.checkEvm({ ...BUY, minOut: undefined, simulate: true }, deps);
  assert.equal(sim.swapData, settlerCall(hold, token));

  // A sale: its own quote for the coins, the proceeds to the contract (which pays the owner after the fee); only a
  // position this service bought through 0x, by its record; a pool that appeared since isn't asked about.
  const SELL = { chain: 'base', budgetId: '7', token, route, side: 'sell', owner, amount: '5', minOut: '98' };
  const asked = listed.asked;
  listed.pools = [{ name: 'Uniswap v2', venue: 1, depth: String(10n ** 30n) }];
  const s = await service.checkEvm(SELL, deps);
  assert.equal(listed.asked, asked, 'the venues aren\'t asked for a sale');
  assert.deepEqual([quoted.at(-1).side, quoted.at(-1).amount, quoted.at(-1).hold], ['sell', 5n, null]);
  assert.equal(s.swapData, settlerCall(contract, weth));
  assert.deepEqual(bought.asked.at(-1), { chain: 'base', budgetId: 7n, coin: token, openedAt: 1_799_999_000 });
  assert.equal(ethers.recoverAddress(service.evmCheckDigest({ chainId: 84532, contract, budgetId: 7n, token, route, sell: true, amount: 5n, minOut: 98n, seq: 5n, deadline: 1_800_000_120, swapData: s.swapData }), s.signature), checker.address);
  // 0x's 100, less the 1% fee, is 99: 96 is more than 1.5% under it.
  await assert.rejects(service.checkEvm({ ...SELL, minOut: '96' }, deps), /more than 1.5% under 0x's quote for the same trade \(96 against 99\)/);
  bought.ok = false;
  await assert.rejects(service.checkEvm(SELL, deps), /Only a position bought through 0x sells through 0x/);
  bought.ok = true; bought.fail = 'the database is down';
  await assert.rejects(service.checkEvm(SELL, deps), /Its buy through 0x couldn't be confirmed: the database is down/);
});

test('the 0x audit\'s proofs, now refused: calldata of the trade service\'s choosing (ZX-1), and a 0x buy while a hookless v4 pool at an unusual fee is there (ZX-2)', async t => {
  const saved = { ...env };
  t.after(() => { Object.assign(env, saved); keys._reset(); });
  const zx = require('../src/trade/dexBudgetZeroEx');
  const dexs = require('../src/providers/dexscreener');
  const contract = ethers.Wallet.createRandom().address.toLowerCase();
  const checker = new ethers.Wallet('0x' + '11'.repeat(32));
  Object.assign(env, { dexBudgets: { base: contract }, devCheckerKey: checker.privateKey, kmsCheckerKeyVersion: '', dexBudgetsChecker: checker.address.toLowerCase(),
    nodeEnv: 'test', databaseUrl: '', memeBudgetsExecutor: '', memeOrdersExecutor: '', sessionKeyAddress: '', checksTtlSeconds: 120, checksMaxPriceGapBps: 2000 });
  keys._reset();
  const params = require('../src/trade/dexBudgetParams').PARAMS;
  const chainId = params.base.chainId; params.base.chainId = 84532;
  const origPairs = dexs.tokenPairs;
  t.after(() => { params.base.chainId = chainId; dexs.tokenPairs = origPairs; });
  const iface = new ethers.Interface(service.DEX_BUDGETS_ABI);
  const token = ethers.Wallet.createRandom().address.toLowerCase(); const owner = ethers.Wallet.createRandom().address;
  const weth = '0x4200000000000000000000000000000000000006'; const hold = ethers.Wallet.createRandom().address.toLowerCase();
  const v4Venue = params.base.venues.findIndex(v => v.name === 'Uniswap v4') + 1;
  const manager = params.base.venues[v4Venue - 1].factory.toLowerCase();
  const pool = { fee: 8000, tickSpacing: 80 };
  const id = require('../src/trade/dexBudgetTx').v4PoolId(token, weth, { ...pool, native: false });
  const positions = require('../src/trade/dexBudgetPools').V4_POSITIONS.base;
  const PM = new ethers.Interface(['function poolKeys(bytes25) view returns (address, address, uint24, int24, address)']);
  const MANAGER = new ethers.Interface(['function extsload(bytes32) view returns (bytes32)']);
  const [c0, c1] = BigInt(token) < BigInt(weth) ? [token, weth] : [weth, token];
  const provider = { call: async c => {
    const to = c.to.toLowerCase();
    if (to === positions) return PM.encodeFunctionResult('poolKeys', [c0, c1, pool.fee, pool.tickSpacing, ethers.ZeroAddress]);
    // The pool's state: a price of 1, and 10 WETH of liquidity (the budget's depth is 1).
    if (to === manager) { const slot = BigInt(MANAGER.decodeFunctionData('extsload', c.data)[0]); const base = BigInt(ethers.keccak256(ethers.concat([id, ethers.toBeHex(6n, 32)]))); return MANAGER.encodeFunctionResult('extsload', [ethers.toBeHex(slot === base ? 1n << 96n : slot === base + 3n ? 10n ** 19n : 0n, 32)]); }
    const p = iface.parseTransaction({ data: c.data });
    if (p.name === 'budgets') return iface.encodeFunctionResult('budgets', [owner, 2_000_000_000, 5000, 2000, 5, ethers.ZeroAddress, 86400, checker.address, weth, 100, 100, 100, 0, 1n, 1]);
    if (p.name === 'positions') return iface.encodeFunctionResult('positions', [7n, ethers.ZeroAddress, checker.address, 1, 5000, weth, 2_000_000_000, 0, 1, 5n]);
    if (p.name === 'holdOf') return iface.encodeFunctionResult('holdOf', [hold]);
    if (p.name === 'poolOf') {
      const r = p.args[2];
      // The contract's own lookup finds the hookless v4 pool at a fee and tick spacing outside the usual ones.
      return iface.encodeFunctionResult('poolOf', [Number(r.venue) === v4Venue && Number(r.fee) === pool.fee && Number(r.tickSpacing) === pool.tickSpacing && !r.native ? manager : ethers.ZeroAddress]);
    }
    throw new Error(`unexpected ${p.name}`);
  } };
  const quoted = [];
  const deps = { provider, now: () => 1_800_000_000, coinCheck: async () => ({ passed: true, checks: [] }), fairOut: async () => 100n, depthOf: async () => ({ ok: true, haveUsd: 1, wantUsd: 1 }),
    quoteZeroEx: async q => { quoted.push(q); return { swapData: zx.SETTLER.encodeFunctionData('execute', [[q.side === 'buy' ? q.hold : q.contract, q.side === 'buy' ? q.coin : q.quote, 1n], ['0x'], ethers.ZeroHash]), buyAmount: 100n }; },
    boughtViaZeroEx: async () => false };
  const T = (recipient, buyToken, sellToken, amount) => zx.SETTLER.encodeFunctionData('execute', [[recipient, buyToken, 0n], [
    new ethers.Interface(['function TRANSFER_FROM(address recipient, ((address token, uint256 amount) permitted, uint256 nonce, uint256 deadline) permit, bytes sig)'])
      .encodeFunctionData('TRANSFER_FROM', [ethers.Wallet.createRandom().address, { permitted: { token: sellToken, amount }, nonce: 0n, deadline: 2n ** 40n }, '0x']),
  ], ethers.ZeroHash]);
  const route = { venue: 255, fee: 0, tickSpacing: 0, native: false };
  // ZX-1: calldata whose actions hand the trade to someone else, its slippage naming the right recipient and token.
  await assert.rejects(service.checkEvm({ chain: 'base', budgetId: '7', token, route, side: 'sell', owner, amount: '5', minOut: '80', swapData: T(contract, weth, token, 5n) }, deps), /carries no calldata/);
  await assert.rejects(service.checkEvm({ chain: 'base', budgetId: '7', token, route, side: 'buy', amount: '50', minOut: '99', swapData: T(hold, token, weth, 49n) }, deps), /carries no calldata/);
  // ... and a sale through 0x of a position bought in a pool.
  await assert.rejects(service.checkEvm({ chain: 'base', budgetId: '7', token, route, side: 'sell', owner, amount: '5', minOut: '98' }, deps), /Only a position bought through 0x sells through 0x/);
  // ZX-2: DexScreener lists the v4 pool; its key comes from Uniswap's PositionManager, the contract's lookup confirms it,
  // and its depth (10 WETH) is over the budget's: the 0x buy is refused, with no quote asked.
  dexs.tokenPairs = async () => [{ dex: 'uniswap', labels: ['v4'], pair: id, base: token, quote: weth, liquidity_usd: 50_000, created_at: null }];
  await assert.rejects(service.checkEvm({ chain: 'base', budgetId: '7', token, route, side: 'buy', amount: '50', minOut: '99' }, deps), /Uniswap v4 has a pool for this coin and the budget's quote, at least the budget's depth: it is bought there, not through 0x/);
  assert.equal(quoted.length, 0, 'no quote asked');
});

test('through 0x, the depth: DexScreener\'s liquidity for the coin (the quote side, half of it) against the budget\'s, at the quote asset\'s price', async t => {
  const dexs = require('../src/providers/dexscreener');
  const prices = require('../src/providers/prices');
  const orig = { pairs: dexs.pairs, usd: prices.usdPrice };
  t.after(() => { dexs.pairs = orig.pairs; prices.usdPrice = orig.usd; });
  const params = require('../src/trade/dexBudgetParams').PARAMS.base;
  const usdc = params.stableQuotes[0].toLowerCase();
  const dec = new ethers.Interface(['function decimals() view returns (uint8)']);
  const provider = { call: async x => dec.encodeFunctionResult('decimals', [x.to.toLowerCase() === usdc ? 6 : 18]) };
  prices.usdPrice = async () => 3000;
  const coin = ethers.Wallet.createRandom().address.toLowerCase();
  dexs.pairs = async (_c, tokens) => Object.fromEntries(tokens.map(x => [x, { price_usd: 1, liquidity_usd: 20_000 }]));
  const depth = a => service.zeroExDepth({ chain: 'base', params, provider, coin, ...a });
  // 2 WETH at $3,000 is $6,000; $10,000 on the quote side.
  assert.deepEqual(await depth({ quote: params.wrapped, minLiquidity: 2n * 10n ** 18n }), { ok: true, haveUsd: 10_000, wantUsd: 6000 });
  assert.equal((await depth({ quote: params.wrapped, minLiquidity: 4n * 10n ** 18n })).ok, false);
  assert.deepEqual(await depth({ quote: usdc, minLiquidity: 10_001n * 10n ** 6n }), { ok: false, haveUsd: 10_000, wantUsd: 10_001 });
  const lonely = ethers.Wallet.createRandom().address.toLowerCase();
  dexs.pairs = async () => ({});
  await assert.rejects(service.zeroExDepth({ chain: 'base', params, provider, coin: lonely, quote: usdc, minLiquidity: 1n }), /DexScreener has no liquidity/);
});
