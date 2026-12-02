/**
 * Re-review of the referral audit's F1 and F2 fixes (trade/positions.js feeProof, settle and sentFor; trade/txProof.js;
 * trade/crosschain.js feeShown, lifiMismatch and providerStatus): each finding's proof, turned into a regression test
 * that asserts the fixed behaviour ("fixed" in its title), and the variants that held ("(held)"). Nothing here touches a
 * real key, network or funds: RPC (with call traces where a test gives one), LI.FI, Relay and prices are stand-ins, as
 * in test/referralsFable.test.js.
 *
 *   TEST_DATABASE_URL=postgres://rb:rb@localhost:5432/rektbull_test node --test test/feeProofReReview.test.js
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
const { encode: b58encode } = require('../src/lib/base58');

test('fee proof re-review (F1, F2)', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();

  // RPC stand-ins, set before anything that keeps its own reference to them (trade/positions.js does).
  const rpc = require('../src/providers/rpc');
  let evm = async (chain, method) => { throw new Error(`unexpected RPC ${method}`); };
  let sol = async method => { throw new Error(`unexpected Solana RPC ${method}`); };
  rpc.evmRpc = (...a) => evm(...a);
  rpc.solanaRpc = (...a) => sol(...a);
  require('../src/providers/prices').usdPrice = async () => 150;

  const points = require('../src/rewards/points');
  const referrals = require('../src/rewards/referrals');
  const positions = require('../src/trade/positions');
  const proposals = require('../src/trade/proposals');
  const crosschain = require('../src/trade/crosschain');
  const lifi = require('../src/providers/lifi');
  const relay = require('../src/providers/relay');
  t.after(async () => { await db.getPool().end(); });

  /* ── accounts ── */
  const ins = (wallet, solana = null) => db.query(
    `INSERT INTO accounts (wallet, solana_wallet, wallet_linked_at, solana_linked_at) VALUES ($1, $2, now() - interval '3 days', CASE WHEN $2::text IS NULL THEN NULL ELSE now() - interval '3 days' END) RETURNING *`, [wallet, solana],
  ).then(r => r.rows[0]);
  /** A referrer R with one referred account E. `wallet` (E's) may be a smart wallet's address; `solana` gives E a Solana wallet. */
  const pair = async ({ wallet = null, solana = null } = {}) => {
    const R = await ins(ethers.Wallet.createRandom().address.toLowerCase());
    const E = await ins(wallet || ethers.Wallet.createRandom().address.toLowerCase(), solana);
    await referrals.attach(E, (await referrals.codeFor(R.id)).code);
    return { R, E };
  };
  const cash = async id => Number((await db.query('SELECT COALESCE(SUM(amount_usd), 0) AS c FROM referral_cash WHERE account_id = $1', [id])).rows[0].c);
  const pastHold = ids => db.query(`UPDATE referral_cash SET available_at = now() - interval '1 minute' WHERE account_id = ANY($1)`, [ids]);

  /* ── a small EVM chain: transactions and receipts by hash ── */
  const WETH = '0x4200000000000000000000000000000000000006';
  const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
  const FEE = '0x' + 'fe'.repeat(20); // RektBull's fee wallet
  const AH = '0x0000000000001ff3684f28c67538d4d072c22734'; // 0x's AllowanceHolder
  const SETTLER = '0x' + '5e'.repeat(20); // 0x's Settler, which pays the fee inside the swap
  const NATIVE = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
  const TRANSFER = ethers.id('Transfer(address,address,uint256)');
  const ERC20 = new ethers.Interface(['function transfer(address,uint256)', 'function approve(address,uint256)']);
  const pad = a => ethers.zeroPadValue(a, 32);
  const log = (token, from, to, amount) => ({ address: token, topics: [TRANSFER, pad(from), pad(to)], data: ethers.toBeHex(amount, 32) });
  const hashOf = () => ethers.hexlify(crypto.randomBytes(32));
  const txs = new Map(); // hash -> { tx, receipt }
  const traces = new Map(); // hash -> callTracer's tree; none: the RPC can't trace it
  const mined = (hash, tx, logs, status = '0x1') => { txs.set(hash, { tx: { hash, value: '0x0', ...tx }, receipt: { transactionHash: hash, status, logs } }); return hash; };
  const evmChain = async (c, method, params) => {
    if (method === 'eth_getTransactionReceipt') return txs.get(params[0])?.receipt || null;
    if (method === 'eth_getTransactionByHash') return txs.get(params[0])?.tx || null;
    if (method === 'debug_traceTransaction') { if (traces.has(params[0])) return traces.get(params[0]); throw new Error('the method debug_traceTransaction does not exist'); }
    throw new Error(`unexpected RPC ${method}`);
  };
  /** A direct transaction, traced: one call frame holding all its logs (what a tracing node shows for a plain call). */
  const traced = hash => { const { tx, receipt } = txs.get(hash); traces.set(hash, { type: 'CALL', from: tx.from, to: tx.to, input: tx.input, value: tx.value || '0x0', logs: receipt.logs, calls: [] }); return hash; };
  /** A call frame, as Geth's callTracer gives it (with logs). */
  const frame = (from, to, input, logs = [], calls = [], value = '0x0', extra = {}) => ({ type: 'CALL', from, to, input, value, logs, calls, ...extra });
  /** A 0x Settler swap's calldata: random actions, with the fee wallet named in it (as 0x encodes its fee). */
  const swapData = () => '0x1fff991f' + crypto.randomBytes(160).toString('hex') + FEE.slice(2).padStart(64, '0');
  const usdcFee = (o = {}) => ({ pct: 1, asset: 'USDC', amount: '500', usd: 500, raw: '500000000', token: USDC, recipient: FEE, ...o });
  /** An approved Trade desk proposal (as proposals.trade leaves it): a $50,000 buy of WETH with USDC, fee $500 in USDC. */
  const approved = async (E, { swap = swapData(), fee = usdcFee(), calls = null, token = WETH } = {}) => {
    const id = crypto.randomUUID();
    const list = calls || [{ step: 'approve', to: USDC, value: '0x0', data: ERC20.encodeFunctionData('approve', [AH, 50000_000000n]) }, { step: 'swap', to: AH, data: swap, value: '0x0' }];
    await db.query(
      `INSERT INTO trade_proposals (id, account_id, wallet, chain, side, token, base, amount_usd, status, plan, calls, approved_at)
       VALUES ($1, $2, $3, 'base', 'buy', $4, 'USDC', 50000, 'approved', $5, $6, now())`,
      [id, E.id, E.wallet, token, JSON.stringify({ summary: { fee } }), JSON.stringify({ chainId: '0x2105', from: E.wallet, calls: list, confirm_step: 'swap' })],
    );
    return id;
  };
  const row = async id => (await db.query('SELECT status, error, fee_paid_usd, fee_tx_hash FROM trade_proposals WHERE id = $1', [id])).rows[0];
  const submit = (E, id, hash, steps = null) => proposals.submitted({ id: E.id, wallet: E.wallet }, id, hash, null, steps);

  /* ───────────────────────────────────────────────────────────────────────────────────────────────────────────── */

  await t.test('RR-A1 (Critical, fixed) one fee, paid once, counts once: a step hash counts only as exactly that step\'s prepared call, and a fee only from a call the wallet itself ran', async () => {
    evm = evmChain;
    const p = await pair();
    const W = p.E.wallet;

    // One real $50,000 trade: its $500 fee reached the fee wallet, and it was credited once ($150 to the referrer).
    const d0 = swapData();
    const id0 = await approved(p.E, { swap: d0 });
    const paid = traced(mined(hashOf(), { from: W, to: AH, input: d0 }, [log(USDC, W, AH, 50000_000000n), log(USDC, SETTLER, FEE, 500_000000n), log(WETH, SETTLER, W, 10n ** 18n)]));
    await submit(p.E, id0, paid);
    await positions.tick();
    const s0 = await row(id0);
    assert.deepStrictEqual([s0.status, Number(s0.fee_paid_usd)], ['confirmed', 500]);
    assert.strictEqual(await cash(p.R.id), 150);

    // Variant 1: three more $50,000 proposals, none traded. The wallet calls its own contract with the prepared swap's
    // calldata as an argument (the contract never runs it); the contract sends the wallet 1 wei of WETH and the fee
    // wallet 1 unit of USDC ($0.000001). The old paid trade is named as the 'approve' step.
    const C = '0x' + 'c0'.repeat(20);
    const RUN = new ethers.Interface(['function run(bytes)']);
    for (let i = 0; i < 3; i++) {
      const d = swapData();
      const id = await approved(p.E, { swap: d });
      const fake = mined(hashOf(), { from: W, to: C, input: RUN.encodeFunctionData('run', [d]) }, [log(WETH, C, W, 1n), log(USDC, C, FEE, 1n)]);
      await submit(p.E, id, fake, { approve: paid });
      await positions.tick();
      const s = await row(id);
      // Unverified (its calldata alone; an untraceable batch is how a smart wallet's trade looks too): no position, no
      // exits, no fee. The old trade isn't this proposal's 'approve' step, and nothing shows the wallet ran the swap.
      assert.deepStrictEqual([s.status, s.fee_paid_usd, s.fee_tx_hash], ['unverified', null, null]);
    }

    // Variant 2, no contract at all: the main transaction is a WETH self-transfer of 1 wei with the swap's calldata after
    // its arguments (ignored by the token, but "carried"); the 'swap' step is a fresh 1-unit USDC transfer to the fee
    // wallet, the 'approve' step the old paid trade (jsonb keeps 'swap' ahead of 'approve', so the fresh hash is first).
    const d = swapData();
    const id = await approved(p.E, { swap: d });
    const main = mined(hashOf(), { from: W, to: WETH, input: ERC20.encodeFunctionData('transfer', [W, 1n]) + d.slice(2) }, [log(WETH, W, W, 1n)]);
    const dust = mined(hashOf(), { from: W, to: USDC, input: ERC20.encodeFunctionData('transfer', [FEE, 1n]) }, [log(USDC, W, FEE, 1n)]);
    await submit(p.E, id, main, { swap: dust, approve: paid });
    await positions.tick();
    const s = await row(id);
    assert.deepStrictEqual([s.status, s.fee_paid_usd, s.fee_tx_hash], ['unverified', null, null], 'a USDC transfer isn\'t the prepared swap call');

    // Traced, the fake is plainly not the wallet's swap: the wallet calls its own contract, which never calls 0x.
    const d4 = swapData();
    const id4 = await approved(p.E, { swap: d4 });
    const fake4 = mined(hashOf(), { from: W, to: C, input: RUN.encodeFunctionData('run', [d4]) }, [log(WETH, C, W, 1n), log(USDC, C, FEE, 1n)]);
    traces.set(fake4, frame(W, C, RUN.encodeFunctionData('run', [d4]), [log(WETH, C, W, 1n), log(USDC, C, FEE, 1n)]));
    await submit(p.E, id4, fake4, { approve: paid });
    await positions.tick();
    const s4 = await row(id4);
    assert.strictEqual(s4.status, 'failed');
    assert.match(s4.error, /isn't the trade RektBull prepared/);

    // $500 paid once, counted once: $150 to the referrer and $50 to the referred user.
    assert.strictEqual(await cash(p.R.id), 150);
    assert.strictEqual(await cash(p.E.id), 50);

    // Variant 3, across products, with no dust at all: the fee of a LI.FI cross-chain swap the wallet sent (paid onchain to
    // the fee wallet, credited as 'crosschain') is named as a Trade desk step. trade_proposals_fee_tx only knows Trade
    // desk hashes, so the LI.FI hash is a "new" fee transaction and counts a second time.
    const q = await pair();
    const Q = q.E.wallet;
    const FEE_FORWARDER = '0x' + 'ff'.repeat(20);
    const cc = (await db.query(
      `INSERT INTO crosschain_swaps (account_id, provider, why, from_chain, to_chain, from_token, to_token, sender, recipient, amount_in, amount_in_usd, expected_out, min_out,
         fee_bps, fee_amount, fee_token, fee_chain, fee_usd, calls, checks)
       VALUES ($1, 'lifi', 'test', 'base', 'arbitrum', $2, $3, $4, $4, '100000000000', 100000, '99000000000', '98000000000', 50, '500000000', $2, 'base', 500, '[]', '[]') RETURNING *`,
      [q.E.id, USDC, crosschain.CHAINS.arbitrum.tokens.USDC[0], Q],
    )).rows[0];
    const lifiData = '0x' + crypto.randomBytes(200).toString('hex');
    await db.query('UPDATE crosschain_swaps SET calls = $2 WHERE id = $1', [cc.id, JSON.stringify({ calls: [{ step: 'swap', to: crosschain.LIFI_DIAMOND, data: lifiData, value: '0x0' }] })]);
    const lifiTx = mined(hashOf(), { from: Q, to: crosschain.LIFI_DIAMOND, input: lifiData },
      [log(USDC, Q, crosschain.LIFI_DIAMOND, 100000_000000n), log(USDC, FEE_FORWARDER, FEE, 500_000000n)]);
    lifi.setTransport(async () => ({ status: 'DONE', substatus: 'COMPLETED', fromAddress: Q, toAddress: Q, sending: { txHash: lifiTx, amount: '100000000000', token: { address: USDC } }, receiving: { txHash: hashOf() }, metadata: { integrator: 'rektbull' } }));
    await crosschain.submitted({ id: q.E.id, wallet: Q }, cc.id, lifiTx);
    assert.strictEqual((await crosschain.get({ id: q.E.id, wallet: Q }, cc.id)).status, 'success');
    assert.strictEqual(await cash(q.R.id), 150, 'the cross-chain fee, credited once, as it should be');
    const d3 = swapData();
    const id3 = await approved(q.E, { swap: d3 });
    const main3 = mined(hashOf(), { from: Q, to: WETH, input: ERC20.encodeFunctionData('transfer', [Q, 1n]) + d3.slice(2) }, [log(WETH, Q, Q, 1n)]);
    await submit(q.E, id3, main3, { approve: lifiTx });
    await positions.tick();
    const s3 = await row(id3);
    assert.deepStrictEqual([s3.status, s3.fee_paid_usd, s3.fee_tx_hash], ['unverified', null, null]);
    assert.strictEqual(await cash(q.R.id), 150, 'the cross-chain fee is not counted again as a Trade desk fee');
    // And one fee transaction is one row in fee_txs, for any product.
    const { rows: ft } = await db.query('SELECT product FROM fee_txs WHERE tx_hash = $1', [lifiTx.toLowerCase()]);
    assert.deepStrictEqual(ft.map(r => r.product), ['crosschain']);
  });

  await t.test('RR-A2 (High, fixed) a stranger\'s fee can\'t be claimed: only a fee paid inside the wallet\'s own call counts, and the victim\'s trade still confirms', async () => {
    evm = evmChain;
    // The victim trades from a Safe (or a Coinbase Smart Wallet): their signed call is public (the mempool, the Safe
    // Transaction Service, the ERC-4337 userOp mempool) and anyone may execute it.
    const victimSafe = '0x' + '5a'.repeat(20);
    const v = await pair({ wallet: victimSafe });
    const dV = swapData();
    const idV = await approved(v.E, { swap: dV });
    const SAFE = new ethers.Interface(['function execTransaction(address to,uint256 value,bytes data,uint8 operation,uint256 safeTxGas,uint256 baseGas,uint256 gasPrice,address gasToken,address refundReceiver,bytes signatures)']);
    const exec = SAFE.encodeFunctionData('execTransaction', [AH, 0, dV, 0, 0, 0, 0, ethers.ZeroAddress, ethers.ZeroAddress, ethers.hexlify(crypto.randomBytes(65))]);

    // The attacker's own proposal, never traded.
    const a = await pair();
    const dA = swapData();
    const idA = await approved(a.E, { swap: dA });
    // Their transaction (from any address): a contract that executes the victim's Safe call, carries the attacker's
    // prepared calldata as an unused argument, and sends the attacker's wallet 1 wei of WETH.
    const C = '0x' + 'c1'.repeat(20);
    const WRAP = new ethers.Interface(['function run(address safe, bytes exec, bytes unused)']);
    const X = hashOf();
    // Reported for the attacker's proposal before it's broadcast (its hash is known once signed).
    await submit(a.E, idA, X);
    const victimLogs = [log(USDC, victimSafe, AH, 50000_000000n), log(USDC, SETTLER, FEE, 500_000000n), log(WETH, SETTLER, victimSafe, 10n ** 18n)];
    mined(X, { from: '0x' + '77'.repeat(20), to: C, input: WRAP.encodeFunctionData('run', [victimSafe, exec, dA]) }, [
      ...victimLogs, // the victim's trade and fee
      log(WETH, C, a.E.wallet, 1n), // 1 wei for the attacker
    ]);
    // What tracing shows: the attacker's contract runs the victim's Safe, whose own call to 0x paid the fee; nothing calls
    // 0x for the attacker's wallet.
    traces.set(X, frame('0x' + '77'.repeat(20), C, WRAP.encodeFunctionData('run', [victimSafe, exec, dA]), [log(WETH, C, a.E.wallet, 1n)], [
      frame(C, victimSafe, exec, [], [frame(victimSafe, AH, dV, victimLogs)]),
    ]));
    // The victim's wallet reports where its trade landed: the same transaction.
    await submit(v.E, idV, X);
    await positions.tick();

    const sa = await row(idA);
    assert.strictEqual(sa.status, 'failed', 'the attacker\'s wallet never ran its swap');
    assert.match(sa.error, /isn't the trade RektBull prepared/);
    assert.strictEqual(await cash(a.R.id), 0);
    assert.strictEqual(await cash(a.E.id), 0);
    const sv = await row(idV);
    assert.deepStrictEqual([sv.status, Number(sv.fee_paid_usd)], ['confirmed', 500], 'the victim\'s trade confirms, with its own fee');
    assert.strictEqual(await cash(v.R.id), 150);
    assert.strictEqual(await cash(v.E.id), 50);

    // Without tracing, neither earns anything from it (a batch's fee is only counted when traced), and the attacker's
    // reported hash can't block the victim's: one confirmation per wallet per transaction.
    const v2 = await pair({ wallet: '0x' + '5c'.repeat(20) });
    const dV2 = swapData();
    const idV2 = await approved(v2.E, { swap: dV2 });
    const a2 = await pair();
    const dA2 = swapData();
    const idA2 = await approved(a2.E, { swap: dA2 });
    const exec2 = SAFE.encodeFunctionData('execTransaction', [AH, 0, dV2, 0, 0, 0, 0, ethers.ZeroAddress, ethers.ZeroAddress, ethers.hexlify(crypto.randomBytes(65))]);
    const X2 = mined(hashOf(), { from: '0x' + '77'.repeat(20), to: C, input: WRAP.encodeFunctionData('run', [v2.E.wallet, exec2, dA2]) },
      [log(USDC, SETTLER, FEE, 500_000000n), log(WETH, SETTLER, v2.E.wallet, 10n ** 18n), log(WETH, C, a2.E.wallet, 1n)]);
    await submit(a2.E, idA2, X2);
    await submit(v2.E, idV2, X2);
    await positions.tick();
    assert.deepStrictEqual([(await row(idA2)).status, (await row(idA2)).fee_paid_usd], ['unverified', null]);
    assert.deepStrictEqual([(await row(idV2)).status, (await row(idV2)).fee_paid_usd], ['unverified', null]);
    assert.strictEqual(await cash(a2.R.id), 0);
  });

  await t.test('RR-A3 (Medium, fixed) two honest smart-wallet trades in one ERC-4337 bundle: each confirms, with only its own fee', async () => {
    evm = evmChain;
    const u1 = await pair({ wallet: '0x' + 'a1'.repeat(20) });
    const u2 = await pair({ wallet: '0x' + 'a2'.repeat(20) });
    const d1 = swapData(); const d2 = swapData();
    // u1's plan is $500; its own fee came in at $400 (the price moved within its slippage).
    const id1 = await approved(u1.E, { swap: d1 });
    const id2 = await approved(u2.E, { swap: d2 });
    const CSW = new ethers.Interface(['function executeBatch((address target,uint256 value,bytes data)[] calls)']);
    const EP = new ethers.Interface(['function handleOps((address sender,uint256 nonce,bytes initCode,bytes callData,bytes32 accountGasLimits,uint256 preVerificationGas,bytes32 gasFees,bytes paymasterAndData,bytes signature)[] ops, address beneficiary)']);
    const op = (sender, d) => [sender, 0, '0x', CSW.encodeFunctionData('executeBatch', [[[USDC, 0, ERC20.encodeFunctionData('approve', [AH, 50000_000000n])], [AH, 0, d]]]), ethers.ZeroHash, 0, ethers.ZeroHash, '0x', '0x' + '11'.repeat(65)];
    const ENTRY = '0x0000000071727de22e5e9d8baf0edac6f37da032';
    const logs1 = [log(USDC, u1.E.wallet, AH, 50000_000000n), log(USDC, SETTLER, FEE, 400_000000n), log(WETH, SETTLER, u1.E.wallet, 10n ** 18n)];
    const logs2 = [log(USDC, u2.E.wallet, AH, 50000_000000n), log(USDC, SETTLER, FEE, 500_000000n), log(WETH, SETTLER, u2.E.wallet, 10n ** 18n)];
    const input = EP.encodeFunctionData('handleOps', [[op(u1.E.wallet, d1), op(u2.E.wallet, d2)], '0x' + 'b0'.repeat(20)]);
    const bundle = mined(hashOf(), { from: '0x' + 'b0'.repeat(20), to: ENTRY, input }, [...logs1, ...logs2]);
    // Each account's own calls, as the trace shows them (the entry point calls each account, which calls 0x).
    const opCall = (sender, d, logs) => frame(ENTRY, sender, op(sender, d)[3], [], [frame(sender, USDC, ERC20.encodeFunctionData('approve', [AH, 50000_000000n])), frame(sender, AH, d, logs)]);
    traces.set(bundle, frame('0x' + 'b0'.repeat(20), ENTRY, input, [], [opCall(u1.E.wallet, d1, logs1), opCall(u2.E.wallet, d2, logs2)]));
    await submit(u1.E, id1, bundle);
    await submit(u2.E, id2, bundle);
    await positions.tick();
    const s1 = await row(id1);
    assert.deepStrictEqual([s1.status, Number(s1.fee_paid_usd)], ['confirmed', 400], 'u1: its own $400');
    const s2 = await row(id2);
    assert.deepStrictEqual([s2.status, Number(s2.fee_paid_usd)], ['confirmed', 500], 'u2: its own $500, in the same transaction');
    assert.strictEqual(await cash(u1.R.id), 120);
    assert.strictEqual(await cash(u2.R.id), 150);
  });

  await t.test('RR-A4 (High, fixed) a LI.FI transfer the user built themselves, under RektBull\'s integrator name but paying no fee, earns nothing: only the quoted call, sent by the wallet, counts', async () => {
    evm = evmChain;
    const p = await pair();
    const quotedCall = '0x' + 'ab'.repeat(4) + crypto.randomBytes(256).toString('hex'); // the Diamond call RektBull checked: with its fee step
    const swap = (await db.query(
      `INSERT INTO crosschain_swaps (account_id, provider, why, from_chain, to_chain, from_token, to_token, sender, recipient, amount_in, amount_in_usd, expected_out, min_out,
         fee_bps, fee_amount, fee_token, fee_chain, fee_usd, calls, checks)
       VALUES ($1, 'lifi', 'Relay could not quote it', 'base', 'arbitrum', $2, $3, $4, $4, '100000000000', 100000, '99000000000', '98000000000', 50, '500000000', $2, 'base', 500, $5, '[]') RETURNING *`,
      [p.E.id, crosschain.CHAINS.base.tokens.USDC[0], crosschain.CHAINS.arbitrum.tokens.USDC[0], p.E.wallet,
        JSON.stringify({ chain_id: '0x2105', from: p.E.wallet, calls: [{ step: 'approve' }, { step: 'swap', to: crosschain.LIFI_DIAMOND, data: quotedCall, value: '0x0' }], atomic: true })],
    )).rows[0];
    // The user's own call to LI.FI's Diamond (or a quote they asked LI.FI for with integrator=rektbull and no fee): a CCTP
    // bridge of the same 100,000 USDC to their own wallet, no fee collection step. LI.FI's record names the integrator
    // string the call carried.
    // The user's own call to the Diamond (a CCTP bridge with no fee step), from their wallet.
    const own = mined(hashOf(), { from: p.E.wallet, to: crosschain.LIFI_DIAMOND, input: '0x' + 'cd'.repeat(4) + crypto.randomBytes(200).toString('hex') }, [log(crosschain.CHAINS.base.tokens.USDC[0], p.E.wallet, crosschain.LIFI_DIAMOND, 100000_000000n)]);
    lifi.setTransport(async (path, params) => {
      assert.strictEqual(path, '/v1/status');
      assert.strictEqual(params.txHash, own);
      return {
        status: 'DONE', substatus: 'COMPLETED', fromAddress: p.E.wallet, toAddress: p.E.wallet,
        sending: { txHash: own, amount: '100000000000', chainId: 8453, token: { address: crosschain.CHAINS.base.tokens.USDC[0] }, includedSteps: [{ tool: 'cctp', fromAmount: '100000000000', toAmount: '100000000000' }] },
        receiving: { txHash: hashOf(), amount: '100000000000', chainId: 42161 },
        metadata: { integrator: 'rektbull' },
      };
    });
    await crosschain.submitted({ id: p.E.id, wallet: p.E.wallet }, swap.id, own);
    const after = await crosschain.get({ id: p.E.id, wallet: p.E.wallet }, swap.id);
    assert.strictEqual(after.status, 'success', 'it did arrive');
    assert.match(after.status_detail, /no Points or referral cash: the swap RektBull quoted couldn't be found in it/);
    assert.strictEqual(await cash(p.R.id), 0, 'no fee was paid: nothing counts');
    assert.strictEqual(await cash(p.E.id), 0);

    // The quoted call itself, sent by the wallet: its fee counts.
    const swap2 = (await db.query(
      `INSERT INTO crosschain_swaps (account_id, provider, why, from_chain, to_chain, from_token, to_token, sender, recipient, amount_in, amount_in_usd, expected_out, min_out,
         fee_bps, fee_amount, fee_token, fee_chain, fee_usd, calls, checks)
       VALUES ($1, 'lifi', 'Relay could not quote it', 'base', 'arbitrum', $2, $3, $4, $4, '100000000000', 100000, '99000000000', '98000000000', 50, '500000000', $2, 'base', 500, $5, '[]') RETURNING *`,
      [p.E.id, crosschain.CHAINS.base.tokens.USDC[0], crosschain.CHAINS.arbitrum.tokens.USDC[0], p.E.wallet,
        JSON.stringify({ calls: [{ step: 'swap', to: crosschain.LIFI_DIAMOND, data: quotedCall, value: '0x0' }] })],
    )).rows[0];
    const real = mined(hashOf(), { from: p.E.wallet, to: crosschain.LIFI_DIAMOND, input: quotedCall }, []);
    lifi.setTransport(async () => ({ status: 'DONE', substatus: 'COMPLETED', fromAddress: p.E.wallet, toAddress: p.E.wallet, sending: { txHash: real, amount: '100000000000', token: { address: crosschain.CHAINS.base.tokens.USDC[0] } }, receiving: { txHash: hashOf() }, metadata: { integrator: 'rektbull' } }));
    await crosschain.submitted({ id: p.E.id, wallet: p.E.wallet }, swap2.id, real);
    assert.strictEqual((await crosschain.get({ id: p.E.id, wallet: p.E.wallet }, swap2.id)).status, 'success');
    assert.strictEqual(await cash(p.R.id), 150);
    // An RPC that can't be read leaves it checking, not credited and not lost: it's asked again.
    const swap3 = (await db.query('INSERT INTO crosschain_swaps (account_id, provider, why, from_chain, to_chain, from_token, to_token, sender, recipient, amount_in, amount_in_usd, expected_out, min_out, fee_bps, fee_amount, fee_token, fee_chain, fee_usd, calls, checks) SELECT account_id, provider, why, from_chain, to_chain, from_token, to_token, sender, recipient, amount_in, amount_in_usd, expected_out, min_out, fee_bps, fee_amount, fee_token, fee_chain, fee_usd, calls, checks FROM crosschain_swaps WHERE id = $1 RETURNING *', [swap2.id])).rows[0];
    const later = hashOf();
    lifi.setTransport(async () => ({ status: 'DONE', substatus: 'COMPLETED', fromAddress: p.E.wallet, toAddress: p.E.wallet, sending: { txHash: later, amount: '100000000000', token: { address: crosschain.CHAINS.base.tokens.USDC[0] } }, receiving: { txHash: hashOf() }, metadata: { integrator: 'rektbull' } }));
    await crosschain.submitted({ id: p.E.id, wallet: p.E.wallet }, swap3.id, later);
    const waiting = await crosschain.get({ id: p.E.id, wallet: p.E.wallet }, swap3.id);
    assert.strictEqual(waiting.status, 'submitted');
    assert.match(waiting.status_detail, /confirming its transaction onchain/);
  });

  await t.test('RR-A5 (Low, fixed) a cross-chain swap\'s hash can\'t be squatted: a Relay swap keeps the deposit Relay saw, and a hash is held only by a swap that succeeded with it', async () => {
    evm = evmChain;
    const victim = await pair();
    const attacker = await pair();
    const make = async (E, provider, requestId = null) => (await db.query(
      `INSERT INTO crosschain_swaps (account_id, provider, why, from_chain, to_chain, from_token, to_token, sender, recipient, amount_in, amount_in_usd, expected_out, min_out,
         fee_bps, fee_amount, fee_token, fee_chain, fee_usd, request_id, calls, checks)
       VALUES ($1, $2, 'test', 'base', 'arbitrum', $3, $4, $5, $5, '100000000000', 100000, '99000000000', '98000000000', 50, '500000000', $3, 'base', 500, $6, '[]', '[]') RETURNING *`,
      [E.id, provider, crosschain.CHAINS.base.tokens.USDC[0], crosschain.CHAINS.arbitrum.tokens.USDC[0], E.wallet, requestId],
    )).rows[0];
    const theirs = await make(victim.E, 'lifi');
    const mine = await make(attacker.E, 'relay', '0x' + 'aa'.repeat(32));
    // The victim's swap transaction is in the mempool; the attacker reports its hash for their own Relay swap first.
    const H = hashOf();
    relay.setTransport(async (method, path, { params }) => {
      assert.strictEqual(path, '/intents/status/v3');
      return { status: params.requestId === mine.request_id ? 'success' : 'pending', inTxHashes: [deposit], txHashes: [hashOf()] };
    });
    const deposit = hashOf(); // the attacker's own deposit, as Relay saw it
    await crosschain.submitted({ id: attacker.E.id, wallet: attacker.E.wallet }, mine.id, H);
    const done = await crosschain.get({ id: attacker.E.id, wallet: attacker.E.wallet }, mine.id);
    assert.deepStrictEqual([done.status, done.tx_hash], ['success', deposit], 'the deposit Relay saw, not the hash reported');
    // The victim reports their own hash: accepted, and when LI.FI and the chain confirm it, its fee counts.
    const quoted = '0x' + crypto.randomBytes(120).toString('hex');
    await db.query('UPDATE crosschain_swaps SET calls = $2 WHERE id = $1', [theirs.id, JSON.stringify({ calls: [{ step: 'swap', to: crosschain.LIFI_DIAMOND, data: quoted, value: '0x0' }] })]);
    mined(H, { from: victim.E.wallet, to: crosschain.LIFI_DIAMOND, input: quoted }, []);
    lifi.setTransport(async () => ({ status: 'DONE', substatus: 'COMPLETED', fromAddress: victim.E.wallet, toAddress: victim.E.wallet, sending: { txHash: H, amount: '100000000000', token: { address: crosschain.CHAINS.base.tokens.USDC[0] } }, receiving: { txHash: hashOf() }, metadata: { integrator: 'rektbull' } }));
    await crosschain.submitted({ id: victim.E.id, wallet: victim.E.wallet }, theirs.id, H);
    assert.strictEqual((await crosschain.get({ id: victim.E.id, wallet: victim.E.wallet }, theirs.id)).status, 'success');
    assert.strictEqual(await cash(victim.R.id), 150, 'the victim\'s real fee counts');
    // A third account reporting the same hash, after it succeeded: its swap fails instead of holding it.
    const third = await pair();
    const t3 = await make(third.E, 'lifi');
    await crosschain.submitted({ id: third.E.id, wallet: third.E.wallet }, t3.id, H);
    const s3 = await crosschain.get({ id: third.E.id, wallet: third.E.wallet }, t3.id);
    assert.strictEqual(s3.status, 'failed');
    assert.strictEqual(await cash(third.R.id), 0);
  });

  await t.test('RR-A6 (Low, fixed) a native fee paid inside a call counts at what the trace shows paid; untraced, nothing (second re-review RR2-A1: a receipt can\'t say which call paid)', async () => {
    evm = evmChain;
    const p = await pair();
    const TM = '0x5c952063c7fc8610ffdb798152d69f0b9550762b'; // four.meme's TokenManager2
    const TOKEN = '0x' + '4d'.repeat(20);
    const FM = new ethers.Interface(['function sellToken(uint256 origin,address token,uint256 amount,uint256 minFunds,uint256 feeRate,address feeRecipient)']);
    const sale = FM.encodeFunctionData('sellToken', [0, TOKEN, 10n ** 27n, 9n * 10n ** 17n, 100, FEE]);
    // Planned on a quote of 1 BNB: a 0.01 BNB fee ($6). The sale filled at its minimum, 0.9 BNB: the fee paid was ~0.009.
    const id = crypto.randomUUID();
    await db.query(
      `INSERT INTO trade_proposals (id, account_id, wallet, chain, side, token, base, sell_fraction, status, plan, calls, approved_at)
       VALUES ($1, $2, $3, 'bsc', 'sell', $4, 'BNB', 1, 'approved', $5, $6, now())`,
      [id, p.E.id, p.E.wallet, TOKEN, JSON.stringify({ summary: { fee: { pct: 1, asset: 'BNB', usd: 6, raw: String(10n ** 16n), min_raw: String(9n * 10n ** 15n), token: NATIVE, recipient: FEE } } }),
        JSON.stringify({ calls: [{ step: 'approve', to: TOKEN, data: '0x095ea7b3', value: '0x0' }, { step: 'swap', to: TM, data: sale, value: '0x0' }], confirm_step: 'swap' })],
    );
    const h = mined(hashOf(), { from: p.E.wallet, to: TM, input: sale }, [log(TOKEN, p.E.wallet, TM, 10n ** 27n)]); // no log says what the fee wallet got
    await submit(p.E, id, h);
    await positions.tick();
    const s = await row(id);
    assert.deepStrictEqual([s.status, Number(s.fee_paid_usd)], ['confirmed', 0], 'confirmed (the wallet sent the sale itself), but no fee without a trace');

    // Traced: the BNB four.meme's contract sent the fee wallet inside the wallet's sale.
    const id2 = crypto.randomUUID();
    const sale2 = FM.encodeFunctionData('sellToken', [0, TOKEN, 2n * 10n ** 27n, 9n * 10n ** 17n, 100, FEE]);
    await db.query(
      `INSERT INTO trade_proposals (id, account_id, wallet, chain, side, token, base, sell_fraction, status, plan, calls, approved_at)
       VALUES ($1, $2, $3, 'bsc', 'sell', $4, 'BNB', 1, 'approved', $5, $6, now())`,
      [id2, p.E.id, p.E.wallet, TOKEN, JSON.stringify({ summary: { fee: { pct: 1, asset: 'BNB', usd: 6, raw: String(10n ** 16n), min_raw: String(9n * 10n ** 15n), token: NATIVE, recipient: FEE } } }),
        JSON.stringify({ calls: [{ step: 'swap', to: TM, data: sale2, value: '0x0' }], confirm_step: 'swap' })],
    );
    const h2 = mined(hashOf(), { from: p.E.wallet, to: TM, input: sale2 }, [log(TOKEN, p.E.wallet, TM, 2n * 10n ** 27n)]);
    traces.set(h2, frame(p.E.wallet, TM, sale2, [], [frame(TM, FEE, '0x', [], [], ethers.toQuantity(95n * 10n ** 14n)), frame(TM, p.E.wallet, '0x', [], [], ethers.toQuantity(94n * 10n ** 16n))]));
    await submit(p.E, id2, h2);
    await positions.tick();
    assert.strictEqual(Number((await row(id2)).fee_paid_usd), 5.7, '0.0095 BNB, as paid');
  });

  /* ── variants that held ─────────────────────────────────────────────────────────────────────────────────────── */

  await t.test('(held) a step transaction from anyone but the wallet is ignored; a step hash in capitals is the same transaction as the main one and counts once; the same hash in another case can\'t confirm a second trade', async () => {
    evm = evmChain;
    const p = await pair();
    const W = p.E.wallet;
    // A stranger's transaction that paid RektBull a fee, named as a step: not this trade's.
    const d = swapData();
    const id = await approved(p.E, { swap: d });
    const stranger = mined(hashOf(), { from: '0x' + '66'.repeat(20), to: USDC, input: ERC20.encodeFunctionData('transfer', [FEE, 500_000000n]) }, [log(USDC, '0x' + '66'.repeat(20), FEE, 500_000000n)]);
    const main = mined(hashOf(), { from: W, to: AH, input: d }, [log(WETH, SETTLER, W, 10n ** 18n)]);
    await submit(p.E, id, main, { approve: stranger });
    await positions.tick();
    assert.deepStrictEqual([(await row(id)).status, Number((await row(id)).fee_paid_usd)], ['confirmed', 0]);

    // The main hash again as a step, in capitals: deduplicated (a $1,000 plan, $500 paid, counts $500, not $1,000).
    const d2 = swapData();
    const id2 = await approved(p.E, { swap: d2, fee: usdcFee({ usd: 1000, raw: '1000000000' }) });
    const main2 = traced(mined(hashOf(), { from: W, to: AH, input: d2 }, [log(USDC, SETTLER, FEE, 500_000000n), log(WETH, SETTLER, W, 10n ** 18n)]));
    await submit(p.E, id2, main2, { swap: '0x' + main2.slice(2).toUpperCase() });
    await positions.tick();
    assert.strictEqual(Number((await row(id2)).fee_paid_usd), 500);

    // The same main hash, in capitals, for a second proposal with the same calldata: refused.
    const id3 = await approved(p.E, { swap: d2, fee: usdcFee({ usd: 1000, raw: '1000000000' }) });
    await submit(p.E, id3, '0x' + main2.slice(2).toUpperCase());
    await positions.tick();
    assert.strictEqual((await row(id3)).status, 'failed');
    assert.match((await row(id3)).error, /already confirmed this wallet's other trade/);
  });

  await t.test('(held) a four.meme fee transfer (BNB, to a fee wallet that is an ordinary account) counts for one trade only, even for a second proposal with the same fee', async () => {
    evm = evmChain;
    const p = await pair();
    const W = p.E.wallet;
    const TM = '0x5c952063c7fc8610ffdb798152d69f0b9550762b';
    const fee = usdcFee({ asset: 'BNB', usd: 6, raw: String(10n ** 16n), token: NATIVE });
    const buy = () => '0x87f27655' + crypto.randomBytes(96).toString('hex');
    const feeTx = mined(hashOf(), { from: W, to: FEE, input: '0x', value: ethers.toQuantity(10n ** 16n) }, []);
    const ids = [];
    for (let i = 0; i < 2; i++) {
      const d = buy();
      const id = await approved(p.E, { fee, calls: [{ step: 'swap', to: TM, data: d, value: '0x1' }, { step: 'fee', to: FEE, data: '0x', value: ethers.toQuantity(10n ** 16n) }] });
      const main = mined(hashOf(), { from: W, to: TM, input: d, value: '0x1' }, [log(WETH, TM, W, 1n)]);
      await submit(p.E, id, main, { swap: main, fee: feeTx });
      await positions.tick();
      ids.push(id);
    }
    assert.deepStrictEqual([Number((await row(ids[0])).fee_paid_usd), Number((await row(ids[1])).fee_paid_usd)], [6, 0]);
    assert.strictEqual((await row(ids[1])).status, 'confirmed', 'the second trade confirms, without the fee');
  });

  await t.test('(held) honest wallets confirm and count their fee: an EOA one step at a time (fee in an earlier step); a 7702 batch and a Safe MultiSend when the RPC traces them (without tracing, unverified: no position, exits or fee)', async () => {
    evm = evmChain;
    // An EOA, one by one: the fee is in the 0x leg ('to_virtual') before the curve buy that confirms the trade.
    const p = await pair();
    const W = p.E.wallet;
    const BONDING = '0x' + 'bd'.repeat(20);
    const leg = swapData(); const curve = '0x7deb6025' + crypto.randomBytes(128).toString('hex');
    const id = await approved(p.E, { calls: [{ step: 'approve', to: USDC, data: '0x095ea7b3', value: '0x0' }, { step: 'to_virtual', to: AH, data: leg, value: '0x0' }, { step: 'swap', to: BONDING, data: curve, value: '0x0' }] });
    const h1 = mined(hashOf(), { from: W, to: USDC, input: '0x095ea7b3' }, []);
    const h2 = traced(mined(hashOf(), { from: W, to: AH, input: leg }, [log(USDC, SETTLER, FEE, 500_000000n)]));
    const h3 = mined(hashOf(), { from: W, to: BONDING, input: curve }, [log(WETH, BONDING, W, 10n ** 18n)]);
    await submit(p.E, id, h3, { approve: h1, to_virtual: h2, swap: h3 });
    await positions.tick();
    assert.deepStrictEqual([(await row(id)).status, Number((await row(id)).fee_paid_usd)], ['confirmed', 500]);

    // A 7702 batch (EIP-5792): the EOA calls itself with execute(calls).
    const d = swapData();
    const id2 = await approved(p.E, { swap: d });
    const BATCH = new ethers.Interface(['function execute(bytes32 mode, bytes executionData)']);
    const calls = ethers.AbiCoder.defaultAbiCoder().encode(['(address,uint256,bytes)[]'], [[[USDC, 0, '0x095ea7b3'], [AH, 0, d]]]);
    const bLogs = [log(USDC, SETTLER, FEE, 500_000000n), log(WETH, SETTLER, W, 10n ** 18n)];
    const b = mined(hashOf(), { from: W, to: W, input: BATCH.encodeFunctionData('execute', [ethers.ZeroHash, calls]) }, bLogs);
    traces.set(b, frame(W, W, BATCH.encodeFunctionData('execute', [ethers.ZeroHash, calls]), [], [frame(W, USDC, '0x095ea7b3'), frame(W, AH, d, bLogs)]));
    await submit(p.E, id2, b);
    await positions.tick();
    assert.deepStrictEqual([(await row(id2)).status, Number((await row(id2)).fee_paid_usd)], ['confirmed', 500]);

    // A Safe: execTransaction to MultiSend, the calls packed (operation, to, value, length, data).
    const safe = '0x' + '5b'.repeat(20);
    const s = await pair({ wallet: safe });
    const d3 = swapData();
    const id3 = await approved(s.E, { swap: d3 });
    const packed = c => ethers.solidityPacked(['uint8', 'address', 'uint256', 'uint256', 'bytes'], [0, c.to, 0, ethers.dataLength(c.data), c.data]);
    const ms = new ethers.Interface(['function multiSend(bytes transactions)']).encodeFunctionData('multiSend', [ethers.concat([packed({ to: USDC, data: '0x095ea7b3' }), packed({ to: AH, data: d3 })])]);
    const SAFE = new ethers.Interface(['function execTransaction(address to,uint256 value,bytes data,uint8 operation,uint256 safeTxGas,uint256 baseGas,uint256 gasPrice,address gasToken,address refundReceiver,bytes signatures)']);
    const MULTISEND = '0x40a2accbd92bca938b02010e17a5b8929b49130d';
    const execInput = SAFE.encodeFunctionData('execTransaction', [MULTISEND, 0, ms, 1, 0, 0, 0, ethers.ZeroAddress, ethers.ZeroAddress, '0x' + '22'.repeat(65)]);
    const sLogs = [log(USDC, SETTLER, FEE, 500_000000n), log(WETH, SETTLER, safe, 10n ** 18n)];
    const st = mined(hashOf(), { from: '0x' + '0e'.repeat(20), to: safe, input: execInput }, sLogs);
    // MultiSend runs as the Safe (a DELEGATECALL), so its calls come from the Safe itself.
    traces.set(st, frame('0x' + '0e'.repeat(20), safe, execInput, [], [
      frame(safe, MULTISEND, ms, [], [frame(safe, USDC, '0x095ea7b3'), frame(safe, AH, d3, sLogs)], '0x0', { type: 'DELEGATECALL' })]));
    await submit(s.E, id3, st);
    await positions.tick();
    assert.deepStrictEqual([(await row(id3)).status, Number((await row(id3)).fee_paid_usd)], ['confirmed', 500]);

    // The same 7702 batch where no RPC can trace: unverified on its calldata (no position, exits or fee; owner's decisions, 2 December 2026).
    const d5 = swapData();
    const id5 = await approved(p.E, { swap: d5 });
    const calls5 = ethers.AbiCoder.defaultAbiCoder().encode(['(address,uint256,bytes)[]'], [[[AH, 0, d5]]]);
    const b5 = mined(hashOf(), { from: W, to: W, input: BATCH.encodeFunctionData('execute', [ethers.ZeroHash, calls5]) }, [log(USDC, SETTLER, FEE, 500_000000n), log(WETH, SETTLER, W, 10n ** 18n)]);
    await submit(p.E, id5, b5);
    await positions.tick();
    assert.deepStrictEqual([(await row(id5)).status, (await row(id5)).fee_paid_usd], ['unverified', null]);
  });

  await t.test('(held) Solana: only a transaction the wallet paid for (its fee payer) confirms; one signature confirms one trade; the fee is what the fee wallet gained, compute-budget instructions or not', async () => {
    const solW = b58encode(crypto.randomBytes(32));
    const solFee = b58encode(crypto.randomBytes(32));
    const mint = b58encode(crypto.randomBytes(32));
    const p = await pair({ solana: solW });
    const sig = () => b58encode(crypto.randomBytes(64));
    const landed = new Map();
    sol = async (method, params) => {
      if (method === 'getTransaction') return landed.get(params[0]) || null;
      throw new Error(`unexpected Solana RPC ${method}`);
    };
    const solTx = (payer, gain) => ({
      transaction: { message: { accountKeys: [payer, solFee, 'ComputeBudget111111111111111111111111111111', '11111111111111111111111111111111'] } },
      meta: { err: null, preBalances: ['5000000000', '1000000000', '1', '1'], postBalances: ['4000000000', String(1000000000n + gain), '1', '1'],
        preTokenBalances: [], postTokenBalances: [{ owner: solW, mint, uiTokenAmount: { amount: '1000000' } }], loadedAddresses: { writable: [], readonly: [] } },
    });
    const proposal = async () => {
      const id = crypto.randomUUID();
      await db.query(
        `INSERT INTO trade_proposals (id, account_id, wallet, chain, side, token, base, amount_usd, status, plan, calls, approved_at)
         VALUES ($1, $2, $3, 'solana', 'buy', $4, 'SOL', 1000, 'approved', $5, '{}', now())`,
        [id, p.E.id, solW, mint, JSON.stringify({ summary: { fee: { pct: 1, asset: 'SOL', usd: 10, raw: '66666666', recipient: solFee } } })],
      );
      return id;
    };
    // Someone else paid for it (a stranger's trade that paid RektBull): refused.
    const s1 = sig(); landed.set(s1, solTx(b58encode(crypto.randomBytes(32)), 66666666n));
    const id1 = await proposal();
    await proposals.submitted({ id: p.E.id, wallet: p.E.wallet }, id1, s1);
    await positions.tick();
    assert.match((await row(id1)).error, /wasn't signed by this wallet/);
    // The wallet's own, half the fee reached the fee wallet: half counts. The same signature again: refused.
    const s2 = sig(); landed.set(s2, solTx(solW, 33333333n));
    const id2 = await proposal(); const id3 = await proposal();
    await proposals.submitted({ id: p.E.id, wallet: p.E.wallet }, id2, s2);
    await proposals.submitted({ id: p.E.id, wallet: p.E.wallet }, id3, s2);
    await positions.tick();
    assert.deepStrictEqual([(await row(id2)).status, Number((await row(id2)).fee_paid_usd)], ['confirmed', 5]);
    assert.match((await row(id3)).error, /already confirmed this wallet's other trade/);
  });

  await t.test('(held) LI.FI: a stranger\'s identical-looking transfer (same token, amount and integrator, another sender) fails; EVM addresses compare in any case; a Solana recipient only exactly', async () => {
    const p = await pair({ solana: b58encode(crypto.randomBytes(32)) });
    const row0 = { from_chain: 'base', to_chain: 'solana', tx_hash: hashOf(), sender: p.E.wallet, recipient: p.E.solana_wallet, from_token: crosschain.CHAINS.base.tokens.USDC[0], amount_in: '100000000000', fee_amount: '500000000' };
    const ok = { status: 'DONE', substatus: 'COMPLETED', fromAddress: p.E.wallet.toUpperCase().replace('0X', '0x'), toAddress: p.E.solana_wallet, sending: { txHash: row0.tx_hash.toUpperCase().replace('0X', '0x'), amount: '100000000000', token: { address: row0.from_token.toUpperCase().replace('0X', '0x') } }, metadata: { integrator: 'rektbull' } };
    assert.strictEqual(crosschain.lifiMismatch(row0, ok), null);
    assert.match(crosschain.lifiMismatch(row0, { ...ok, fromAddress: '0x' + '99'.repeat(20) }), /sent from/);
    assert.match(crosschain.lifiMismatch(row0, { ...ok, toAddress: p.E.solana_wallet.toLowerCase() }), /delivered to/);
    assert.match(crosschain.lifiMismatch(row0, { ...ok, sending: { ...ok.sending, amount: undefined } }), /sending/);
    assert.match(crosschain.lifiMismatch(row0, { ...ok, metadata: undefined }), /integrator/);
  });
});
