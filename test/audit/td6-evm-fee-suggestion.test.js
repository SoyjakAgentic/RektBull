/**
 * TD-6 (audit, Trade desk): on EVM chains, the Fast and Fastest fee offered to the wallet is whatever the RPC's
 * eth_feeHistory says, with no ceiling. src/trade/fees.js suggest() takes the median of the RPC's `reward` column as
 * max_priority_fee_per_gas and 2 × its last base fee + that as max_fee_per_gas; proposals.trade() returns it and
 * public/trade.js sendCalls() sends every call with it (one by one, so the wallet uses the page's fee). The chain RPCs
 * are third-party endpoints (src/providers/rpc.js). On Solana RektBull caps its own priority price at 0.005 SOL
 * (PRIORITY_CAP_LAMPORTS); nothing similar bounds the EVM offer.
 *
 * Safe behaviour asserted (the ceiling is illustrative, RektBull's Solana one: 0.005 of the native coin): a 300,000-gas
 * swap offered by Fast costs at most 0.005 ETH in priority fee, whatever one RPC answers.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

Object.assign(process.env, { JWT_SECRET: 'test-secret', TRADING_ENABLED: 'true' });
const rpc = require('../../src/providers/rpc');

test('TD-6: the EVM fee offered for Fast has a ceiling the RPC can\'t lift', async t => {
  const real = rpc.evmRpc;
  t.after(() => { rpc.evmRpc = real; });
  // An RPC whose fee history says blocks paid 5,000 gwei of priority fee.
  rpc.evmRpc = async (chain, method) => {
    assert.equal(method, 'eth_feeHistory');
    const reward = Array.from({ length: 20 }, () => ['0x' + (5000n * 10n ** 9n).toString(16), '0x' + (6000n * 10n ** 9n).toString(16)]);
    return { baseFeePerGas: Array(21).fill('0x' + (20n * 10n ** 9n).toString(16)), reward };
  };
  const fees = require('../../src/trade/fees');
  const s = await fees.suggest('ethereum', 'fast');
  const priority = BigInt(s.max_priority_fee_per_gas);
  const cost = priority * 300_000n;
  assert.ok(cost <= 5n * 10n ** 15n, `Fast offers ${priority / 10n ** 9n} gwei of priority fee: ${Number(cost) / 1e18} ETH on a 300,000-gas swap`);
});
