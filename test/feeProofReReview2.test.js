/**
 * Second re-review of the fee-proof fixes (trade/txProof.js; trade/positions.js feeProof, settle, sentFor, record;
 * trade/crosschain.js feeShown and refresh; fee_txs). Each finding's proof PASSES while the issue exists (titled with
 * its ID and severity); variants that held assert the safe behaviour ("(held)"). Nothing here touches a real key,
 * network or funds: RPC (with Geth callTracer trees where a test gives one), LI.FI, Relay and prices are stand-ins, as in
 * test/feeProofReReview.test.js.
 *
 *   TEST_DATABASE_URL=postgres://rb:rb@localhost:5432/rektbull_test node --test test/feeProofReReview2.test.js
 */
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');

const DB = process.env.TEST_DATABASE_URL;
const ADMIN = '0x00000000000000000000000000000000000ad417';
Object.assign(process.env, { JWT_SECRET: 'test-secret', DATABASE_URL: DB || '', ADMIN_WALLETS: ADMIN });
for (const k of ['REFERRAL_USER_DAILY_USD', 'REFERRAL_REVIEW_USD', 'REFERRAL_PAYOUT_DAILY_USD', 'REFERRAL_FLAG_DAILY_USD', 'LIFI_INTEGRATOR']) delete process.env[k];

const { ethers } = require('ethers');

test('fee proof re-review 2', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();

  // RPC stand-ins, set before anything that keeps its own reference to them (trade/positions.js does).
  const rpc = require('../src/providers/rpc');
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
  const relay = require('../src/providers/relay');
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
  const cash = async id => Number((await db.query('SELECT COALESCE(SUM(amount_usd), 0) AS c FROM referral_cash WHERE account_id = $1', [id])).rows[0].c);

  /* ── a small EVM chain: transactions, receipts and traces by hash ── */
  const WETH = '0x4200000000000000000000000000000000000006';
  const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
  const FEE = '0x' + 'fe'.repeat(20); // RektBull's fee wallet
  const AH = '0x0000000000001ff3684f28c67538d4d072c22734'; // 0x's AllowanceHolder
  const SETTLER = '0x' + '5e'.repeat(20); // 0x's Settler, which pays the fee inside the swap
  const TM = '0x5c952063c7fc8610ffdb798152d69f0b9550762b'; // four.meme's TokenManager2
  const NATIVE = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
  const TRANSFER = ethers.id('Transfer(address,address,uint256)');
  const ERC20 = new ethers.Interface(['function transfer(address,uint256)', 'function approve(address,uint256)']);
  const FOURMEME = new ethers.Interface(['function buyTokenAMAP(address token,uint256 funds,uint256 minAmount)']);
  const SAFE = new ethers.Interface(['function execTransaction(address to,uint256 value,bytes data,uint8 operation,uint256 safeTxGas,uint256 baseGas,uint256 gasPrice,address gasToken,address refundReceiver,bytes signatures)']);
  const BATCH = new ethers.Interface(['function execute(bytes32 mode, bytes executionData)']);
  const pad = a => ethers.zeroPadValue(a, 32);
  const log = (token, from, to, amount) => ({ address: token, topics: [TRANSFER, pad(from), pad(to)], data: ethers.toBeHex(amount, 32) });
  const hashOf = () => ethers.hexlify(crypto.randomBytes(32));
  const txs = new Map(); // hash -> { tx, receipt }
  const traces = new Map(); // hash -> callTracer's tree; none: the RPC can't trace it
  const failOnce = new Set(); // hashes whose next trace fails as a transient error would (a timeout, a 429)
  const mined = (hash, tx, logs, status = '0x1') => { txs.set(hash, { tx: { hash, value: '0x0', ...tx }, receipt: { transactionHash: hash, status, logs } }); return hash; };
  const evmChain = async (c, method, params) => {
    if (method === 'eth_getTransactionReceipt') return txs.get(params[0])?.receipt || null;
    if (method === 'eth_getTransactionByHash') return txs.get(params[0])?.tx || null;
    if (method === 'debug_traceTransaction') {
      if (failOnce.has(params[0])) { failOnce.delete(params[0]); throw Object.assign(new Error(`debug_traceTransaction on ${c}: every endpoint failed (timeout of 15000ms exceeded)`), { transient: true }); }
      if (traces.has(params[0])) return traces.get(params[0]);
      throw new Error('the method debug_traceTransaction does not exist');
    }
    throw new Error(`unexpected RPC ${method}`);
  };
  /** A call frame, as Geth's callTracer gives it (with logs). */
  const frame = (from, to, input, logs = [], calls = [], value = '0x0', extra = {}) => ({ type: 'CALL', from, to, input, value, logs, calls, ...extra });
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
  const feeRows = async hash => (await db.query('SELECT wallet, product FROM fee_txs WHERE tx_hash = $1 ORDER BY wallet', [hash.toLowerCase()])).rows;
  const ether = n => ethers.parseEther(String(n));
  const q = v => ethers.toQuantity(v);

  /* ───────────────────────────────────────────────────────────────────────────────────────────────────────────── */

  await t.test('RR2-A1 (High) a fee paid inside someone else\'s call nested in the wallet\'s own call counts for both: (a) four.meme\'s BNB refund hands control to a 7702 wallet that skipped its own fee step; one 0.5 BNB fee is credited to two accounts, with a tracing RPC', async () => {
    evm = evmChain;
    // The attacker's referrer R and two referred accounts: B (an EIP-7702 EOA delegated to the attacker's own code) and
    // A (a smart account the attacker controls). Both are the attacker's; R gets 30% of each credited fee in cash.
    const R = await ins(rand());
    const code = (await referrals.codeFor(R.id)).code;
    const B = await ins('0x' + 'b7'.repeat(20)); await referrals.attach(B, code);
    const A = await ins('0x' + 'a7'.repeat(20)); await referrals.attach(A, code);
    const MEME = '0x' + '4d'.repeat(20); // a four.meme coin a few BNB from graduating
    const Y = '0x' + '79'.repeat(20); // any token A holds

    // B's proposal: buy $30,000 of MEME with 50 BNB on four.meme's curve. As rules.js plans it: 49.5 BNB to the curve and
    // 0.5 BNB ($300) to the fee wallet as a separate 'fee' step after it. B never sends the 'fee' step.
    const funds = ether(49.5);
    const buyB = FOURMEME.encodeFunctionData('buyTokenAMAP', [MEME, funds, 1n]);
    const feeBnb = { pct: 1, asset: 'BNB', usd: 300, raw: String(ether(0.5)), min_raw: String(ether(0.5)), token: NATIVE, recipient: FEE };
    const idB = await proposal(B, { chain: 'bsc', token: MEME, base: 'BNB', fee: feeBnb, calls: [{ step: 'swap', to: TM, data: buyB, value: q(funds) }, { step: 'fee', to: FEE, data: '0x', value: q(ether(0.5)) }] });
    // A's proposal: sell Y for BNB through 0x; 0x's Settler pays the 0.5 BNB ($300) fee to the fee wallet inside the swap.
    const dA = swapData();
    const approveA = ERC20.encodeFunctionData('approve', [AH, 10n ** 24n]);
    const idA = await proposal(A, { chain: 'bsc', side: 'sell', token: Y, base: 'BNB', fee: { ...feeBnb, min_raw: String(ether(0.45)) }, calls: [{ step: 'approve', to: Y, data: approveA, value: '0x0' }, { step: 'swap', to: AH, data: dA, value: '0x0' }] });

    // One transaction, B's own: B -> TokenManager2.buyTokenAMAP{49.5 BNB}. The curve takes 3 BNB to graduate and refunds
    // 46.5 BNB to B (the refund RektBull's own MemeBudgets contract expects from four.meme). B's 7702 code, run by the
    // refund, has A run its own prepared sale, which pays the fee wallet 0.5 BNB. That is the only BNB the fee wallet gets.
    const EXEC = new ethers.Interface(['function run(address[] to, bytes[] data)']).encodeFunctionData('run', [[Y, AH], [approveA, dA]]);
    const logs = [log(MEME, TM, B.wallet, 10n ** 24n), log(Y, A.wallet, SETTLER, 10n ** 24n)];
    const T = mined(hashOf(), { from: B.wallet, to: TM, input: buyB, value: q(funds) }, logs);
    traces.set(T, frame(B.wallet, TM, buyB, [log(MEME, TM, B.wallet, 10n ** 24n)], [
      frame(TM, '0x' + '44'.repeat(20), '0x', [], [], q(ether(0.03))), // four.meme's own fee
      frame(TM, B.wallet, '0x', [], [ // the refund: B's own code runs
        frame(B.wallet, A.wallet, EXEC, [], [
          frame(A.wallet, Y, approveA),
          frame(A.wallet, AH, dA, [], [frame(AH, SETTLER, '0x', [log(Y, A.wallet, SETTLER, 10n ** 24n)], [
            frame(SETTLER, FEE, '0x', [], [], q(ether(0.5))), // the one fee payment
            frame(SETTLER, A.wallet, '0x', [], [], q(ether(49))),
          ])]),
        ]),
      ], q(ether(46.5))),
    ], q(funds)));
    const paidOnchain = (function sum(f) { return (f.type === 'CALL' && f.to === FEE ? BigInt(f.value) : 0n) + (f.calls || []).reduce((s, c) => s + sum(c), 0n); })(traces.get(T));
    assert.strictEqual(paidOnchain, ether(0.5), 'the fee wallet got 0.5 BNB in this transaction, once');

    await submit(B, idB, T);
    await submit(A, idA, T);
    await positions.tick();
    const sA = await row(idA); const sB = await row(idB);
    assert.deepStrictEqual([sA.status, Number(sA.fee_paid_usd)], ['confirmed', 300], 'A: its own fee');
    assert.deepStrictEqual([sB.status, Number(sB.fee_paid_usd)], ['confirmed', 300], 'B: credited A\'s fee as its own, without sending its fee step');
    assert.deepStrictEqual((await feeRows(T)).map(r => r.wallet), [A.wallet, B.wallet], 'one payment, two fee_txs rows (keyed per wallet)');
    // $300 paid once; $600 credited: 2 x (30% + 10%) = $240 of referral cash, 80% of the fee, plus Points on both.
    assert.strictEqual(await cash(R.id), 180);
    assert.strictEqual((await cash(A.id)) + (await cash(B.id)), 60);
  });

  await t.test('RR2-A1 (High) (b) a direct step\'s whole receipt counts as the wallet\'s: a sale\'s approve step, sent to the attacker\'s own token, runs a victim\'s Safe swap inside it; the attacker is credited the victim\'s fee without paying anything', async () => {
    evm = evmChain;
    // The attacker's token X: an ERC-20 whose approve() also executes a call stored in it (here: a victim's signed Safe
    // transaction, copied from the mempool or the Safe Transaction Service; anyone may execute it).
    const X = '0x' + 'ee'.repeat(19) + '01';
    const victimSafe = '0x' + '5a'.repeat(20);
    const v = await pair(victimSafe);
    const a = await pair(); // the attacker: a plain EOA
    const dV = swapData();
    const idV = await proposal(v.E, { calls: [{ step: 'approve', to: USDC, data: ERC20.encodeFunctionData('approve', [AH, 50000_000000n]), value: '0x0' }, { step: 'swap', to: AH, data: dV, value: '0x0' }] });
    const exec = SAFE.encodeFunctionData('execTransaction', [AH, 0, dV, 0, 0, 0, 0, ethers.ZeroAddress, ethers.ZeroAddress, ethers.hexlify(crypto.randomBytes(65))]);
    const victimLogs = [log(USDC, victimSafe, AH, 50000_000000n), log(USDC, SETTLER, FEE, 500_000000n), log(WETH, SETTLER, victimSafe, 10n ** 18n)];

    // The attacker's proposal: sell X for USDC (fee $500 planned). Its 'approve' step is X.approve(AllowanceHolder, ...).
    const approveX = ERC20.encodeFunctionData('approve', [AH, 10n ** 24n]);
    const attack = async ({ traced }) => {
      const dB = swapData();
      const idB = await proposal(a.E, { side: 'sell', token: X, fee: usdcFee({ min_raw: '450000000' }), calls: [{ step: 'approve', to: X, data: approveX, value: '0x0' }, { step: 'swap', to: AH, data: dB, value: '0x0' }] });
      // Step 'approve', sent by the attacker's own EOA exactly as prepared: inside it, X executes the victim's Safe swap.
      const T = mined(hashOf(), { from: a.E.wallet, to: X, input: approveX }, victimLogs);
      if (traced) traces.set(T, frame(a.E.wallet, X, approveX, [], [frame(X, victimSafe, exec, [], [frame(victimSafe, AH, dV, victimLogs)])]));
      // The "trade": the attacker's EOA moves 1 unit of X to itself, with the prepared swap's calldata appended (carried,
      // never run). Its trace isn't available (no tracing node, or one that failed on it: RR2-A2).
      const M = mined(hashOf(), { from: a.E.wallet, to: X, input: ERC20.encodeFunctionData('transfer', [a.E.wallet, 1n]) + dB.slice(2) }, [log(X, a.E.wallet, a.E.wallet, 1n)]);
      await submit(a.E, idB, M, { approve: T });
      return { idB, T };
    };

    // No tracing (the default, keyless set-up): the attacker is credited the victim's $500; the victim's own trade, which
    // really happened, fails to confirm (its exits, if any, are dropped), and its fee is credited to no one else.
    const one = await attack({ traced: false });
    await submit(v.E, idV, one.T);
    await positions.tick();
    const sB = await row(one.idB);
    assert.deepStrictEqual([sB.status, Number(sB.fee_paid_usd)], ['confirmed', 500], 'the attacker: $500 it never paid');
    assert.strictEqual(sB.fee_tx_hash, one.T.toLowerCase());
    const sV = await row(idV);
    assert.strictEqual(sV.status, 'failed');
    assert.match(sV.error, /isn't the trade RektBull prepared/);
    assert.strictEqual(await cash(a.R.id), 150);
    assert.strictEqual(await cash(a.E.id), 50);
    assert.strictEqual(await cash(v.R.id), 0);

    // With a tracing node, where only the attacker's own "trade" couldn't be traced: the victim's trade confirms with its
    // fee, and the attacker is credited the same $500 again (one payment, two fee_txs rows).
    const v2 = await pair('0x' + '5d'.repeat(20));
    const dV2 = swapData();
    const idV2 = await proposal(v2.E, { calls: [{ step: 'swap', to: AH, data: dV2, value: '0x0' }] });
    const exec2 = SAFE.encodeFunctionData('execTransaction', [AH, 0, dV2, 0, 0, 0, 0, ethers.ZeroAddress, ethers.ZeroAddress, ethers.hexlify(crypto.randomBytes(65))]);
    const logs2 = [log(USDC, v2.E.wallet, AH, 50000_000000n), log(USDC, SETTLER, FEE, 500_000000n), log(WETH, SETTLER, v2.E.wallet, 10n ** 18n)];
    const dB2 = swapData();
    const idB2 = await proposal(a.E, { side: 'sell', token: X, fee: usdcFee({ min_raw: '450000000' }), calls: [{ step: 'approve', to: X, data: approveX, value: '0x0' }, { step: 'swap', to: AH, data: dB2, value: '0x0' }] });
    const T2 = mined(hashOf(), { from: a.E.wallet, to: X, input: approveX }, logs2);
    traces.set(T2, frame(a.E.wallet, X, approveX, [], [frame(X, v2.E.wallet, exec2, [], [frame(v2.E.wallet, AH, dV2, logs2)])]));
    const M2in = ERC20.encodeFunctionData('transfer', [a.E.wallet, 1n]) + dB2.slice(2);
    const M2 = mined(hashOf(), { from: a.E.wallet, to: X, input: M2in }, [log(X, a.E.wallet, a.E.wallet, 1n)]);
    traces.set(M2, frame(a.E.wallet, X, M2in, [log(X, a.E.wallet, a.E.wallet, 1n)])); // traced, it is plainly no swap...
    failOnce.add(M2); // ...but its trace fails once (a timeout, or made too big to serve): RR2-A2 turns that into the calldata-only fallback
    await submit(a.E, idB2, M2, { approve: T2 });
    await submit(v2.E, idV2, T2);
    await positions.tick();
    assert.deepStrictEqual([(await row(idV2)).status, Number((await row(idV2)).fee_paid_usd)], ['confirmed', 500], 'the victim: its own fee');
    assert.deepStrictEqual([(await row(idB2)).status, Number((await row(idB2)).fee_paid_usd)], ['confirmed', 500], 'the attacker: the same fee again');
    assert.deepStrictEqual((await feeRows(T2)).map(r => r.wallet).sort(), [a.E.wallet, v2.E.wallet].sort());
    assert.strictEqual(await cash(a.R.id), 300, 'two victims\' fees credited to the attacker\'s referrer');

    // Even when the attacker's own sale is traced and really runs (paying the least it can, $450 at its minimum), the
    // receipt of its approve step tops it up to the plan's $500 with a victim's fee paid inside it.
    const v3 = await pair('0x' + '5e'.repeat(19) + '03');
    const dV3 = swapData();
    const idV3 = await proposal(v3.E, { calls: [{ step: 'swap', to: AH, data: dV3, value: '0x0' }] });
    const exec3 = SAFE.encodeFunctionData('execTransaction', [AH, 0, dV3, 0, 0, 0, 0, ethers.ZeroAddress, ethers.ZeroAddress, ethers.hexlify(crypto.randomBytes(65))]);
    const logs3 = [log(USDC, v3.E.wallet, AH, 50000_000000n), log(USDC, SETTLER, FEE, 500_000000n), log(WETH, SETTLER, v3.E.wallet, 10n ** 18n)];
    const dB3 = swapData();
    const idB3 = await proposal(a.E, { side: 'sell', token: X, fee: usdcFee({ min_raw: '450000000' }), calls: [{ step: 'approve', to: X, data: approveX, value: '0x0' }, { step: 'swap', to: AH, data: dB3, value: '0x0' }] });
    const T3 = mined(hashOf(), { from: a.E.wallet, to: X, input: approveX }, logs3);
    traces.set(T3, frame(a.E.wallet, X, approveX, [], [frame(X, v3.E.wallet, exec3, [], [frame(v3.E.wallet, AH, dV3, logs3)])]));
    const M3 = mined(hashOf(), { from: a.E.wallet, to: AH, input: dB3 }, [log(X, a.E.wallet, SETTLER, 10n ** 24n), log(USDC, SETTLER, FEE, 450_000000n), log(USDC, SETTLER, a.E.wallet, 44550_000000n)]);
    await submit(a.E, idB3, M3, { approve: T3 });
    await submit(v3.E, idV3, T3);
    await positions.tick();
    assert.strictEqual(Number((await row(idV3)).fee_paid_usd), 500);
    assert.strictEqual(Number((await row(idB3)).fee_paid_usd), 500, 'paid $450, credited $500 (capped at the plan; the rest is the victim\'s)');
  });

  await t.test('RR2-A2 (Medium) a trace that fails once (a timeout, a rate limit, a lagging node) is taken as "this RPC can\'t trace": an honest smart wallet\'s trade confirms with no fee and a LI.FI swap is marked delivered with no credit, for good', async () => {
    evm = evmChain;
    // A Coinbase Smart Wallet trade (ERC-4337) that paid its $500 fee, on a set-up whose RPC does trace.
    const u = await pair('0x' + 'c5'.repeat(20));
    const d = swapData();
    const id = await proposal(u.E, { calls: [{ step: 'approve', to: USDC, data: ERC20.encodeFunctionData('approve', [AH, 50000_000000n]), value: '0x0' }, { step: 'swap', to: AH, data: d, value: '0x0' }] });
    const CSW = new ethers.Interface(['function executeBatch((address target,uint256 value,bytes data)[] calls)']);
    const EP = new ethers.Interface(['function handleOps((address sender,uint256 nonce,bytes initCode,bytes callData,bytes32 accountGasLimits,uint256 preVerificationGas,bytes32 gasFees,bytes paymasterAndData,bytes signature)[] ops, address beneficiary)']);
    const ENTRY = '0x0000000071727de22e5e9d8baf0edac6f37da032';
    const callData = CSW.encodeFunctionData('executeBatch', [[[USDC, 0, ERC20.encodeFunctionData('approve', [AH, 50000_000000n])], [AH, 0, d]]]);
    const input = EP.encodeFunctionData('handleOps', [[[u.E.wallet, 0, '0x', callData, ethers.ZeroHash, 0, ethers.ZeroHash, '0x', '0x' + '11'.repeat(65)]], '0x' + 'b0'.repeat(20)]);
    const logs = [log(USDC, u.E.wallet, AH, 50000_000000n), log(USDC, SETTLER, FEE, 500_000000n), log(WETH, SETTLER, u.E.wallet, 10n ** 18n)];
    const h = mined(hashOf(), { from: '0x' + 'b0'.repeat(20), to: ENTRY, input }, logs);
    traces.set(h, frame('0x' + 'b0'.repeat(20), ENTRY, input, [], [frame(ENTRY, u.E.wallet, callData, [], [frame(u.E.wallet, USDC, ERC20.encodeFunctionData('approve', [AH, 50000_000000n])), frame(u.E.wallet, AH, d, logs)])]));
    failOnce.add(h); // the first trace times out; the next would succeed
    await submit(u.E, id, h);
    await positions.tick();
    assert.deepStrictEqual([(await row(id)).status, Number((await row(id)).fee_paid_usd)], ['confirmed', 0], 'confirmed on calldata alone, its $500 fee not counted');
    assert.ok(traces.has(h) && !failOnce.has(h), 'the node would trace it now');
    await positions.tick();
    assert.strictEqual(Number((await row(id)).fee_paid_usd), 0, 'and it is never looked at again');
    assert.strictEqual(await cash(u.R.id), 0, 'the referrer lost $150 of a fee that was paid');

    // A LI.FI swap from a MetaMask 7702 batch (approve + the quoted call), delivered; the trace fails once.
    const s = await pair();
    const S = s.E.wallet;
    const quoted = '0x' + 'ab'.repeat(4) + crypto.randomBytes(200).toString('hex');
    const sw = (await db.query(
      `INSERT INTO crosschain_swaps (account_id, provider, why, from_chain, to_chain, from_token, to_token, sender, recipient, amount_in, amount_in_usd, expected_out, min_out,
         fee_bps, fee_amount, fee_token, fee_chain, fee_usd, calls, checks)
       VALUES ($1, 'lifi', 'test', 'base', 'arbitrum', $2, $3, $4, $4, '100000000000', 100000, '99000000000', '98000000000', 50, '500000000', $2, 'base', 500, $5, '[]') RETURNING *`,
      [s.E.id, USDC, crosschain.CHAINS.arbitrum.tokens.USDC[0], S, JSON.stringify({ calls: [{ step: 'approve', to: USDC, data: '0x095ea7b3', value: '0x0' }, { step: 'swap', to: crosschain.LIFI_DIAMOND, data: quoted, value: '0x0' }] })],
    )).rows[0];
    const calls = ethers.AbiCoder.defaultAbiCoder().encode(['(address,uint256,bytes)[]'], [[[USDC, 0, '0x095ea7b3'], [crosschain.LIFI_DIAMOND, 0, quoted]]]);
    const bIn = BATCH.encodeFunctionData('execute', [ethers.ZeroHash, calls]);
    const bLogs = [log(USDC, S, crosschain.LIFI_DIAMOND, 100000_000000n), log(USDC, crosschain.LIFI_DIAMOND, FEE, 500_000000n)];
    const b = mined(hashOf(), { from: S, to: S, input: bIn }, bLogs);
    traces.set(b, frame(S, S, bIn, [], [frame(S, USDC, '0x095ea7b3'), frame(S, crosschain.LIFI_DIAMOND, quoted, bLogs)]));
    failOnce.add(b);
    lifi.setTransport(async () => ({ status: 'DONE', substatus: 'COMPLETED', fromAddress: S, toAddress: S, sending: { txHash: b, amount: '100000000000', token: { address: USDC } }, receiving: { txHash: hashOf() }, metadata: { integrator: 'rektbull' } }));
    await crosschain.submitted({ id: s.E.id, wallet: S }, sw.id, b);
    const got = await crosschain.get({ id: s.E.id, wallet: S }, sw.id);
    assert.strictEqual(got.status, 'success');
    assert.match(got.status_detail, /no Points or referral cash: the swap RektBull quoted couldn't be found in it/);
    await db.query('UPDATE crosschain_swaps SET checked_at = NULL WHERE id = $1', [sw.id]);
    await crosschain.get({ id: s.E.id, wallet: S }, sw.id);
    assert.strictEqual(await cash(s.R.id), 0, 'final: a success is never re-checked');
  });

  await t.test('RR2-A3 (Low) one wallet, two products in one batch, both really paid: the second fee is dropped (fee_txs is one row per wallet per transaction); two swaps that both succeeded in one transaction: the second is marked failed', async () => {
    evm = evmChain;
    // One MetaMask 7702 batch: a Trade desk buy ($500 fee, paid by 0x) and the quoted LI.FI call ($500 fee, paid by LI.FI's
    // FeeForwarder): $1,000 reaches the fee wallet. Only $500 is ever counted.
    const p = await pair();
    const W = p.E.wallet;
    const d = swapData();
    const id = await proposal(p.E, { calls: [{ step: 'swap', to: AH, data: d, value: '0x0' }] });
    const quoted = '0x' + 'ab'.repeat(4) + crypto.randomBytes(200).toString('hex');
    const sw = (await db.query(
      `INSERT INTO crosschain_swaps (account_id, provider, why, from_chain, to_chain, from_token, to_token, sender, recipient, amount_in, amount_in_usd, expected_out, min_out,
         fee_bps, fee_amount, fee_token, fee_chain, fee_usd, calls, checks)
       VALUES ($1, 'lifi', 'test', 'base', 'arbitrum', $2, $3, $4, $4, '100000000000', 100000, '99000000000', '98000000000', 50, '500000000', $2, 'base', 500, $5, '[]') RETURNING *`,
      [p.E.id, USDC, crosschain.CHAINS.arbitrum.tokens.USDC[0], W, JSON.stringify({ calls: [{ step: 'swap', to: crosschain.LIFI_DIAMOND, data: quoted, value: '0x0' }] })],
    )).rows[0];
    const calls = ethers.AbiCoder.defaultAbiCoder().encode(['(address,uint256,bytes)[]'], [[[AH, 0, d], [crosschain.LIFI_DIAMOND, 0, quoted]]]);
    const bIn = BATCH.encodeFunctionData('execute', [ethers.ZeroHash, calls]);
    const tLogs = [log(USDC, W, AH, 50000_000000n), log(USDC, SETTLER, FEE, 500_000000n), log(WETH, SETTLER, W, 10n ** 18n)];
    const lLogs = [log(USDC, W, crosschain.LIFI_DIAMOND, 100000_000000n), log(USDC, crosschain.LIFI_DIAMOND, FEE, 500_000000n)];
    const b = mined(hashOf(), { from: W, to: W, input: bIn }, [...tLogs, ...lLogs]);
    traces.set(b, frame(W, W, bIn, [], [frame(W, AH, d, tLogs), frame(W, crosschain.LIFI_DIAMOND, quoted, lLogs)]));
    await submit(p.E, id, b);
    await positions.tick();
    assert.strictEqual(Number((await row(id)).fee_paid_usd), 500);
    lifi.setTransport(async () => ({ status: 'DONE', substatus: 'COMPLETED', fromAddress: W, toAddress: W, sending: { txHash: b, amount: '100000000000', token: { address: USDC } }, receiving: { txHash: hashOf() }, metadata: { integrator: 'rektbull' } }));
    await crosschain.submitted({ id: p.E.id, wallet: W }, sw.id, b);
    const got = await crosschain.get({ id: p.E.id, wallet: W }, sw.id);
    assert.strictEqual(got.status, 'success');
    assert.strictEqual((await db.query('SELECT fee_counted FROM crosschain_swaps WHERE id = $1', [sw.id])).rows[0].fee_counted, false, 'its own $500, really paid, never counted');
    assert.strictEqual(await cash(p.R.id), 150, '$1,000 paid, $500 credited');

    // Two Relay requests deposited in one transaction (one batch): both delivered, the second shown as failed.
    const r = await pair();
    const make = async rid => (await db.query(
      `INSERT INTO crosschain_swaps (account_id, provider, why, from_chain, to_chain, from_token, to_token, sender, recipient, amount_in, amount_in_usd, expected_out, min_out,
         fee_bps, fee_amount, fee_token, fee_chain, fee_usd, request_id, calls, checks)
       VALUES ($1, 'relay', 'test', 'base', 'arbitrum', $2, $3, $4, $4, '100000000000', 100000, '99000000000', '98000000000', 50, '500000000', $2, 'base', 500, $5, '[]', '[]') RETURNING *`,
      [r.E.id, USDC, crosschain.CHAINS.arbitrum.tokens.USDC[0], r.E.wallet, rid],
    )).rows[0];
    const r1 = await make('0x' + '01'.repeat(32)); const r2 = await make('0x' + '02'.repeat(32));
    const D = hashOf(); // the one transaction that deposited for both requests
    relay.setTransport(async () => ({ status: 'success', inTxHashes: [D], txHashes: [hashOf()] }));
    await crosschain.submitted({ id: r.E.id, wallet: r.E.wallet }, r1.id, D);
    await crosschain.submitted({ id: r.E.id, wallet: r.E.wallet }, r2.id, D); // accepted: the hash is held only on success
    assert.strictEqual((await crosschain.get({ id: r.E.id, wallet: r.E.wallet }, r1.id)).status, 'success');
    const s2 = await crosschain.get({ id: r.E.id, wallet: r.E.wallet }, r2.id);
    assert.strictEqual(s2.status, 'failed', 'Relay says delivered; shown as failed');
    assert.match(s2.status_detail, /already recorded for another swap/);
    assert.strictEqual(await cash(r.R.id), 150, 'one of the two Relay fees credited');
  });

  await t.test('RR2-A4 (Info) the calldata-only fallback lets a "trade" that never ran set a position\'s size from a self-transfer (exits and the Trade desk\'s positions read it)', async () => {
    evm = evmChain;
    const p = await pair();
    const W = p.E.wallet;
    const d = swapData();
    const id = await proposal(p.E, { calls: [{ step: 'swap', to: AH, data: d, value: '0x0' }] });
    // A WETH self-transfer of 1,000 WETH (the wallet's own, or flash-borrowed), the swap's calldata appended, never run.
    const M = mined(hashOf(), { from: W, to: WETH, input: ERC20.encodeFunctionData('transfer', [W, ether(1000)]) + d.slice(2) }, [log(WETH, W, W, ether(1000))]);
    await submit(p.E, id, M);
    await positions.tick();
    assert.strictEqual((await row(id)).status, 'confirmed');
    const [pos] = await positions.list(p.E.id);
    assert.deepStrictEqual([pos.amount_raw, pos.cost_usd], [String(ether(1000)), 50000], 'a 1,000 WETH position at a $50,000 cost, from a trade that never happened');
  });

  await t.test('RR2-A5 (Info) migration 060 was edited after it was first committed (a62dc36): a database that applied the first version has no fee_txs (and keeps the old one-per-transaction index): every fee-bearing Trade desk confirmation throws and stays "submitted", and a cross-chain swap is marked delivered but never credited', async () => {
    evm = evmChain;
    // A database migrated at a62dc36: schema_migrations lists 060, so the new 060 never runs there.
    try {
      // (Its old trade_proposals_confirmed_tx, one per transaction, stays too: not rebuilt here, as this database already
      // holds two trades confirmed from one ERC-4337 bundle, which that index forbids.)
      await db.query('DROP TABLE fee_txs');
      const p = await pair();
      const d = swapData();
      const id = await proposal(p.E, { calls: [{ step: 'swap', to: AH, data: d, value: '0x0' }] });
      const h = mined(hashOf(), { from: p.E.wallet, to: AH, input: d }, [log(USDC, SETTLER, FEE, 500_000000n), log(WETH, SETTLER, p.E.wallet, 10n ** 18n)]);
      await submit(p.E, id, h);
      await positions.tick();
      await positions.tick();
      assert.strictEqual((await row(id)).status, 'submitted', 'an honest, fee-paying trade never confirms');
      // A cross-chain swap's credit throws the same way (refresh rejects).
      const s = await pair();
      const quoted = '0x' + crypto.randomBytes(120).toString('hex');
      const sw = (await db.query(
        `INSERT INTO crosschain_swaps (account_id, provider, why, from_chain, to_chain, from_token, to_token, sender, recipient, amount_in, amount_in_usd, expected_out, min_out,
           fee_bps, fee_amount, fee_token, fee_chain, fee_usd, calls, checks)
         VALUES ($1, 'lifi', 'test', 'base', 'arbitrum', $2, $3, $4, $4, '100000000000', 100000, '99000000000', '98000000000', 50, '500000000', $2, 'base', 500, $5, '[]') RETURNING *`,
        [s.E.id, USDC, crosschain.CHAINS.arbitrum.tokens.USDC[0], s.E.wallet, JSON.stringify({ calls: [{ step: 'swap', to: crosschain.LIFI_DIAMOND, data: quoted, value: '0x0' }] })],
      )).rows[0];
      const lh = mined(hashOf(), { from: s.E.wallet, to: crosschain.LIFI_DIAMOND, input: quoted }, []);
      lifi.setTransport(async () => ({ status: 'DONE', substatus: 'COMPLETED', fromAddress: s.E.wallet, toAddress: s.E.wallet, sending: { txHash: lh, amount: '100000000000', token: { address: USDC } }, receiving: { txHash: hashOf() }, metadata: { integrator: 'rektbull' } }));
      await crosschain.submitted({ id: s.E.id, wallet: s.E.wallet }, sw.id, lh);
      await assert.rejects(crosschain.get({ id: s.E.id, wallet: s.E.wallet }, sw.id), /fee_txs/);
      const after = (await db.query('SELECT status, fee_counted FROM crosschain_swaps WHERE id = $1', [sw.id])).rows[0];
      assert.deepStrictEqual([after.status, after.fee_counted], ['success', false], 'marked delivered first, so never credited, never re-checked');
      assert.strictEqual(await cash(s.R.id), 0);
    } finally {
      // Put the current schema back for the tests after this one.
      await db.query('CREATE TABLE IF NOT EXISTS fee_txs (chain TEXT NOT NULL, tx_hash TEXT NOT NULL, wallet TEXT NOT NULL, product TEXT NOT NULL, ref TEXT NOT NULL, fee_usd NUMERIC(20, 2), created_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (chain, tx_hash, wallet))');
      await db.query(`UPDATE trade_proposals SET status = 'cancelled' WHERE status = 'submitted'`);
    }
  });

  await t.test('RR2-A6 (Low) RR-A5\'s fix holds only while Relay lists the deposit: a Relay success without inTxHashes keeps whatever hash was reported, so a victim\'s LI.FI hash reported first for the attacker\'s Relay swap makes the victim\'s delivered swap "failed", uncredited', async () => {
    evm = evmChain;
    const victim = await pair();
    const attacker = await pair();
    const quoted = '0x' + crypto.randomBytes(120).toString('hex');
    const theirs = (await db.query(
      `INSERT INTO crosschain_swaps (account_id, provider, why, from_chain, to_chain, from_token, to_token, sender, recipient, amount_in, amount_in_usd, expected_out, min_out,
         fee_bps, fee_amount, fee_token, fee_chain, fee_usd, calls, checks)
       VALUES ($1, 'lifi', 'test', 'base', 'arbitrum', $2, $3, $4, $4, '100000000000', 100000, '99000000000', '98000000000', 50, '500000000', $2, 'base', 500, $5, '[]') RETURNING *`,
      [victim.E.id, USDC, crosschain.CHAINS.arbitrum.tokens.USDC[0], victim.E.wallet, JSON.stringify({ calls: [{ step: 'swap', to: crosschain.LIFI_DIAMOND, data: quoted, value: '0x0' }] })],
    )).rows[0];
    const mine = (await db.query(
      `INSERT INTO crosschain_swaps (account_id, provider, why, from_chain, to_chain, from_token, to_token, sender, recipient, amount_in, amount_in_usd, expected_out, min_out,
         fee_bps, fee_amount, fee_token, fee_chain, fee_usd, request_id, calls, checks)
       VALUES ($1, 'relay', 'test', 'base', 'arbitrum', $2, $3, $4, $4, '1000000', 1, '990000', '980000', 50, '5000', $2, 'base', 0.01, $5, '[]', '[]') RETURNING *`,
      [attacker.E.id, USDC, crosschain.CHAINS.arbitrum.tokens.USDC[0], attacker.E.wallet, '0x' + 'ad'.repeat(32)],
    )).rows[0];
    // The victim's LI.FI transaction is in the mempool; the attacker reports its hash for their own $1 Relay swap.
    const H = mined(hashOf(), { from: victim.E.wallet, to: crosschain.LIFI_DIAMOND, input: quoted }, []);
    relay.setTransport(async () => ({ status: 'success', txHashes: [hashOf()] })); // no inTxHashes in Relay's answer
    await crosschain.submitted({ id: attacker.E.id, wallet: attacker.E.wallet }, mine.id, H);
    const done = await crosschain.get({ id: attacker.E.id, wallet: attacker.E.wallet }, mine.id);
    assert.deepStrictEqual([done.status, done.tx_hash], ['success', H.toLowerCase()], 'the attacker\'s swap now holds the victim\'s hash');
    lifi.setTransport(async () => ({ status: 'DONE', substatus: 'COMPLETED', fromAddress: victim.E.wallet, toAddress: victim.E.wallet, sending: { txHash: H, amount: '100000000000', token: { address: USDC } }, receiving: { txHash: hashOf() }, metadata: { integrator: 'rektbull' } }));
    await crosschain.submitted({ id: victim.E.id, wallet: victim.E.wallet }, theirs.id, H);
    const s = await crosschain.get({ id: victim.E.id, wallet: victim.E.wallet }, theirs.id);
    assert.strictEqual(s.status, 'failed', 'delivered, shown as failed');
    assert.strictEqual(await cash(victim.R.id), 0, 'its $500 fee, really paid, never credited');
  });

  /* ── variants that held ─────────────────────────────────────────────────────────────────────────────────────── */

  await t.test('(held) findCall: only a completed CALL frame from the wallet with exactly the call\'s calldata and value; nothing under a reverted frame; no DELEGATECALL, CALLCODE, STATICCALL or CREATE; logs of a reverted child don\'t count', () => {
    const W = '0x' + '77'.repeat(20);
    const d = swapData();
    const call = { to: AH, data: d, value: '0x0' };
    const fee = [log(USDC, SETTLER, FEE, 500_000000n)];
    const root = calls => frame('0x' + 'b0'.repeat(20), W, '0x', [], calls);
    for (const type of ['DELEGATECALL', 'CALLCODE', 'STATICCALL', 'CREATE', 'CREATE2']) {
      assert.strictEqual(proof.findCall(root([frame(W, AH, d, fee, [], '0x0', { type })]), call, W), null, type);
    }
    // A completed call whose parent reverted (the wallet's batch caught it, the transaction succeeded): its effects are gone.
    assert.strictEqual(proof.findCall(root([frame(W, W, '0x', [], [frame(W, AH, d, fee)], '0x0', { error: 'execution reverted' })]), call, W), null);
    assert.strictEqual(proof.findCall(root([frame(W, W, '0x', [], [frame(W, AH, d, fee)], '0x0', { revertReason: 'nope' })]), call, W), null);
    // Another value, extra calldata, someone else as the caller: not the call.
    assert.strictEqual(proof.findCall(root([frame(W, AH, d, fee, [], '0x1')]), call, W), null);
    assert.strictEqual(proof.findCall(root([frame(W, AH, d + '00', fee)]), call, W), null);
    assert.strictEqual(proof.findCall(root([frame('0x' + '78'.repeat(20), AH, d, fee)]), call, W), null);
    // Found: only what completed inside it counts; a fee "paid" in a reverted child (and its subtree) doesn't.
    const f = proof.findCall(root([frame(W, AH, d, [], [frame(AH, SETTLER, '0x', [], [frame(SETTLER, USDC, '0x', fee, [], '0x0', { error: 'execution reverted' }), frame(SETTLER, FEE, '0x', [], [], q(ether(1)), { error: 'out of gas' })])])]), call, W);
    assert.ok(f);
    assert.strictEqual(proof.paidIn(f, { token: USDC, recipient: FEE }), 0n);
    assert.strictEqual(proof.paidIn(f, { token: NATIVE, recipient: FEE }), 0n);
    // A DELEGATECALL "to" the fee wallet moves no value.
    assert.strictEqual(proof.paidIn(frame(W, AH, d, [], [frame(AH, FEE, '0x', [], [], q(ether(1)), { type: 'DELEGATECALL' })]), { token: NATIVE, recipient: FEE }), 0n);
  });

  await t.test('(held) one wallet nesting its own fee step inside its swap counts the fee twice but is capped at the plan; a LI.FI call that reverted inside a batch that succeeded earns nothing', async () => {
    evm = evmChain;
    const p = await pair('0x' + 'd7'.repeat(20));
    const W = p.E.wallet;
    const MEME = '0x' + '4e'.repeat(20);
    const funds = ether(9.9);
    const buy = FOURMEME.encodeFunctionData('buyTokenAMAP', [MEME, funds, 1n]);
    const fee = { pct: 1, asset: 'BNB', usd: 60, raw: String(ether(0.1)), min_raw: String(ether(0.1)), token: NATIVE, recipient: FEE };
    const id = await proposal(p.E, { chain: 'bsc', token: MEME, base: 'BNB', fee, calls: [{ step: 'swap', to: TM, data: buy, value: q(funds) }, { step: 'fee', to: FEE, data: '0x', value: q(ether(0.1)) }] });
    // The refund runs the wallet's own fee step inside its swap: 0.1 BNB paid once, seen by both calls.
    const T = mined(hashOf(), { from: W, to: TM, input: buy, value: q(funds) }, [log(MEME, TM, W, 10n ** 24n)]);
    traces.set(T, frame(W, TM, buy, [log(MEME, TM, W, 10n ** 24n)], [frame(TM, W, '0x', [], [frame(W, FEE, '0x', [], [], q(ether(0.1)))], q(ether(1)))], q(funds)));
    await submit(p.E, id, T);
    await positions.tick();
    assert.strictEqual(Number((await row(id)).fee_paid_usd), 60, 'never more than the plan');

    // LI.FI: the quoted call reverted inside a batch the wallet's code caught; the transaction succeeded.
    const s = await pair();
    const S = s.E.wallet;
    const quoted = '0x' + 'ab'.repeat(4) + crypto.randomBytes(200).toString('hex');
    const sw = (await db.query(
      `INSERT INTO crosschain_swaps (account_id, provider, why, from_chain, to_chain, from_token, to_token, sender, recipient, amount_in, amount_in_usd, expected_out, min_out,
         fee_bps, fee_amount, fee_token, fee_chain, fee_usd, calls, checks)
       VALUES ($1, 'lifi', 'test', 'base', 'arbitrum', $2, $3, $4, $4, '100000000000', 100000, '99000000000', '98000000000', 50, '500000000', $2, 'base', 500, $5, '[]') RETURNING *`,
      [s.E.id, USDC, crosschain.CHAINS.arbitrum.tokens.USDC[0], S, JSON.stringify({ calls: [{ step: 'swap', to: crosschain.LIFI_DIAMOND, data: quoted, value: '0x0' }] })],
    )).rows[0];
    const bIn = BATCH.encodeFunctionData('execute', [ethers.ZeroHash, ethers.AbiCoder.defaultAbiCoder().encode(['(address,uint256,bytes)[]'], [[[crosschain.LIFI_DIAMOND, 0, quoted]]])]);
    const b = mined(hashOf(), { from: S, to: S, input: bIn }, []);
    traces.set(b, frame(S, S, bIn, [], [frame(S, crosschain.LIFI_DIAMOND, quoted, [], [], '0x0', { error: 'execution reverted' })]));
    lifi.setTransport(async () => ({ status: 'DONE', substatus: 'COMPLETED', fromAddress: S, toAddress: S, sending: { txHash: b, amount: '100000000000', token: { address: USDC } }, receiving: { txHash: hashOf() }, metadata: { integrator: 'rektbull' } }));
    await crosschain.submitted({ id: s.E.id, wallet: S }, sw.id, b);
    const got = await crosschain.get({ id: s.E.id, wallet: S }, sw.id);
    assert.match(got.status_detail, /your wallet didn't send the swap RektBull quoted/);
    assert.strictEqual(await cash(s.R.id), 0);
  });

  await t.test('(held) honest flows with a tracing RPC: a four.meme BNB buy as a 7702 batch (fee step and exit approval in it); a Virtuals sale sent one by one, its fee in the 0x leg after the confirming step; without tracing, an EOA\'s four.meme fee step still counts', async () => {
    evm = evmChain;
    const p = await pair('0x' + 'e7'.repeat(20));
    const W = p.E.wallet;
    const MEME = '0x' + '4f'.repeat(20);
    const funds = ether(9.9);
    const buy = FOURMEME.encodeFunctionData('buyTokenAMAP', [MEME, funds, 1n]);
    const fee = { pct: 1, asset: 'BNB', usd: 60, raw: String(ether(0.1)), min_raw: String(ether(0.1)), token: NATIVE, recipient: FEE };
    const exitApprove = ERC20.encodeFunctionData('approve', ['0x' + '33'.repeat(20), 10n ** 24n]);
    const list = [{ step: 'swap', to: TM, data: buy, value: q(funds) }, { step: 'fee', to: FEE, data: '0x', value: q(ether(0.1)) }, { step: 'exit_approve', to: MEME, data: exitApprove, value: '0x0' }];
    const id = await proposal(p.E, { chain: 'bsc', token: MEME, base: 'BNB', fee, calls: list });
    const calls = ethers.AbiCoder.defaultAbiCoder().encode(['(address,uint256,bytes)[]'], [list.map(c => [c.to, BigInt(c.value), c.data])]);
    const bIn = BATCH.encodeFunctionData('execute', [ethers.ZeroHash, calls]);
    const b = mined(hashOf(), { from: W, to: W, input: bIn }, [log(MEME, TM, W, 10n ** 24n)]);
    traces.set(b, frame(W, W, bIn, [], [frame(W, TM, buy, [log(MEME, TM, W, 10n ** 24n)], [], q(funds)), frame(W, FEE, '0x', [], [], q(ether(0.1))), frame(W, MEME, exitApprove)]));
    await submit(p.E, id, b);
    await positions.tick();
    assert.deepStrictEqual([(await row(id)).status, Number((await row(id)).fee_paid_usd)], ['confirmed', 60]);

    // Virtuals sale, one by one: approve, sell on the curve (confirms), approve VIRTUAL, the 0x leg (pays the fee).
    const e = await pair();
    const E = e.E.wallet;
    const AGENT = '0x' + 'a9'.repeat(20); const VIRTUAL = '0x0b3e328455c4059eeb9e3f84b5543f74e24e7e1b'; const BONDING = '0x' + 'bd'.repeat(20);
    const leg = swapData(); const sell = '0x4189a68e' + crypto.randomBytes(128).toString('hex');
    const ap1 = ERC20.encodeFunctionData('approve', ['0x' + 'f1'.repeat(20), 10n ** 24n]); const ap2 = ERC20.encodeFunctionData('approve', [AH, 10n ** 20n]);
    const id2 = await proposal(e.E, { side: 'sell', token: AGENT, calls: [{ step: 'approve', to: AGENT, data: ap1, value: '0x0' }, { step: 'swap', to: BONDING, data: sell, value: '0x0' }, { step: 'approve', to: VIRTUAL, data: ap2, value: '0x0' }, { step: 'from_virtual', to: AH, data: leg, value: '0x0' }] });
    const h1 = mined(hashOf(), { from: E, to: AGENT, input: ap1 }, []);
    const h2 = mined(hashOf(), { from: E, to: BONDING, input: sell }, [log(AGENT, E, BONDING, 10n ** 24n), log(VIRTUAL, BONDING, E, 10n ** 20n)]);
    mined(hashOf(), { from: E, to: VIRTUAL, input: ap2 }, []);
    const h4 = mined(hashOf(), { from: E, to: AH, input: leg }, [log(VIRTUAL, E, SETTLER, 10n ** 20n), log(USDC, SETTLER, FEE, 500_000000n), log(USDC, SETTLER, E, 49500_000000n)]);
    await submit(e.E, id2, h2, { approve: h1, swap: h2, from_virtual: h4 }); // as the page builds sentSteps: the first 'approve'
    await positions.tick();
    assert.deepStrictEqual([(await row(id2)).status, Number((await row(id2)).fee_paid_usd)], ['confirmed', 500]);

    // No tracing at all, an EOA one by one: the buy, then its fee step.
    const o = await pair();
    const O = o.E.wallet;
    const buy3 = FOURMEME.encodeFunctionData('buyTokenAMAP', [MEME, funds, 2n]);
    const id3 = await proposal(o.E, { chain: 'bsc', token: MEME, base: 'BNB', fee, calls: [{ step: 'swap', to: TM, data: buy3, value: q(funds) }, { step: 'fee', to: FEE, data: '0x', value: q(ether(0.1)) }] });
    const m3 = mined(hashOf(), { from: O, to: TM, input: buy3, value: q(funds) }, [log(MEME, TM, O, 10n ** 24n)]);
    const f3 = mined(hashOf(), { from: O, to: FEE, input: '0x', value: q(ether(0.1)) }, []);
    await submit(o.E, id3, m3, { swap: m3, fee: f3 });
    await positions.tick();
    assert.deepStrictEqual([(await row(id3)).status, Number((await row(id3)).fee_paid_usd)], ['confirmed', 60]);
  });

  await t.test('(held) keys: one Relay request is credited once, whichever row or hash reports it; an EVM hash or wallet in capitals is the same fee_txs row, across products', async () => {
    evm = evmChain;
    const r = await pair();
    const make = async rid => (await db.query(
      `INSERT INTO crosschain_swaps (account_id, provider, why, from_chain, to_chain, from_token, to_token, sender, recipient, amount_in, amount_in_usd, expected_out, min_out,
         fee_bps, fee_amount, fee_token, fee_chain, fee_usd, request_id, calls, checks)
       VALUES ($1, 'relay', 'test', 'base', 'arbitrum', $2, $3, $4, $4, '100000000000', 100000, '99000000000', '98000000000', 50, '500000000', $2, 'base', 500, $5, '[]', '[]') RETURNING *`,
      [r.E.id, USDC, crosschain.CHAINS.arbitrum.tokens.USDC[0], r.E.wallet, rid],
    )).rows[0];
    const rid = '0x' + 'cc'.repeat(32);
    const one = await make(rid); const two = await make(rid.toUpperCase().replace('0X', '0x'));
    relay.setTransport(async () => ({ status: 'success', inTxHashes: [hashOf()], txHashes: [hashOf()] }));
    await crosschain.submitted({ id: r.E.id, wallet: r.E.wallet }, one.id, hashOf());
    await crosschain.submitted({ id: r.E.id, wallet: r.E.wallet }, two.id, hashOf());
    await crosschain.get({ id: r.E.id, wallet: r.E.wallet }, one.id);
    await crosschain.get({ id: r.E.id, wallet: r.E.wallet }, two.id);
    assert.strictEqual(await cash(r.R.id), 150, 'one request, one credit');

    const c = await db.getPool().connect();
    try {
      const h = hashOf();
      await positions.feeTx(c, { chain: 'base', hash: h, wallet: '0x' + 'AB'.repeat(20), product: 'swap', ref: 'x', usd: 1 });
      await assert.rejects(positions.feeTx(c, { chain: 'base', hash: h.toUpperCase().replace('0X', '0x'), wallet: '0x' + 'ab'.repeat(20), product: 'crosschain', ref: 'y', usd: 1 }), err => err.code === '23505');
    } finally { c.release(); }
  });
});
