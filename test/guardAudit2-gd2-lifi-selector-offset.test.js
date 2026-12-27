/**
 * Signing guard audit GD-2: LI.FI's calldata is read as "BridgeData first" whatever function it calls.
 *
 * public/guard.js KINDS.lifi and src/trade/crosschain.js checkLifi both decode `data.slice(10)` as a lone
 * ILiFi.BridgeData, for ANY selector, taking the first word as the tuple's offset. LI.FI's Diamond also has facets
 * whose first argument is NOT BridgeData: GenericSwapFacetV3's single-chain swaps start with `bytes32 _transactionId`
 * and name their own `_receiver`. A LI.FI quote (from a compromised or malicious LI.FI API, which checkLifi is there to
 * catch) can call such a function with `_receiver` = the attacker and `_transactionId` = an offset pointing at a
 * well-formed BridgeData appended after the real arguments (Solidity ignores trailing calldata). Both layers read that
 * decoy, see the user as receiver, a reviewed bridge and RektBull's integrator, and pass the transaction.
 *
 * Expected (safe) behaviour asserted here: the guard and checkLifi refuse a call whose selector isn't a bridge facet's
 * (or whose BridgeData isn't at the canonical head offset 0x20).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const FEE_WALLET = '0x999999cf1046e68e36e1aa2e0e07105eddd1f08e';
Object.assign(process.env, { JWT_SECRET: 'test-secret', SWAP_FEE_WALLET_EVM: FEE_WALLET, RELAY_API_KEY: 'test-relay-key', CROSSCHAIN_FEE_BPS: '50', CROSSCHAIN_LIFI_MARGIN_BPS: '50' });
const { ethers } = require('ethers');
const env = require('../src/config/env');
const xc = require('../src/trade/crosschain');
const guardPins = require('../src/pages/guardPins');
const { createGuard } = require('../public/guard');

const addr = n => '0x' + n.repeat(20);
const USER = addr('ab');
const EVIL = addr('66');
const USDC_BASE = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const WETH_BASE = '0x4200000000000000000000000000000000000006';
const UNISWAP_ROUTER = '0x2626664c2603336e57b271c5c0b26f421741e481'; // an allowlisted DEX on LI.FI's Diamond (any will do)

const BD = 'tuple(bytes32 transactionId, string bridge, string integrator, address referrer, address sendingAssetId, address receiver, uint256 minAmount, uint256 destinationChainId, bool hasSourceSwaps, bool hasDestinationCall)';
const coder = ethers.AbiCoder.defaultAbiCoder();
// LI.FI GenericSwapFacetV3 (single-chain swap, no BridgeData): the swap's output goes to `_receiver`.
const GENERIC = new ethers.Interface([
  'function swapTokensSingleV3ERC20ToERC20(bytes32 _transactionId, string _integrator, string _referrer, address _receiver, uint256 _minAmountOut, (address callTo, address approveTo, address sendingAssetId, address receivingAssetId, uint256 fromAmount, bytes callData, bool requiresDeposit) _swapData)',
]);
const UNI = new ethers.Interface(['function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96)) payable returns (uint256)']);

/** A GenericSwapFacetV3 call paying `receiver`, with `decoy` (a BridgeData) appended and pointed at by _transactionId. */
function decoyCall(receiver, decoy, amount) {
  const swap = [UNISWAP_ROUTER, UNISWAP_ROUTER, USDC_BASE, WETH_BASE, amount,
    UNI.encodeFunctionData('exactInputSingle', [[USDC_BASE, WETH_BASE, 500, receiver, amount, 1n, 0n]]), true];
  const args = txId => [txId, env.lifiIntegrator, '', receiver, 1n, swap];
  const head = GENERIC.encodeFunctionData('swapTokensSingleV3ERC20ToERC20', args(ethers.ZeroHash));
  const offset = (head.length - 10) / 2; // where the appended tuple starts, counted from the end of the selector
  const body = coder.encode([BD], [decoy]).slice(2 + 64); // the tuple, without its own head word
  const data = GENERIC.encodeFunctionData('swapTokensSingleV3ERC20ToERC20', args(ethers.toBeHex(offset, 32))) + body;
  // What the Diamond runs: GenericSwapFacetV3 with the attacker as receiver (trailing bytes are ignored by Solidity).
  const real = GENERIC.decodeFunctionData('swapTokensSingleV3ERC20ToERC20', data);
  assert.equal(real[3].toLowerCase(), receiver);
  // What both checks read: the decoy.
  const read = coder.decode([BD], '0x' + data.slice(10), true)[0];
  assert.equal(read.receiver.toLowerCase(), decoy[5].toLowerCase());
  return data;
}

const fixture = () => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'crosschain', 'lifi_base_usdc_to_arbitrum_eth_nofee.json'), 'utf8'));
const U = '0xd8da6bf26964af9d7eed9e03e53415d37aa96045';
const baseToArb = () => ({ fromChain: 'base', toChain: 'arbitrum', from: xc.tokenOf('base', 'USDC'), to: xc.tokenOf('arbitrum', 'ETH'), amount: 100000000n, sender: U, recipient: U, feeBps: 50, feeWallet: FEE_WALLET });
const { lifiWithFee } = require('./helpers/lifiQuote'); // the real quote, its transaction paying RektBull's fee

test('GD-2 server (checkLifi): a GenericSwapFacetV3 swap to an attacker, with a decoy BridgeData, is refused', () => {
  const q = lifiWithFee();
  xc.checkLifi(q, baseToArb()); // control: the real quote passes
  const real = coder.decode([BD], '0x' + q.transactionRequest.data.slice(10), true)[0];
  q.transactionRequest.data = decoyCall(EVIL, [...real], 100000000n); // the real quote's own BridgeData, as the decoy
  assert.throws(() => xc.checkLifi(q, baseToArb()), err => err.isTradeBlocked,
    'checkLifi accepted a LI.FI transaction whose function pays the attacker (it read a decoy BridgeData)');
});

test('GD-2 guard: a GenericSwapFacetV3 swap to an attacker, with a decoy BridgeData naming the user, is refused', async () => {
  const pins = JSON.parse(JSON.stringify(guardPins.build({ ...env, swapFeeWalletEvm: FEE_WALLET })));
  assert.equal(pins.evm[8453].contracts[xc.LIFI_DIAMOND].kind, 'lifi');
  const g = createGuard({ pins, ethers, location: { host: 'rektbull.test', origin: 'https://rektbull.test', pathname: '/trade' } });
  const send = data => g.evm('eth_sendTransaction', [{ from: USER, to: xc.LIFI_DIAMOND, data, value: '0x0' }], { address: USER, chainId: 8453 });
  const decoy = [ethers.ZeroHash, 'mayan', env.lifiIntegrator, ethers.ZeroAddress, USDC_BASE, USER, 1n, 42161n, false, false];
  // control: the real quote (a Mayan bridge with LI.FI's fee step), for the user, passes
  await send(lifiWithFee('500000', { feeWallet: FEE_WALLET, bridge: { receiver: USER }, mayan: { refundRecipient: USER } }).transactionRequest.data);
  await assert.rejects(send(decoyCall(EVIL, decoy, 100000000n)), err => err.code === 'rb_guard',
    'the guard passed a LI.FI call whose function pays the attacker (it read a decoy BridgeData)');
});
