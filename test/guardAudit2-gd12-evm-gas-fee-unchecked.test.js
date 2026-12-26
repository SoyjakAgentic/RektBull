/**
 * Signing guard audit GD-12: an EVM transaction's gas price comes from the API and the guard never reads it.
 *
 * public/trade.js sendCalls() adds `maxFeePerGas`/`maxPriorityFeePerGas` from the API's `fees` (and `gas` from each
 * call) to every eth_sendTransaction; public/guard.js evm() checks to/data/value/chainId/from only. On Solana the guard
 * caps the priority fee at RektBull's own 0.005 SOL (audit TD-2); on EVM a compromised API can set a priority fee that
 * spends the user's whole ETH balance on one transaction (paid to the block's producer).
 *
 * Expected (safe) behaviour asserted here: a priority fee over a pinned cap is refused, as on Solana.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');
const env = require('../src/config/env');
const guardPins = require('../src/pages/guardPins');
const { createGuard } = require('../public/guard');

const USER = '0x' + 'ab'.repeat(20);
const pins = JSON.parse(JSON.stringify(guardPins.build({ ...env })));
const g = createGuard({ pins, ethers, location: { host: 'rektbull.test', origin: 'https://rektbull.test', pathname: '/trade' } });

test('GD-12: a plain send to the user with a 10,000 gwei priority fee and a 10M gas limit is refused', async () => {
  const tx = { from: USER, to: USER, data: '0x', value: '0x1', gas: ethers.toQuantity(10_000_000n), maxFeePerGas: ethers.toQuantity(10_000n * 10n ** 9n), maxPriorityFeePerGas: ethers.toQuantity(10_000n * 10n ** 9n) };
  await assert.rejects(g.evm('eth_sendTransaction', [tx], { address: USER, chainId: 1 }), err => err.code === 'rb_guard',
    'the guard passed a transaction that may pay up to 100 ETH in gas');
});

test('GD-12: with no gas limit set (the wallet estimates it), the fee per gas is capped as for 1,000,000 gas', async () => {
  const send = gwei => g.evm('eth_sendTransaction', [{ from: USER, to: USER, data: '0x', value: '0x1', maxFeePerGas: ethers.toQuantity(gwei * 10n ** 9n), maxPriorityFeePerGas: ethers.toQuantity(10n ** 9n) }], { address: USER, chainId: 8453 });
  await send(12n); // a busy Base: 12 gwei × 1M = 0.012 ETH, within the 0.02 ETH cap
  await assert.rejects(send(25n), err => err.code === 'rb_guard' && /network fees/.test(err.message), '25 gwei × 1M = 0.025 ETH is over it');
});
