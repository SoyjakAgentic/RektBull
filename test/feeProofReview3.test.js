/**
 * Third review of the fee-proof design (trade/txProof.js payments and trace; trade/positions.js feeProof, sentFor,
 * traceOf, record, tick; trade/crosschain.js feeShown; providers/rpc.js): each "RR3-A" finding's proof, turned into a
 * regression test that asserts the fix ("fixed" in its title), and the variants that held ("(held)"). Nothing here
 * touches a real key, network or funds: RPC (with call traces where a test gives one), LI.FI and prices are stand-ins.
 *
 *   TEST_DATABASE_URL=postgres://rb:rb@localhost:5432/rektbull_test node --test test/feeProofReview3.test.js
 */
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');

const DB = process.env.TEST_DATABASE_URL;
const ADMIN = '0x00000000000000000000000000000000000ad417';
// RPC endpoints of our own (the calls themselves are stood in for below): tracing asks only these.
Object.assign(process.env, { JWT_SECRET: 'test-secret', DATABASE_URL: DB || '', ADMIN_WALLETS: ADMIN, RPC_URLS_BASE: 'http://rpc.test', RPC_URLS_BSC: 'http://rpc.test' });
for (const k of ['REFERRAL_USER_DAILY_USD', 'REFERRAL_REVIEW_USD', 'REFERRAL_PAYOUT_DAILY_USD', 'REFERRAL_FLAG_DAILY_USD', 'LIFI_INTEGRATOR']) delete process.env[k];

const { ethers } = require('ethers');

test('fee proof review 3', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();

  // RPC stand-ins, set before anything that keeps its own reference to them (trade/positions.js does). The real
  // evmRpc is kept: RR3-A3 runs it against stand-in endpoints (axios.post).
  const rpc = require('../src/providers/rpc');
  const realEvmRpc = rpc.evmRpc;
  let evm = async (chain, method) => { throw new Error(`unexpected RPC ${method}`); };
  rpc.evmRpc = (...a) => evm(...a);
  rpc.solanaRpc = async method => { throw new Error(`unexpected Solana RPC ${method}`); };
  require('../src/providers/prices').usdPrice = async () => 150;

  const referrals = require('../src/rewards/referrals');
  const positions = require('../src/trade/positions');
  const proposals = require('../src/trade/proposals');
  const crosschain = require('../src/trade/crosschain');
  const proof = require('../src/trade/txProof');
  const lifi = require('../src/providers/lifi');
  t.after(async () => { await db.getPool().end(); });

  /* ── accounts ── */
  const ins = wallet => db.query(
    `INSERT INTO accounts (wallet, wallet_linked_at) VALUES ($1, now() - interval '3 days') RETURNING *`, [wallet],
  ).then(r => r.rows[0]);
  const rand = () => ethers.Wallet.createRandom().address.toLowerCase();
  /** A referrer R with one referred account E (E's wallet may be given: a smart wallet's or a 7702 EOA's address). */
  const pair = async (wallet = null) => {
    const R = await ins(rand());
    const E = await ins(wallet || rand());
    await referrals.attach(E, (await referrals.codeFor(R.id)).code);
    return { R, E };
  };
  /** Another account referred by the same referrer (the attacker's second account). */
  const another = async (R, wallet = null) => {
    const E = await ins(wallet || rand());
    await referrals.attach(E, (await referrals.codeFor(R.id)).code);
    return E;
  };
  const cash = async id => Number((await db.query('SELECT COALESCE(SUM(amount_usd), 0) AS c FROM referral_cash WHERE account_id = $1', [id])).rows[0].c);

  /* ── a small EVM chain: transactions, receipts and traces by hash ── */
  const WETH = '0x4200000000000000000000000000000000000006';
  const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
  const FEE = '0x' + 'fe'.repeat(20); // RektBull's fee wallet
  const AH = '0x0000000000001ff3684f28c67538d4d072c22734'; // 0x's AllowanceHolder
  const SETTLER = '0x' + '5e'.repeat(20); // 0x's Settler, which pays the fee inside the swap
  const POOL = '0x' + '90'.repeat(20); // a pool the swap routes through
  const TM = '0x5c952063c7fc8610ffdb798152d69f0b9550762b'; // four.meme's TokenManager2
  const NATIVE = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
  const ENTRY = '0x0000000071727de22e5e9d8baf0edac6f37da032'; // ERC-4337 EntryPoint v0.7
  const BUNDLER = '0x' + 'b0'.repeat(20);
  const TRANSFER = ethers.id('Transfer(address,address,uint256)');
  const ERC20 = new ethers.Interface(['function transfer(address,uint256)', 'function transferFrom(address,address,uint256)', 'function approve(address,uint256)']);
  const FOURMEME = new ethers.Interface(['function buyTokenAMAP(address token,uint256 funds,uint256 minAmount)']);
  const SAFE = new ethers.Interface(['function execTransaction(address to,uint256 value,bytes data,uint8 operation,uint256 safeTxGas,uint256 baseGas,uint256 gasPrice,address gasToken,address refundReceiver,bytes signatures)']);
  const BATCH = new ethers.Interface(['function execute(bytes32 mode, bytes executionData)']);
  const CSW = new ethers.Interface(['function execute(address target,uint256 value,bytes data)']);
  const EP = new ethers.Interface(['function handleOps((address sender,uint256 nonce,bytes initCode,bytes callData,bytes32 accountGasLimits,uint256 preVerificationGas,bytes32 gasFees,bytes paymasterAndData,bytes signature)[] ops, address beneficiary)']);
  const RUN = new ethers.Interface(['function run()']).encodeFunctionData('run', []); // the attacker's own wallet code: "run the call I stored"
  const pad = a => ethers.zeroPadValue(a, 32);
  const log = (token, from, to, amount) => ({ address: token, topics: [TRANSFER, pad(from), pad(to)], data: ethers.toBeHex(amount, 32) });
  const hashOf = () => ethers.hexlify(crypto.randomBytes(32));
  const txs = new Map(); // hash -> { tx, receipt }
  const traces = new Map(); // hash -> callTracer's tree; none: the RPC can't trace it
  const failOnce = new Set(); // hashes whose next trace fails as a transient error would (a timeout, a 429)
  const traceAsked = new Map(); // hash -> how many times it was traced
  const mined = (hash, tx, logs, status = '0x1') => { txs.set(hash, { tx: { hash, value: '0x0', ...tx }, receipt: { transactionHash: hash, status, logs } }); return hash; };
  const evmChain = async (c, method, params) => {
    if (method === 'eth_getTransactionReceipt') return txs.get(params[0])?.receipt || null;
    if (method === 'eth_getTransactionByHash') return txs.get(params[0])?.tx || null;
    if (method === 'debug_traceTransaction') {
      traceAsked.set(params[0], (traceAsked.get(params[0]) || 0) + 1);
      if (failOnce.has(params[0])) { failOnce.delete(params[0]); throw Object.assign(new Error(`debug_traceTransaction on ${c}: every endpoint failed (timeout of 15000ms exceeded)`), { transient: true }); }
      if (traces.has(params[0])) return traces.get(params[0]);
      throw new Error('the method debug_traceTransaction does not exist');
    }
    throw new Error(`unexpected RPC ${method}`);
  };
  /** A call frame, as Geth's callTracer gives it (with logs). */
  const frame = (from, to, input, logs = [], calls = [], value = '0x0', extra = {}) => ({ type: 'CALL', from, to, input, value, logs, calls, ...extra });
  /** Every log in a tree, in order: what the receipt holds. */
  const allLogs = f => [...(f.logs || []), ...(f.calls || []).flatMap(allLogs)];
  /** A 0x Settler swap's calldata: random actions, with the fee wallet named in it (as 0x encodes its fee). */
  const swapData = () => '0x1fff991f' + crypto.randomBytes(160).toString('hex') + FEE.slice(2).padStart(64, '0');
  const usdcFee = (o = {}) => ({ pct: 1, asset: 'USDC', amount: '500', usd: 500, raw: '500000000', token: USDC, recipient: FEE, ...o });
  /** A proposal as proposals.trade leaves it (approved, its calls prepared). */
  const proposal = async (E, { chain = 'base', side = 'buy', token = WETH, base = 'USDC', fee = usdcFee(), calls, confirm = 'swap' }) => {
    const id = crypto.randomUUID();
    await db.query(
      `INSERT INTO trade_proposals (id, account_id, wallet, chain, side, token, base, amount_usd, sell_fraction, status, plan, calls, approved_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'approved', $10, $11, now())`,
      [id, E.id, E.wallet, chain, side, token, base, side === 'buy' ? 50000 : null, side === 'sell' ? 1 : null, JSON.stringify({ summary: { fee } }), JSON.stringify({ calls, confirm_step: confirm })],
    );
    return id;
  };
  const row = async id => (await db.query('SELECT status, error, fee_paid_usd, fee_tx_hash FROM trade_proposals WHERE id = $1', [id])).rows[0];
  const submit = (E, id, hash, steps = null) => proposals.submitted({ id: E.id, wallet: E.wallet }, id, hash, null, steps);
  const feeRows = async hash => (await db.query('SELECT wallet, product, payment FROM fee_txs WHERE tx_hash = $1 ORDER BY payment', [hash.toLowerCase()])).rows;
  const ether = n => ethers.parseEther(String(n));
  const q = v => ethers.toQuantity(v);
  const lifiSwap = async (E, quoted, { chain = 'base' } = {}) => (await db.query(
    `INSERT INTO crosschain_swaps (account_id, provider, why, from_chain, to_chain, from_token, to_token, sender, recipient, amount_in, amount_in_usd, expected_out, min_out,
       fee_bps, fee_amount, fee_token, fee_chain, fee_usd, calls, checks)
     VALUES ($1, 'lifi', 'test', $5, 'arbitrum', $2, $3, $4, $4, '100000000000', 100000, '99000000000', '98000000000', 50, '500000000', $2, $5, 500, $6, '[]') RETURNING *`,
    [E.id, USDC, crosschain.CHAINS.arbitrum.tokens.USDC[0], E.wallet, chain, JSON.stringify({ calls: [{ step: 'swap', to: crosschain.LIFI_DIAMOND, data: quoted, value: '0x0' }] })],
  )).rows[0];
  const lifiDone = (S, h) => lifi.setTransport(async () => ({ status: 'DONE', substatus: 'COMPLETED', fromAddress: S, toAddress: S, sending: { txHash: h, amount: '100000000000', token: { address: USDC } }, receiving: { txHash: hashOf() }, metadata: { integrator: 'rektbull' } }));

  /* ───────────────────────────────────────────────────────────────────────────────────────────────────────────── */

  await t.test('RR3-A1 (Medium, fixed) (a) another account\'s call run inside the wallet\'s fee-paying call (a token\'s hook) isn\'t measured as the wallet\'s: the victim keeps its own $500', async () => {
    evm = evmChain;
    // The victim V (a MetaMask 7702 batch: approve + swap) buys $50,000 of X, the attacker's token, through 0x. Its $500
    // USDC fee is paid inside its own swap. X's transfer hook has A (the attacker's own contract wallet, a RektBull
    // account) run A's prepared $5 buy through 0x, paying a $0.05 fee. Nothing here re-enters V's wallet.
    const v = await pair('0x' + 'a1'.repeat(20));
    const V = v.E.wallet;
    const a = await pair('0x' + 'a2'.repeat(20));
    const A = a.E.wallet;
    const X = '0x' + 'ee'.repeat(19) + '02';
    const dV = swapData(); const dA = swapData();
    const approveV = ERC20.encodeFunctionData('approve', [AH, 50000_000000n]);
    const idV = await proposal(v.E, { token: X, calls: [{ step: 'approve', to: USDC, data: approveV, value: '0x0' }, { step: 'swap', to: AH, data: dV, value: '0x0' }] });
    const idA = await proposal(a.E, { fee: usdcFee({ amount: '0.05', usd: 0.05, raw: '50000' }), calls: [{ step: 'swap', to: AH, data: dA, value: '0x0' }] });

    const bIn = BATCH.encodeFunctionData('execute', [ethers.ZeroHash, ethers.AbiCoder.defaultAbiCoder().encode(['(address,uint256,bytes)[]'], [[[USDC, 0, approveV], [AH, 0, dV]]])]);
    const xferX = ERC20.encodeFunctionData('transfer', [V, 10n ** 24n]);
    const tree = frame(V, V, bIn, [], [
      frame(V, USDC, approveV),
      frame(V, AH, dV, [], [
        frame(AH, SETTLER, '0x', [log(USDC, V, SETTLER, 50000_000000n), log(USDC, SETTLER, FEE, 500_000000n)], [
          frame(SETTLER, POOL, '0x', [], [
            frame(POOL, X, xferX, [log(X, POOL, V, 10n ** 24n)], [
              frame(X, A, RUN, [], [ // X's hook: the attacker's wallet runs its own stored call
                frame(A, AH, dA, [], [frame(AH, SETTLER, '0x', [log(USDC, A, SETTLER, 5_000000n), log(USDC, SETTLER, FEE, 50000n), log(WETH, SETTLER, A, 10n ** 15n)])]),
              ]),
            ]),
          ]),
        ]),
      ]),
    ]);
    const T = mined(hashOf(), { from: V, to: V, input: bIn }, allLogs(tree));
    traces.set(T, tree);

    // The attacker reports T for A's proposal as soon as T is in a block; V's page reports it after its batch status
    // poll (wallet_getCallsStatus, every 1.5 s). The trade service takes them oldest first.
    await submit(a.E, idA, T);
    await submit(v.E, idV, T);
    await positions.tick();
    assert.deepStrictEqual([(await row(idA)).status, Number((await row(idA)).fee_paid_usd)], ['confirmed', 0.05], 'A: its own $0.05');
    const sV = await row(idV);
    assert.strictEqual(sV.status, 'confirmed');
    assert.strictEqual(Number(sV.fee_paid_usd), 500, 'V: its own $500, measured only along its own path (the hook is left out)');
    assert.strictEqual(await cash(v.R.id), 150);
    assert.deepStrictEqual((await feeRows(T)).map(r => r.wallet).sort(), [A, v.E.wallet].sort(), 'two payments, one each');
  });

  await t.test('RR3-A1 (Medium, fixed) (b) the attacker\'s sale running a victim\'s Safe swap in its token\'s hook is credited only what it paid ($450); the victim keeps its $500', async () => {
    evm = evmChain;
    const X = '0x' + 'ee'.repeat(19) + '03';
    const att = await pair('0x' + 'a3'.repeat(20)); // an ordinary EOA
    const A = att.E.wallet;
    const vic = await pair('0x' + '5b'.repeat(20)); // a Safe
    const VS = vic.E.wallet;
    const dV = swapData(); const dA = swapData();
    const idV = await proposal(vic.E, { calls: [{ step: 'swap', to: AH, data: dV, value: '0x0' }] });
    const approveX = ERC20.encodeFunctionData('approve', [AH, 10n ** 24n]);
    // The attacker sells X for USDC: $500 fee planned on the quote; the sale fills 10% worse (inside its slippage), so
    // the fee 0x's Settler pays is $450.
    const idA = await proposal(att.E, { side: 'sell', token: X, fee: usdcFee({ min_raw: '450000000' }), calls: [{ step: 'approve', to: X, data: approveX, value: '0x0' }, { step: 'swap', to: AH, data: dA, value: '0x0' }] });
    const exec = SAFE.encodeFunctionData('execTransaction', [AH, 0, dV, 0, 0, 0, 0, ethers.ZeroAddress, ethers.ZeroAddress, ethers.hexlify(crypto.randomBytes(65))]);
    const tree = frame(A, AH, dA, [], [
      frame(AH, X, ERC20.encodeFunctionData('transferFrom', [A, SETTLER, 10n ** 24n]), [log(X, A, SETTLER, 10n ** 24n)], [
        frame(X, VS, exec, [], [ // X's hook executes the victim's signed Safe transaction (anyone may)
          frame(VS, AH, dV, [], [frame(AH, SETTLER, '0x', [log(USDC, VS, SETTLER, 50000_000000n), log(USDC, SETTLER, FEE, 500_000000n), log(WETH, SETTLER, VS, 10n ** 18n)])]),
        ]),
      ]),
      frame(AH, SETTLER, '0x', [log(USDC, SETTLER, FEE, 450_000000n), log(USDC, SETTLER, A, 44550_000000n)]),
    ]);
    const T = mined(hashOf(), { from: A, to: AH, input: dA }, allLogs(tree));
    traces.set(T, tree);
    await submit(att.E, idA, T); // the attacker knows T first: the victim's Safe learns it when it's executed
    await submit(vic.E, idV, T);
    await positions.tick();
    const sA = await row(idA); const sV = await row(idV);
    assert.deepStrictEqual([sA.status, Number(sA.fee_paid_usd)], ['confirmed', 450], 'the attacker: what it paid');
    assert.deepStrictEqual([sV.status, Number(sV.fee_paid_usd)], ['confirmed', 500], 'the victim: its own fee');
    assert.strictEqual(await cash(att.R.id), 135);
    assert.strictEqual(await cash(vic.R.id), 150);
  });

  await t.test('RR3-A1 (Medium, fixed) (c) one payment, one product: a LI.FI swap run inside the attacker\'s sale counts only as the cross-chain swap\'s fee', async () => {
    evm = evmChain;
    const X = '0x' + 'ee'.repeat(19) + '04';
    const p = await pair('0x' + 'a4'.repeat(20));
    const A = p.E.wallet;
    const S = (await another(p.R, '0x' + 'a5'.repeat(20))).wallet; // the attacker's own contract wallet, its second account
    const sAcct = (await db.query('SELECT * FROM accounts WHERE wallet = $1', [S])).rows[0];
    const dA = swapData();
    const quoted = '0x' + 'ab'.repeat(4) + crypto.randomBytes(200).toString('hex');
    const sw = await lifiSwap(sAcct, quoted);
    const approveX = ERC20.encodeFunctionData('approve', [AH, 10n ** 24n]);
    const idA = await proposal(p.E, { side: 'sell', token: X, fee: usdcFee({ min_raw: '450000000' }), calls: [{ step: 'approve', to: X, data: approveX, value: '0x0' }, { step: 'swap', to: AH, data: dA, value: '0x0' }] });
    const lLogs = [log(USDC, S, crosschain.LIFI_DIAMOND, 100000_000000n), log(USDC, crosschain.LIFI_DIAMOND, FEE, 500_000000n)];
    const tree = frame(A, AH, dA, [], [
      frame(AH, X, ERC20.encodeFunctionData('transferFrom', [A, SETTLER, 10n ** 24n]), [log(X, A, SETTLER, 10n ** 24n)], [
        frame(X, S, RUN, [], [frame(S, crosschain.LIFI_DIAMOND, quoted, lLogs)]), // X's hook: S runs its own quoted LI.FI call
      ]),
      frame(AH, SETTLER, '0x', [log(USDC, SETTLER, FEE, 450_000000n), log(USDC, SETTLER, A, 44550_000000n)]),
    ]);
    const T = mined(hashOf(), { from: A, to: AH, input: dA }, allLogs(tree));
    traces.set(T, tree);
    await submit(p.E, idA, T);
    await positions.tick();
    lifiDone(S, T);
    await crosschain.submitted({ id: sAcct.id, wallet: S }, sw.id, T);
    assert.strictEqual((await crosschain.get({ id: sAcct.id, wallet: S }, sw.id)).status, 'success');
    const rows = await feeRows(T);
    assert.deepStrictEqual(rows.map(r => [r.product, r.payment.split(':')[0]]), [['crosschain', 'lifi'], ['swap', 'log']], 'each payment once');
    assert.strictEqual(Number((await row(idA)).fee_paid_usd), 450, 'the sale: what it paid itself');
    assert.strictEqual(await cash(p.R.id), 285, '$950 paid, $950 credited');
  });

  await t.test('RR3-A2 (Low, fixed) one plain fee transfer has one key, traced or not: a second buy naming the first buy\'s fee transfer is credited nothing', async () => {
    const p = await pair();
    const O = p.E.wallet; // an ordinary EOA, sending one step at a time
    const MEME = '0x' + '4a'.repeat(20);
    const funds = ether(9.9);
    const fee = { pct: 1, asset: 'BNB', usd: 60, raw: String(ether(0.1)), min_raw: String(ether(0.1)), token: NATIVE, recipient: FEE };
    const buy1 = FOURMEME.encodeFunctionData('buyTokenAMAP', [MEME, funds, 1n]);
    const id1 = await proposal(p.E, { chain: 'bsc', token: MEME, base: 'BNB', fee, calls: [{ step: 'swap', to: TM, data: buy1, value: q(funds) }, { step: 'fee', to: FEE, data: '0x', value: q(ether(0.1)) }] });
    const m1 = mined(hashOf(), { from: O, to: TM, input: buy1, value: q(funds) }, [log(MEME, TM, O, 10n ** 24n)]);
    const F = mined(hashOf(), { from: O, to: FEE, input: '0x', value: q(ether(0.1)) }, []);
    await submit(p.E, id1, m1, { swap: m1, fee: F });
    // A tracing outage (timeouts) for over 30 minutes: the first buy is settled untraced, its fee step keyed 'tx'.
    evm = async (c, method, params) => (method === 'debug_traceTransaction' ? Promise.reject(Object.assign(new Error('timeout of 15000ms exceeded'), { transient: true })) : evmChain(c, method, params));
    await positions.tick();
    assert.strictEqual((await row(id1)).status, 'submitted');
    await db.query(`UPDATE trade_proposals SET trace_failed_at = now() - interval '31 minutes', trace_failures = 5 WHERE id = $1`, [id1]); // the outage outlasts the retries
    await positions.tick();
    assert.deepStrictEqual([(await row(id1)).status, Number((await row(id1)).fee_paid_usd)], ['confirmed', 60]);

    // Tracing is back. A second buy with the same fee (the same amount at the same price), its 'fee' step named as
    // the first buy's transfer F (exactly that step's call: to the fee wallet, no data, the same value). It never pays.
    evm = evmChain;
    traces.set(F, frame(O, FEE, '0x', [], [], q(ether(0.1))));
    const buy2 = FOURMEME.encodeFunctionData('buyTokenAMAP', [MEME, funds, 2n]);
    const id2 = await proposal(p.E, { chain: 'bsc', token: MEME, base: 'BNB', fee, calls: [{ step: 'swap', to: TM, data: buy2, value: q(funds) }, { step: 'fee', to: FEE, data: '0x', value: q(ether(0.1)) }] });
    const m2 = mined(hashOf(), { from: O, to: TM, input: buy2, value: q(funds) }, [log(MEME, TM, O, 10n ** 24n)]);
    await submit(p.E, id2, m2, { swap: m2, fee: F });
    await positions.tick();
    assert.deepStrictEqual([(await row(id2)).status, Number((await row(id2)).fee_paid_usd)], ['confirmed', 0], 'the transfer already counted, under the same key');
    assert.deepStrictEqual((await feeRows(F)).map(r => r.payment), ['call:r'], 'one transfer, one row');
    assert.strictEqual(await cash(p.R.id), 18, '0.1 BNB ($60) paid once, credited once');
  });

  await t.test('RR3-A3 (Low, fixed) "no endpoint traces" only when every endpoint refuses the method itself: a lagging tracing node, or a crash, is asked again, and the trade confirms with its fee', async () => {
    const axios = require('axios');
    const post0 = axios.post;
    const urls0 = process.env.RPC_URLS_BASE;
    const u = await pair('0x' + 'c3'.repeat(20)); // a Coinbase Smart Wallet (ERC-4337)
    const W = u.E.wallet;
    const make = async () => {
      const d = swapData();
      const id = await proposal(u.E, { calls: [{ step: 'swap', to: AH, data: d, value: '0x0' }] });
      const callData = CSW.encodeFunctionData('execute', [AH, 0, d]);
      const input = EP.encodeFunctionData('handleOps', [[[W, 0, '0x', callData, ethers.ZeroHash, 0, ethers.ZeroHash, '0x', '0x' + '11'.repeat(65)]], BUNDLER]);
      const logs = [log(USDC, W, AH, 50000_000000n), log(USDC, SETTLER, FEE, 500_000000n), log(WETH, SETTLER, W, 10n ** 18n)];
      const h = mined(hashOf(), { from: BUNDLER, to: ENTRY, input }, logs);
      return { id, h, tree: frame(BUNDLER, ENTRY, input, [], [frame(ENTRY, W, callData, [], [frame(W, AH, d, logs)])]) };
    };
    // Two endpoints of our own: one that traces (a node one block behind: it hasn't seen the transaction yet, the
    // first time it's asked), and one on a plan without debug_*.
    let behind = new Set();
    const nodes = new Map();
    axios.post = async (url, body) => {
      if (body.method !== 'debug_traceTransaction') throw new Error(`unexpected ${body.method}`);
      const h = body.params[0];
      if (url === 'http://trace.test') {
        if (behind.has(h)) { behind.delete(h); return { data: { jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'transaction not found' } } }; }
        return { data: { jsonrpc: '2.0', id: 1, result: nodes.get(h) } };
      }
      return { data: { jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'the method debug_traceTransaction does not exist/is not available' } } };
    };
    evm = (c, method, params, o) => (method === 'debug_traceTransaction' ? realEvmRpc(c, method, params, o) : evmChain(c, method, params));
    try {
      // (held) the tracing node listed last: its passing answer is asked again, then the trade confirms with its fee.
      process.env.RPC_URLS_BASE = 'http://plain.test,http://trace.test';
      const one = await make();
      nodes.set(one.h, one.tree); behind.add(one.h);
      await submit(u.E, one.id, one.h);
      await positions.tick();
      assert.strictEqual((await row(one.id)).status, 'submitted', 'asked again');
      await positions.tick();
      assert.deepStrictEqual([(await row(one.id)).status, Number((await row(one.id)).fee_paid_usd)], ['confirmed', 500]);

      // The same, with the tracing node listed first: the plan's refusal, last, decides.
      process.env.RPC_URLS_BASE = 'http://trace.test,http://plain.test';
      const two = await make();
      nodes.set(two.h, two.tree); behind.add(two.h);
      await submit(u.E, two.id, two.h);
      await positions.tick();
      assert.strictEqual((await row(two.id)).status, 'submitted', 'one endpoint answered "not found", not a refusal: asked again');
      await positions.tick();
      assert.deepStrictEqual([(await row(two.id)).status, Number((await row(two.id)).fee_paid_usd)], ['confirmed', 500]);

      // One tracing endpoint alone, whose answer is a passing one that happens to contain a listed word: Geth's
      // "method handler crashed" (its answer when a handler panics), once.
      process.env.RPC_URLS_BASE = 'http://trace.test';
      const three = await make();
      nodes.set(three.h, three.tree);
      let crashed = false;
      const post1 = axios.post;
      axios.post = async (url, body) => {
        if (!crashed) { crashed = true; return { data: { jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'method handler crashed' } } }; }
        return post1(url, body);
      };
      await submit(u.E, three.id, three.h);
      await positions.tick();
      assert.strictEqual((await row(three.id)).status, 'submitted', 'a crash is no refusal: asked again');
      await positions.tick();
      assert.deepStrictEqual([(await row(three.id)).status, Number((await row(three.id)).fee_paid_usd)], ['confirmed', 500]);
    } finally {
      axios.post = post0;
      process.env.RPC_URLS_BASE = urls0;
      evm = evmChain;
    }
  });

  await t.test('RR3-A4 (Low, fixed) the trace retry runs from the first failure, with a minimum of tries, and the job takes the trades it checked least recently first: (a) 50 waiting rows don\'t starve a trade; (b) a slow bridge keeps its fee', async () => {
    evm = evmChain;
    await db.query(`UPDATE trade_proposals SET status = 'failed' WHERE status = 'submitted'`); // the earlier tests' rows
    // (a) The attacker: 50 approved proposals (any trade it may make), reported with hashes that will never be mined.
    const att = await pair();
    for (let i = 0; i < 50; i++) {
      const id = await proposal(att.E, { calls: [{ step: 'swap', to: AH, data: swapData(), value: '0x0' }] });
      await submit(att.E, id, hashOf());
    }
    // The victim: a MetaMask 7702 batch that paid its $500 fee, on a set-up whose RPC traces it.
    const v = await pair('0x' + 'c4'.repeat(20));
    const V = v.E.wallet;
    const d = swapData();
    const id = await proposal(v.E, { calls: [{ step: 'swap', to: AH, data: d, value: '0x0' }] });
    const bIn = BATCH.encodeFunctionData('execute', [ethers.ZeroHash, ethers.AbiCoder.defaultAbiCoder().encode(['(address,uint256,bytes)[]'], [[[AH, 0, d]]])]);
    const logs = [log(USDC, V, AH, 50000_000000n), log(USDC, SETTLER, FEE, 500_000000n), log(WETH, SETTLER, V, 10n ** 18n)];
    const h = mined(hashOf(), { from: V, to: V, input: bIn }, logs);
    traces.set(h, frame(V, V, bIn, [], [frame(V, AH, d, logs)]));
    await submit(v.E, id, h);
    failOnce.add(h); // one passing failure (a timeout) on its first try
    await positions.tick();
    await positions.tick();
    assert.ok((traceAsked.get(h) || 0) >= 1, 'looked at within two ticks, though 50 rows were ahead of it');
    // Thirty minutes after it was sent, but its trace failed only once: asked again, and it confirms with its fee.
    await db.query(`UPDATE trade_proposals SET submitted_at = submitted_at - interval '31 minutes' WHERE id = $1`, [id]);
    for (let i = 0; i < 3 && (await row(id)).status === 'submitted'; i++) await positions.tick();
    assert.deepStrictEqual([(await row(id)).status, Number((await row(id)).fee_paid_usd)], ['confirmed', 500]);
    assert.strictEqual(await cash(v.R.id), 150);

    // (b) A LI.FI swap from a 7702 batch whose bridge took 40 minutes: delivered now, its trace fails once.
    const s = await pair('0x' + 'c6'.repeat(20));
    const S = s.E.wallet;
    const quoted = '0x' + 'ab'.repeat(4) + crypto.randomBytes(200).toString('hex');
    const sw = await lifiSwap(s.E, quoted);
    const lIn = BATCH.encodeFunctionData('execute', [ethers.ZeroHash, ethers.AbiCoder.defaultAbiCoder().encode(['(address,uint256,bytes)[]'], [[[crosschain.LIFI_DIAMOND, 0, quoted]]])]);
    const lLogs = [log(USDC, S, crosschain.LIFI_DIAMOND, 100000_000000n), log(USDC, crosschain.LIFI_DIAMOND, FEE, 500_000000n)];
    const b = mined(hashOf(), { from: S, to: S, input: lIn }, lLogs);
    traces.set(b, frame(S, S, lIn, [], [frame(S, crosschain.LIFI_DIAMOND, quoted, lLogs)]));
    await crosschain.submitted({ id: s.E.id, wallet: S }, sw.id, b);
    await db.query(`UPDATE crosschain_swaps SET submitted_at = now() - interval '40 minutes' WHERE id = $1`, [sw.id]);
    lifiDone(S, b);
    failOnce.add(b);
    const got = await crosschain.get({ id: s.E.id, wallet: S }, sw.id);
    assert.strictEqual(got.status, 'submitted', 'delivered, its transaction asked again');
    await db.query('UPDATE crosschain_swaps SET checked_at = NULL WHERE id = $1', [sw.id]);
    assert.strictEqual((await crosschain.get({ id: s.E.id, wallet: S }, sw.id)).status, 'success');
    assert.strictEqual((await db.query('SELECT fee_counted FROM crosschain_swaps WHERE id = $1', [sw.id])).rows[0].fee_counted, true);
    assert.strictEqual(await cash(s.R.id), 150, 'its fee counts');
    await db.query(`UPDATE trade_proposals SET status = 'failed' WHERE status = 'submitted'`); // the 50 rows left waiting
  });

  await t.test('RR3-A5 (Low, fixed) a smart wallet sending one step at a time has a later step\'s fee counted when its trace shows the wallet ran that step', async () => {
    evm = evmChain;
    const e = await pair('0x' + 'c7'.repeat(20)); // a Coinbase Smart Wallet: each eth_sendTransaction lands as its own ERC-4337 bundle
    const W = e.E.wallet;
    const AGENT = '0x' + 'a9'.repeat(20); const VIRTUAL = '0x0b3e328455c4059eeb9e3f84b5543f74e24e7e1b'; const BONDING = '0x' + 'bd'.repeat(20);
    const leg = swapData(); const sell = '0x4189a68e' + crypto.randomBytes(128).toString('hex');
    const ap1 = ERC20.encodeFunctionData('approve', ['0x' + 'f1'.repeat(20), 10n ** 24n]); const ap2 = ERC20.encodeFunctionData('approve', [AH, 10n ** 20n]);
    // A Virtuals sale (trade/calls.js curveCalls): approve, sell on the curve (confirms), approve VIRTUAL, the 0x leg (pays the fee).
    const id = await proposal(e.E, { side: 'sell', token: AGENT, calls: [{ step: 'approve', to: AGENT, data: ap1, value: '0x0' }, { step: 'swap', to: BONDING, data: sell, value: '0x0' }, { step: 'approve', to: VIRTUAL, data: ap2, value: '0x0' }, { step: 'from_virtual', to: AH, data: leg, value: '0x0' }] });
    const bundle = (to, data, logs, value = 0n) => {
      const callData = CSW.encodeFunctionData('execute', [to, value, data]);
      const input = EP.encodeFunctionData('handleOps', [[[W, 0, '0x', callData, ethers.ZeroHash, 0, ethers.ZeroHash, '0x', '0x' + '11'.repeat(65)]], BUNDLER]);
      const h = mined(hashOf(), { from: BUNDLER, to: ENTRY, input }, logs);
      traces.set(h, frame(BUNDLER, ENTRY, input, [], [frame(ENTRY, W, callData, [], [frame(W, to, data, logs, [], q(value))])]));
      return h;
    };
    const h1 = bundle(AGENT, ap1, []);
    const h2 = bundle(BONDING, sell, [log(AGENT, W, BONDING, 10n ** 24n), log(VIRTUAL, BONDING, W, 10n ** 20n)]);
    bundle(VIRTUAL, ap2, []);
    const h4 = bundle(AH, leg, [log(VIRTUAL, W, SETTLER, 10n ** 20n), log(USDC, SETTLER, FEE, 500_000000n), log(USDC, SETTLER, W, 49500_000000n)]);
    await submit(e.E, id, h2, { approve: h1, swap: h2, from_virtual: h4 }); // public/trade.js sendCalls: sentSteps, the confirming step's hash
    await positions.tick();
    const sEx = await row(id);
    assert.strictEqual(sEx.status, 'confirmed');
    assert.strictEqual(Number(sEx.fee_paid_usd), 500, 'the fee its own from_virtual call paid');
    assert.strictEqual(await cash(e.R.id), 150);
    assert.ok(proof.findCall(traces.get(h4), { to: AH, data: leg, value: '0x0' }, W), 'the trace shows the wallet itself ran it');
  });

  await t.test('RR3-A6 (Low, pre-existing, fixed) a swap shown to have run confirms with its fee even when its token emits no standard Transfer event (no position recorded; its exits stay)', async () => {
    evm = evmChain;
    const v = await pair('0x' + 'c8'.repeat(20));
    const V = v.E.wallet;
    const X = '0x' + 'ee'.repeat(19) + '06'; // its creator's token: credits balances, emits Transfer(address,address,uint256,bytes) instead
    const d = swapData();
    const id = await proposal(v.E, { token: X, calls: [{ step: 'swap', to: AH, data: d, value: '0x0' }] });
    const odd = { address: X, topics: [ethers.id('Transfer(address,address,uint256,bytes)'), pad(POOL), pad(V)], data: ethers.AbiCoder.defaultAbiCoder().encode(['uint256', 'bytes'], [10n ** 24n, '0x']) };
    const bIn = BATCH.encodeFunctionData('execute', [ethers.ZeroHash, ethers.AbiCoder.defaultAbiCoder().encode(['(address,uint256,bytes)[]'], [[[AH, 0, d]]])]);
    const logs = [log(USDC, V, SETTLER, 50000_000000n), log(USDC, SETTLER, FEE, 500_000000n), odd];
    const h = mined(hashOf(), { from: V, to: V, input: bIn }, logs);
    traces.set(h, frame(V, V, bIn, [], [frame(V, AH, d, logs)]));
    await submit(v.E, id, h);
    await positions.tick();
    const s = await row(id);
    assert.deepStrictEqual([s.status, Number(s.fee_paid_usd)], ['confirmed', 500]);
    assert.match(s.error, /no position was recorded/);
    assert.strictEqual(await cash(v.R.id), 150);
  });

  /* ── variants that held ─────────────────────────────────────────────────────────────────────────────────────── */

  await t.test('(held) the re-entry skip: anything that runs the wallet\'s own code (a CALL, STATICCALL or CALLCODE to it, a 7702 delegate\'s code included, or a constructor calling it) is left out with everything under it; a DELEGATECALL from someone else can\'t act as the wallet', () => {
    const W = '0x' + '77'.repeat(20);
    const D = '0x' + '7d'.repeat(20); // W's 7702 delegate (its code)
    const d = swapData();
    const native = { token: NATIVE, recipient: FEE };
    const usdc = { token: USDC, recipient: FEE };
    const inner = [frame(W, FEE, '0x', [log(USDC, W, FEE, 7n)], [], q(ether(1)))];
    for (const type of ['CALL', 'STATICCALL', 'CALLCODE']) {
      const f = { frame: frame(W, AH, d, [], [frame(AH, W, '0x', [], [frame(W, D, '0x', [], inner, '0x0', { type: 'DELEGATECALL' })], '0x0', { type })]), path: 'r' };
      assert.deepStrictEqual(proof.payments(f, native, W), [], type);
      assert.deepStrictEqual(proof.payments(f, usdc, W), [], type);
    }
    const created = { frame: frame(W, AH, d, [], [frame(AH, '0x' + 'c0'.repeat(20), '0x60', [], [frame('0x' + 'c0'.repeat(20), W, '0x', [], inner)], '0x0', { type: 'CREATE2' })]), path: 'r' };
    assert.deepStrictEqual(proof.payments(created, native, W), []);
    // Someone else's DELEGATECALL into the delegate's code runs it as themselves: what it pays is theirs, not W's (here
    // AH's own payment, counted as the swap's).
    const asAh = { frame: frame(W, AH, d, [], [frame(AH, D, '0x', [], [frame(AH, FEE, '0x', [], [], q(ether(1)))], '0x0', { type: 'DELEGATECALL' })]), path: 'r' };
    assert.deepStrictEqual(proof.payments(asAh, native, W).map(x => x.key), ['call:r.0.0']);
  });

  await t.test('(held) the fee token is always the base RektBull asked 0x for, whatever 0x\'s answer says; keys of different products never share a name, and both products name chains alike', async () => {
    const zeroex = require('../src/trade/zeroex');
    require('./helpers/zeroexQuotes').install(); // 0x's firm quotes are read back (TD-1): placeholder transactions get 0x's real shape
    zeroex.setTransport(async () => ({
      buyAmount: '1000000', minBuyAmount: '990000', sellAmount: '1000000000000000000', transaction: { to: AH, data: '0x', value: '0' },
      fees: { integratorFee: { amount: '10000', token: '0x' + '66'.repeat(20) } },
    }));
    const fee = { bps: 100, recipient: FEE, token: USDC };
    const out = await zeroex.quote({ chainId: 8453, sellToken: WETH, buyToken: USDC, sellAmount: 10n ** 18n, taker: '0x' + '12'.repeat(20), slippageBps: 100, fee });
    assert.strictEqual(out.fee, fee, 'the plan\'s fee terms are RektBull\'s own');
    for (const [name, c] of Object.entries(require('../src/trade/chains').TRADE_CHAINS)) {
      for (const b of Object.values(c.bases)) assert.match(b.address, /^0x[0-9a-f]{40}$/, `${name}: a fixed base`);
    }
    for (const k of Object.keys(crosschain.CHAINS).filter(k => k !== 'solana' && k !== 'optimism')) assert.ok(require('../src/trade/chains').TRADE_CHAINS[k], `${k}: one chain name in both products`);
    // Keys: Trade desk 'log:', 'call:', 'tx'; LI.FI 'lifi:'; Relay 'relay'. A Relay request id (32 bytes, like a hash)
    // never meets a Trade desk payment under one name.
    const c = await db.getPool().connect();
    try {
      const h = hashOf();
      await positions.feeTx(c, { chain: 'base', hash: h, payment: 'relay', wallet: rand(), product: 'crosschain', ref: 'a', usd: 1 });
      await assert.rejects(positions.feeTx(c, { chain: 'base', hash: h.toUpperCase().replace('0X', '0x'), payment: 'relay', wallet: rand(), product: 'crosschain', ref: 'b', usd: 1 }), err => err.code === '23505');
    } finally { c.release(); }
  });

  await t.test('(held) a stranger can\'t borrow the wallet\'s trade: the attacker\'s own proposal, reported with a victim\'s transaction where the attacker\'s wallet never ran, fails; an attacker can\'t name a victim\'s transaction as a fee step (not its own call)', async () => {
    evm = evmChain;
    const v = await pair();
    const a = await pair();
    const d = swapData();
    const idV = await proposal(v.E, { calls: [{ step: 'swap', to: AH, data: d, value: '0x0' }] });
    const logs = [log(USDC, v.E.wallet, AH, 50000_000000n), log(USDC, SETTLER, FEE, 500_000000n), log(WETH, SETTLER, v.E.wallet, 10n ** 18n)];
    const T = mined(hashOf(), { from: v.E.wallet, to: AH, input: d }, logs);
    traces.set(T, frame(v.E.wallet, AH, d, logs));
    const MEME = '0x' + '4b'.repeat(20);
    const fee = { pct: 1, asset: 'BNB', usd: 60, raw: String(ether(0.1)), min_raw: String(ether(0.1)), token: NATIVE, recipient: FEE };
    const buy = FOURMEME.encodeFunctionData('buyTokenAMAP', [MEME, ether(9.9), 1n]);
    const idA = await proposal(a.E, { calls: [{ step: 'swap', to: AH, data: swapData(), value: '0x0' }] });
    const idA2 = await proposal(a.E, { chain: 'bsc', token: MEME, base: 'BNB', fee, calls: [{ step: 'swap', to: TM, data: buy, value: q(ether(9.9)) }, { step: 'fee', to: FEE, data: '0x', value: q(ether(0.1)) }] });
    const m = mined(hashOf(), { from: a.E.wallet, to: TM, input: buy, value: q(ether(9.9)) }, [log(MEME, TM, a.E.wallet, 10n ** 24n)]);
    const vf = mined(hashOf(), { from: v.E.wallet, to: FEE, input: '0x', value: q(ether(0.1)) }, []); // the victim's own 0.1 BNB transfer
    await submit(a.E, idA, T);
    await submit(a.E, idA2, m, { swap: m, fee: vf });
    await submit(v.E, idV, T);
    await positions.tick();
    assert.strictEqual((await row(idA)).status, 'failed');
    assert.deepStrictEqual([(await row(idA2)).status, Number((await row(idA2)).fee_paid_usd)], ['confirmed', 0]);
    assert.deepStrictEqual([(await row(idV)).status, Number((await row(idV)).fee_paid_usd)], ['confirmed', 500]);
    assert.strictEqual(await cash(a.R.id), 0);
  });
});
