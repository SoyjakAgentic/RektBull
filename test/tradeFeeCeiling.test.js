/**
 * The EVM fee offered for Fast and Fastest comes from a third-party RPC's eth_feeHistory, so it has a ceiling per
 * chain the RPC can't lift (audit TD-6): over it, the page offers nothing and the wallet chooses the fee.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

Object.assign(process.env, { JWT_SECRET: 'test-secret', TRADING_ENABLED: 'true' });
const rpc = require('../src/providers/rpc');

const GWEI = 10n ** 9n;
const history = gwei => ({ baseFeePerGas: Array(21).fill('0x' + (20n * GWEI).toString(16)), reward: Array.from({ length: 20 }, () => ['0x' + (gwei * GWEI).toString(16), '0x' + (gwei * 2n * GWEI).toString(16)]) });

test('the EVM fee offered for Fast has a ceiling the RPC can\'t lift', async t => {
  const real = rpc.evmRpc;
  t.after(() => { rpc.evmRpc = real; });
  const fees = require('../src/trade/fees');
  let answer;
  rpc.evmRpc = async (_chain, method) => { assert.equal(method, 'eth_feeHistory'); return answer; };

  // A fee history saying blocks paid 5,000 gwei of priority fee: nothing offered (1.5 ETH on a 300,000-gas swap).
  answer = history(5000n);
  const over = await fees.suggest('ethereum', 'fast');
  assert.equal(over.max_priority_fee_per_gas, undefined, JSON.stringify(over));
  assert.match(over.none, /over RektBull's most for ethereum \(10 gwei\), so your wallet chooses the fee/);

  // An ordinary one is offered, with its source (another chain: the fee history is cached per chain).
  answer = history(2n);
  const ok = await fees.suggest('bsc', 'fast');
  assert.equal(BigInt(ok.max_priority_fee_per_gas), 2n * GWEI);
  assert.equal(BigInt(ok.max_fee_per_gas), 42n * GWEI);
  assert.match(ok.source, /eth_feeHistory/);
});

test('every EVM trading chain that takes a priority fee has a ceiling, and it costs little at 300,000 gas', () => {
  const fees = require('../src/trade/fees');
  const { TRADE_CHAINS } = require('../src/trade/chains');
  for (const chain of Object.keys(TRADE_CHAINS)) {
    if (chain === 'solana' || chain === 'arbitrum' || chain === 'robinhood') continue; // no priority fee offered
    assert.ok(fees.PRIORITY_CEILING_GWEI[chain] > 0, `${chain} has a ceiling`);
  }
  assert.ok(BigInt(fees.PRIORITY_CEILING_GWEI.ethereum) * GWEI * 300_000n <= 5n * 10n ** 15n, 'Ethereum: at most 0.005 ETH, as Solana\'s 0.005 SOL');
});
