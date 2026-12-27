/**
 * Cross-chain swaps (trade/crosschain.js): the checks on real Relay and LI.FI quotes (fixtures saved from their APIs,
 * 30 November 2026), every way a quote is refused, which provider is chosen, and, with a database, the whole flow:
 * quote, simulation, sent, arrived, the fee earned with its Points, and the claim of Relay's fee balance, which only
 * the fee wallet's own signature completes.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const FEE_WALLET = '0x999999cf1046e68e36e1aa2e0e07105eddd1f08e';
const DB = process.env.TEST_DATABASE_URL;
Object.assign(process.env, { JWT_SECRET: 'test-secret', SWAP_FEE_WALLET_EVM: FEE_WALLET, RELAY_API_KEY: 'test-relay-key', CROSSCHAIN_FEE_BPS: '50', CROSSCHAIN_LIFI_MARGIN_BPS: '50', DATABASE_URL: DB || '' });
const { ethers } = require('ethers');
const xc = require('../src/trade/crosschain');
const relay = require('../src/providers/relay');
const lifi = require('../src/providers/lifi');
const rpc = require('../src/providers/rpc');

const fixture = name => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'crosschain', `${name}.json`), 'utf8'));
const U = '0xd8da6bf26964af9d7eed9e03e53415d37aa96045';
const SOL_U = 'GmaDrppBC7P5ARKV8g3djiwP89vz1jLK23V2GBjuAEGB';
const USDC_BASE = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';

const baseToArb = () => {
  const from = xc.tokenOf('base', 'USDC');
  return { fromChain: 'base', toChain: 'arbitrum', from, to: xc.tokenOf('arbitrum', 'ETH'), amount: 100000000n, sender: U, recipient: U, feeBps: 50, feeWallet: FEE_WALLET };
};
const solToBase = () => ({ fromChain: 'solana', toChain: 'base', from: xc.tokenOf('solana', 'SOL'), to: xc.tokenOf('base', 'USDC'), amount: 500000000n, sender: SOL_U, recipient: U, feeBps: 50, feeWallet: FEE_WALLET });
// LI.FI's quote as it reads with RektBull's fee set up on its portal: the integrator's share in the fee's feeSplit.
const lifiWithFee = (ours = '500000') => { const q = fixture('lifi_base_usdc_to_arbitrum_eth_nofee'); q.estimate.feeCosts[0].feeSplit.integratorFee = ours; return q; };
const refused = (fn, re) => assert.throws(fn, err => err.isTradeBlocked && re.test(err.message), `expected a refusal matching ${re}`);

test('tokens: by symbol, by address, the native coin; anything else is refused', () => {
  assert.deepStrictEqual(xc.tokenOf('base', 'usdc'), { address: USDC_BASE, symbol: 'USDC', decimals: 6, native: false });
  assert.strictEqual(xc.tokenOf('base', USDC_BASE.toUpperCase().replace('0X', '0x')).symbol, 'USDC');
  assert.strictEqual(xc.tokenOf('bsc', 'BNB').address, '0x0000000000000000000000000000000000000000');
  assert.strictEqual(xc.tokenOf('solana', 'SOL').address, '11111111111111111111111111111111');
  assert.strictEqual(xc.tokenOf('base', '0x' + 'ab'.repeat(20)).decimals, null, 'an unlisted token: its decimals are read from the chain');
  assert.throws(() => xc.tokenOf('base', 'not-a-token'), /isn't a token on Base/);
  assert.throws(() => xc.tokenOf('solana', '0x' + 'ab'.repeat(20)), /isn't a token on Solana/);
});

test('the requests: RektBull\'s fee to the fee wallet at 0.5%, to the user\'s own wallet; LI.FI on the reviewed bridges only', () => {
  const b = xc.relayBody(baseToArb());
  assert.deepStrictEqual(b.appFees, [{ recipient: FEE_WALLET, fee: '50' }]);
  assert.strictEqual(b.recipient, U); assert.strictEqual(b.refundTo, U); assert.strictEqual(b.tradeType, 'EXACT_INPUT');
  const p = xc.lifiParams(baseToArb());
  assert.strictEqual(p.fee, 0.005); assert.strictEqual(p.toAddress, U); assert.strictEqual(p.integrator, 'rektbull');
  assert.match(p.allowBridges, /^across,stargateV2,/); assert.ok(!p.allowBridges.includes('layerswap'));
});

test('Relay: a real quote passes every check (Base USDC to Arbitrum ETH, and Solana SOL to Base USDC)', () => {
  const p = xc.checkRelay(fixture('relay_base_usdc_to_arbitrum_eth'), baseToArb());
  assert.strictEqual(p.provider, 'relay');
  assert.strictEqual(p.fee.amount, '500000', '0.5% of 100 USDC');
  assert.strictEqual(p.fee.symbol, 'USDC');
  assert.deepStrictEqual(p.calls.map(c => [c.step, c.to]), [['approve', USDC_BASE], ['deposit', '0x4cd00e387622c35bddb9b4c962c136462338bc31']]);
  assert.deepStrictEqual(p.checks.map(c => c.check), ['recipient', 'fee', 'contracts']);
  assert.ok(p.checks.every(c => c.source), 'every check names its source');

  const s = xc.checkRelay(fixture('relay_solana_sol_to_base_usdc'), solToBase());
  assert.strictEqual(s.fee.amount, '2500000', '0.5% of 0.5 SOL');
  assert.strictEqual(s.calls.instructions.length, 1);
  assert.strictEqual(s.calls.instructions[0].programId, xc.RELAY_SOLANA_DEPOSITORY);
});

test('Relay: refused when it pays anyone else, hides or changes the fee, or calls another contract', () => {
  const x = baseToArb();
  const q = () => fixture('relay_base_usdc_to_arbitrum_eth');
  const dep = j => j.steps.find(s => s.id === 'deposit').items[0].data;
  const appr = j => j.steps.find(s => s.id === 'approve').items[0].data;
  const ATTACKER = '0x000000000000000000000000000000000000dead';
  refused(() => { const j = q(); j.details.recipient = ATTACKER; return xc.checkRelay(j, x); }, /not your own wallet/);
  refused(() => { const j = q(); j.protocol.v2.orderData.output.payments[0].recipient = ATTACKER; return xc.checkRelay(j, x); }, /order pays .* not your own wallet/);
  refused(() => { const j = q(); j.protocol.v2.orderData.inputs[0].refunds[0].recipient = ATTACKER; return xc.checkRelay(j, x); }, /refunds to .* not your own wallet/);
  refused(() => { const j = q(); j.details.sender = ATTACKER; return xc.checkRelay(j, x); }, /not your wallet/);
  refused(() => { const j = q(); j.details.currencyIn.amount = '200000000'; return xc.checkRelay(j, x); }, /different amount/);
  refused(() => { const j = q(); delete j.fees.app; return xc.checkRelay(j, x); }, /doesn't show RektBull's fee/);
  refused(() => { const j = q(); j.fees.app.amountUsd = '0'; return xc.checkRelay(j, x); }, /doesn't show RektBull's fee/);
  refused(() => { const j = q(); j.fees.app.amount = '5000000'; j.fees.app.amountUsd = '5'; return xc.checkRelay(j, x); }, /not RektBull's 0.5%/);
  refused(() => { const j = q(); j.fees.app.amount = '50000'; j.fees.app.amountUsd = '0.05'; return xc.checkRelay(j, x); }, /not RektBull's 0.5%/);
  refused(() => { const j = q(); dep(j).to = ATTACKER; return xc.checkRelay(j, x); }, /not Relay's Depository/);
  refused(() => { const j = q(); appr(j).data = new ethers.Interface(['function approve(address,uint256)']).encodeFunctionData('approve', [ATTACKER, 100000000n]); return xc.checkRelay(j, x); }, /approval to .* not Relay's Depository/);
  refused(() => { const j = q(); appr(j).data = new ethers.Interface(['function approve(address,uint256)']).encodeFunctionData('approve', ['0x4cd00e387622c35bddb9b4c962c136462338bc31', ethers.MaxUint256]); return xc.checkRelay(j, x); }, /approve more than/);
  refused(() => { const j = q(); appr(j).data = new ethers.Interface(['function transfer(address,uint256)']).encodeFunctionData('transfer', [ATTACKER, 1n]); return xc.checkRelay(j, x); }, /not Relay's Depository/);
  refused(() => { const j = q(); dep(j).value = '1'; return xc.checkRelay(j, x); }, /deposit spends another token or amount than you asked/);
  refused(() => { const j = q(); dep(j).chainId = 1; return xc.checkRelay(j, x); }, /on chain 1, not Base/);
  refused(() => { const j = q(); dep(j).from = ATTACKER; return xc.checkRelay(j, x); }, /from another wallet/);
  refused(() => { const j = q(); j.steps[0].kind = 'signature'; return xc.checkRelay(j, x); }, /asks for a signature/);
  refused(() => { const j = q(); j.steps = []; return xc.checkRelay(j, x); }, /nothing to send/);
  // Solana: only Relay's Depository, only the user signs.
  const s = solToBase();
  const sq = () => fixture('relay_solana_sol_to_base_usdc');
  refused(() => { const j = sq(); j.steps[0].items[0].data.instructions[0].programId = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'; return xc.checkRelay(j, s); }, /not Relay's Depository/);
  refused(() => { const j = sq(); j.steps[0].items[0].data.instructions[0].keys[0].isSigner = true; return xc.checkRelay(j, s); }, /another signer/);
  refused(() => { const j = sq(); j.details.recipient = 'Dodg2HifwU8rmaVVyMyUZDGTRbqAJTyVYxXPwcbNpBKc'; return xc.checkRelay(j, s); }, /not your own wallet/);
});

test('Relay v3\'s shape: data on the step itself, fees in usd, is read the same way', () => {
  const j = fixture('relay_base_usdc_to_arbitrum_eth');
  j.steps = j.steps.map(st => ({ id: st.id, kind: st.kind, data: st.items[0].data }));
  j.fees = { app: { usd: j.fees.app.amountUsd, amount: j.fees.app.amount, amountFormatted: j.fees.app.amountFormatted }, execution: { usd: '0.05' }, platform: { usd: '0.04' }, currency: j.fees.app.currency };
  const p = xc.checkRelay(j, baseToArb());
  assert.strictEqual(p.fee.amount, '500000'); assert.strictEqual(p.fee.symbol, 'USDC');
  assert.strictEqual(p.calls.length, 2);
  assert.ok(Math.abs(p.provider_fee.usd - 0.09) < 1e-9);
});

test('LI.FI: a real quote with RektBull\'s share passes; refused without it, or to anyone else, or off the reviewed bridges', () => {
  const x = baseToArb();
  const p = xc.checkLifi(lifiWithFee(), x);
  assert.strictEqual(p.provider, 'lifi');
  assert.deepStrictEqual(p.calls.map(c => [c.step, c.to]), [['approve', USDC_BASE], ['swap', xc.LIFI_DIAMOND]]);
  assert.deepStrictEqual(new ethers.Interface(['function approve(address,uint256)']).decodeFunctionData('approve', p.calls[0].data).map(String), [ethers.getAddress(xc.LIFI_DIAMOND), '100000000']);
  assert.strictEqual(p.fee.amount, '500000');
  const kept = xc.checkLifi(lifiWithFee('400000'), x);
  assert.strictEqual(kept.fee.lifi_keeps, '100000', 'what LI.FI keeps of RektBull\'s fee is shown');

  refused(() => xc.checkLifi(fixture('lifi_base_usdc_to_arbitrum_eth_nofee'), x), /doesn't show RektBull's fee/);
  refused(() => xc.checkLifi(lifiWithFee('600000'), x), /more than RektBull's fee/);
  refused(() => { const q = lifiWithFee(); q.action.toAddress = '0x000000000000000000000000000000000000dead'; return xc.checkLifi(q, x); }, /not your own wallet/);
  refused(() => { const q = lifiWithFee(); q.includedSteps.find(s => s.type === 'cross').tool = 'layerswap'; return xc.checkLifi(q, x); }, /layerswap, which RektBull hasn't reviewed/);
  refused(() => { const q = lifiWithFee(); q.transactionRequest.to = '0x000000000000000000000000000000000000dead'; return xc.checkLifi(q, x); }, /not LI.FI's own contract/);
  refused(() => { const q = lifiWithFee(); q.estimate.approvalAddress = '0x000000000000000000000000000000000000dead'; return xc.checkLifi(q, x); }, /approval to .* not its own contract/);
  refused(() => { const q = lifiWithFee(); q.transactionRequest.value = '0x1'; return xc.checkLifi(q, x); }, /sends coins with a token swap/);
  refused(() => { const q = lifiWithFee(); q.estimate.feeCosts[0].feeSplit.recipients.push({ name: 'someone', type: 'SHARED', fee: '1', walletAddress: '0x000000000000000000000000000000000000dead' }); return xc.checkLifi(q, x); }, /not RektBull's fee wallet/);
  refused(() => { const q = lifiWithFee(); q.action.fromAmount = '1'; return xc.checkLifi(q, x); }, /different amount/);
});

test('choosing: Relay first; LI.FI only when Relay can\'t, or delivers more than 0.5% less', () => {
  const plan = (provider, out) => ({ ok: true, plan: { provider, expected_out: String(out) } });
  assert.strictEqual(xc.choose(plan('relay', 1000), plan('lifi', 1004)).chosen.plan.provider, 'relay', 'LI.FI 0.4% better: still Relay');
  assert.strictEqual(xc.choose(plan('relay', 1000), plan('lifi', 1006)).chosen.plan.provider, 'lifi', 'LI.FI 0.6% better: LI.FI');
  assert.strictEqual(xc.choose(plan('relay', 1000), plan('lifi', 900)).chosen.plan.provider, 'relay');
  assert.match(xc.choose({ ok: false, why: 'Relay couldn\'t quote it' }, plan('lifi', 1)).why, /^LI.FI, because Relay couldn't quote it/);
  assert.match(xc.choose(plan('relay', 1), { ok: false, why: 'no route' }).why, /^Relay first/);
  assert.strictEqual(xc.choose({ ok: false, why: 'a' }, { ok: false, why: 'b' }), null);
});

test('the whole flow: quote, simulation, sent, arrived, the fee and its Points; the fee claim needs the fee wallet\'s own signature', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  t.after(() => db.getPool().end());
  const { rows: [acct] } = await db.query('INSERT INTO accounts (wallet, solana_wallet) VALUES ($1, $2) RETURNING *', [U, SOL_U]);
  const { rows: [noSol] } = await db.query('INSERT INTO accounts (wallet) VALUES ($1) RETURNING *', ['0x' + '12'.repeat(20)]);

  const relayCalls = [];
  let relayStatus = 'pending';
  relay.setTransport(async (method, p, { body, params } = {}) => {
    relayCalls.push({ method, p, body, params });
    if (p === '/quote/v3') { const q = fixture(body.originChainId === 792703809 ? 'relay_solana_sol_to_base_usdc' : 'relay_base_usdc_to_arbitrum_eth'); return q; }
    if (p === '/intents/status/v3') return { status: relayStatus, txHashes: relayStatus === 'success' ? ['0x' + 'cd'.repeat(32)] : [] };
    if (p.endsWith('/balances')) return { balances: [{ currency: { chainId: 8453, address: USDC_BASE, symbol: 'USDC' }, amount: '500000', amountFormatted: '0.5', amountUsd: '0.5' }], totalBalanceUsd: '0.5', availableBalanceUsd: '0.5' };
    if (p.endsWith('/claim')) return { steps: [{ id: 'authorize', kind: 'signature', items: [{ status: 'incomplete', data: { sign: { signatureKind: 'eip191', message: '0x' + 'a3'.repeat(32) }, post: { endpoint: '/execute/permits', method: 'POST', body: { kind: 'claim', requestId: '0x' + 'a3'.repeat(32) } } } }] }] };
    if (p === '/execute/permits') return { message: 'ok' };
    throw new Error(`unexpected Relay call ${p}`);
  });
  lifi.setTransport(async (p, params) => {
    if (p === '/v1/quote') return lifiWithFee(String(BigInt(params.fromAmount) * 50n / 10000n));
    if (p.startsWith('/v1/integrators/')) return { feeBalances: [] };
    throw new Error(`unexpected LI.FI call ${p}`);
  });
  const simulated = [];
  const realEvm = rpc.evmRpc;
  rpc.evmRpc = async (chain, method, params) => {
    if (method === 'eth_simulateV1') { simulated.push({ chain, calls: params[0].blockStateCalls[0].calls }); return [{ calls: params[0].blockStateCalls[0].calls.map(() => ({ status: '0x1' })) }]; }
    if (method === 'eth_call') return ethers.toBeHex(0n, 32); // no allowance yet
    throw new Error(`unexpected RPC ${method}`);
  };
  t.after(() => { rpc.evmRpc = realEvm; });

  // Relay and LI.FI quote within the margin: Relay, simulated, recorded.
  const q = await xc.quote(acct, { from_chain: 'base', to_chain: 'arbitrum', from_token: 'USDC', to_token: 'ETH', amount: '100' });
  assert.strictEqual(q.provider, 'relay');
  assert.strictEqual(q.recipient, U);
  assert.strictEqual(q.fees.rektbull.amount, '500000');
  assert.deepStrictEqual(q.checks.map(c => c.check), ['recipient', 'fee', 'contracts', 'simulation']);
  assert.strictEqual(simulated.at(-1).chain, 'base');
  assert.ok(simulated.at(-1).calls.every(c => c.from === U), 'simulated from the user\'s own wallet');
  assert.strictEqual(q.calls.chain_id, '0x2105');
  const sentBody = relayCalls.find(c => c.p === '/quote/v3').body;
  assert.deepStrictEqual(sentBody.appFees, [{ recipient: FEE_WALLET, fee: '50' }]);
  assert.strictEqual(sentBody.recipient, U, 'the recipient comes from the account, never the request');

  // A request can't name another recipient: there's no field for one, and the account's wallet is used.
  const q2 = await xc.quote(acct, { from_chain: 'base', to_chain: 'arbitrum', from_token: 'USDC', to_token: 'ETH', amount: '100', recipient: '0x000000000000000000000000000000000000dead' });
  assert.strictEqual(q2.recipient, U);
  // No Solana wallet linked: nothing can be sent to Solana.
  await assert.rejects(xc.quote(noSol, { from_chain: 'base', to_chain: 'solana', from_token: 'USDC', to_token: 'SOL', amount: '10' }), /Link a Solana wallet/);
  await assert.rejects(xc.quote(acct, { from_chain: 'base', to_chain: 'base', from_token: 'USDC', to_token: 'ETH', amount: '1' }), /same chain/);

  // A simulation that fails: refused, nothing recorded as quoted.
  rpc.evmRpc = async (chain, method, params) => (method === 'eth_simulateV1' ? [{ calls: params[0].blockStateCalls[0].calls.map((c, i) => ({ status: i ? '0x0' : '0x1', error: i ? { message: 'transfer amount exceeds balance' } : undefined })) }] : ethers.toBeHex(0n, 32));
  await assert.rejects(xc.quote(acct, { from_chain: 'base', to_chain: 'arbitrum', from_token: 'USDC', to_token: 'ETH', amount: '100' }), /In a simulation this swap fails at its deposit step \(transfer amount exceeds balance\)/);
  rpc.evmRpc = async (chain, method, params) => (method === 'eth_simulateV1' ? [{ calls: params[0].blockStateCalls[0].calls.map(() => ({ status: '0x1' })) }] : ethers.toBeHex(0n, 32));

  // Without Relay's key: LI.FI, with its approval and its fee.
  const key = process.env.RELAY_API_KEY;
  require('../src/config/env').relayApiKey = '';
  const l = await xc.quote(acct, { from_chain: 'base', to_chain: 'arbitrum', from_token: 'USDC', to_token: 'ETH', amount: '100' });
  require('../src/config/env').relayApiKey = key;
  assert.strictEqual(l.provider, 'lifi');
  assert.match(l.why, /^LI.FI, because Relay needs an API key/);
  assert.deepStrictEqual(l.calls.calls.map(c => c.step), ['approve', 'swap']);

  // Sent, then arrived: the fee is earned once, with its Points.
  await assert.rejects(xc.submitted(acct, q.id, 'nope'), /tx_hash must be a transaction hash/);
  await assert.rejects(xc.submitted(noSol, q.id, '0x' + 'ab'.repeat(32)), /swap not found/);
  const s = await xc.submitted(acct, q.id, '0x' + 'AB'.repeat(32));
  assert.strictEqual(s.status, 'submitted'); assert.strictEqual(s.tx_hash, '0x' + 'ab'.repeat(32));
  await assert.rejects(xc.submitted(acct, q.id, '0x' + 'ef'.repeat(32)), /this swap is submitted/);
  assert.strictEqual((await xc.get(acct, q.id)).status, 'submitted');
  relayStatus = 'success';
  await db.query('UPDATE crosschain_swaps SET checked_at = NULL WHERE id = $1', [q.id]);
  assert.strictEqual(await xc.refreshOpen(), 1);
  const done = await xc.get(acct, q.id);
  assert.strictEqual(done.status, 'success'); assert.strictEqual(done.dest_tx_hash, '0x' + 'cd'.repeat(32));
  assert.match(done.dest_tx_url, /^https:\/\/arbiscan\.io\/tx\//);
  const { rows: pts } = await db.query(`SELECT * FROM reward_points WHERE source = 'crosschain' AND ref = $1`, [q.id]);
  assert.strictEqual(pts.length, 1, 'RektBull Points for the fee, once');

  // An old quote can't be sent.
  await db.query(`UPDATE crosschain_swaps SET created_at = now() - interval '11 minutes' WHERE id = $1`, [q2.id]);
  await assert.rejects(xc.submitted(acct, q2.id, '0x' + '99'.repeat(32)), /over 10 minutes old/);

  // The admin panel: the fee earned, Relay's balance, and a claim only the fee wallet's own signature completes.
  const fees = require('../src/trade/crosschainFees');
  const sum = await fees.summary();
  assert.strictEqual(sum.providers.relay.success.swaps, 1);
  assert.ok(sum.providers.relay.success.fee_usd > 0.49);
  assert.strictEqual(sum.relay_balance.balances[0].symbol, 'USDC');
  const c = await fees.claimStart('0xadmin', { chain_id: 8453, currency: USDC_BASE });
  assert.strictEqual(c.recipient, FEE_WALLET); assert.strictEqual(c.sign_raw, true);
  assert.strictEqual(relayCalls.find(x => x.p.endsWith('/claim')).body.recipient, FEE_WALLET, 'the payout goes to the fee wallet, always');
  const someone = ethers.Wallet.createRandom();
  await assert.rejects(fees.claimFinish({ request_id: c.request_id, signature: await someone.signMessage(ethers.getBytes(c.message)) }), /not the fee wallet/);
  assert.ok(!relayCalls.some(x => x.p === '/execute/permits'), 'a wrong signature never reaches Relay');
  // The fee wallet's own signature, over the raw 32 bytes as Relay's SDK signs it.
  const feeKey = ethers.Wallet.createRandom();
  require('../src/config/env').swapFeeWalletEvm = feeKey.address.toLowerCase();
  const c2 = await fees.claimStart('0xadmin', { chain_id: 8453, currency: USDC_BASE });
  const sig = await feeKey.signMessage(ethers.getBytes(c2.message));
  const out = await fees.claimFinish({ request_id: c2.request_id, signature: sig });
  assert.strictEqual(out.sent, true); assert.strictEqual(out.to, feeKey.address.toLowerCase());
  const posted = relayCalls.find(x => x.p === '/execute/permits');
  assert.strictEqual(posted.params.signature, sig); assert.deepStrictEqual(posted.body, { kind: 'claim', requestId: '0x' + 'a3'.repeat(32) });
  await assert.rejects(fees.claimFinish({ request_id: c2.request_id, signature: sig }), /already sent/);
  require('../src/config/env').swapFeeWalletEvm = FEE_WALLET;
  assert.throws(() => relay.postSigned('/somewhere/else', {}, sig), /not \/execute\/permits/);
});
