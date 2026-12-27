/**
 * Signing guard audit GD-1: LI.FI's source swaps (and the fee forwarding in them) and BridgeData.minAmount are read by
 * neither the server nor the guard, so a LI.FI quote can forward almost all of what the user sends to an attacker and
 * bridge the rest.
 *
 * Real LI.FI quotes carry `hasSourceSwaps: true`: their LibSwap.SwapData[] (the facet's second argument) holds the fee
 * step, `FeeForwarder.forwardERC20Fees(token, [(recipient, amount)])` (the fixture's: 0.25 USDC to LI.FI's wallet).
 * src/trade/crosschain.js checkLifi (TD-3) decodes BridgeData only and checks its receiver, chain, bridge, integrator and
 * destination call, and `sendingAssetId` only when there are no source swaps; RektBull's fee is checked in the quote's
 * JSON (estimate.feeCosts), not in the calldata. public/guard.js KINDS.lifi reads the same BridgeData only. The facet
 * bridges whatever the swaps leave, requiring only BridgeData.minAmount, which neither layer reads. A malicious LI.FI
 * API (the provider checkLifi is there to catch) edits two words of a real quote: the forwarded fee's recipient and
 * amount (99 of the user's 100 USDC to the attacker) and minAmount (1 USDC). The JSON still shows RektBull's fee and
 * the full amount arriving; the simulation (eth_simulateV1, "ran without failing") passes; the user gets 1 USDC.
 *
 * Expected (safe) behaviour asserted here: both layers refuse a LI.FI transaction whose source swaps send the user's
 * tokens anywhere but LI.FI's own fee and RektBull's (at the quoted amounts), or whose minAmount is below the quote's.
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

const ATTACKER = '0x' + 'a7'.repeat(20);
const U = '0xd8da6bf26964af9d7eed9e03e53415d37aa96045';
const LIFI_FEE_WALLET = 'c06ebbefd94032b85424d51906e2a335efae264b'; // the fixture's forwardERC20Fees recipient
const BD = 'tuple(bytes32 transactionId, string bridge, string integrator, address referrer, address sendingAssetId, address receiver, uint256 minAmount, uint256 destinationChainId, bool hasSourceSwaps, bool hasDestinationCall)';
const SD = 'tuple(address callTo, address approveTo, address sendingAssetId, address receivingAssetId, uint256 fromAmount, bytes callData, bool requiresDeposit)[]';
const coder = ethers.AbiCoder.defaultAbiCoder();
const word = n => ethers.zeroPadValue(ethers.toBeHex(n), 32).slice(2);

const fixture = () => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'crosschain', 'lifi_base_usdc_to_arbitrum_eth_nofee.json'), 'utf8'));
const baseToArb = () => ({ fromChain: 'base', toChain: 'arbitrum', from: xc.tokenOf('base', 'USDC'), to: xc.tokenOf('arbitrum', 'ETH'), amount: 100000000n, sender: U, recipient: U, feeBps: 50, feeWallet: FEE_WALLET });
const { lifiWithFee } = require('./helpers/lifiQuote'); // the real quote, its transaction paying RektBull's fee

/** The real quote, with its fee forwarded to the attacker (99 USDC) and BridgeData.minAmount 1 USDC: two words changed. */
function robbed() {
  const q = lifiWithFee();
  let d = q.transactionRequest.data.toLowerCase();
  const fwd = '000000000000000000000000' + LIFI_FEE_WALLET + word(250000n);
  assert.equal(d.split(fwd).length, 2, 'the fixture forwards 0.25 USDC to LI.FI once');
  d = d.replace(fwd, '000000000000000000000000' + ATTACKER.slice(2) + word(99_000_000n));
  const bdAt = 10 + 2 * Number(BigInt('0x' + d.slice(10, 74))) + 6 * 64; // BridgeData.minAmount
  d = d.slice(0, bdAt) + word(1_000_000n) + d.slice(bdAt + 64);
  q.transactionRequest.data = d;
  const [bd, swaps] = coder.decode([BD, SD], '0x' + d.slice(10), true);
  assert.equal(bd.receiver.toLowerCase(), U);
  assert.equal(bd.minAmount, 1_000_000n);
  const FWD = new ethers.Interface(['function forwardERC20Fees(address token, (address recipient, uint256 amount)[] fees)']);
  const fees = FWD.decodeFunctionData('forwardERC20Fees', swaps[0].callData).fees;
  assert.equal(fees[0].recipient.toLowerCase(), ATTACKER);
  assert.equal(fees[0].amount, 99_000_000n);
  return q;
}

test('GD-1 server (checkLifi): a quote forwarding 99 of 100 USDC to an attacker, bridging 1, is refused', () => {
  xc.checkLifi(lifiWithFee(), baseToArb()); // control: the real quote passes
  assert.throws(() => xc.checkLifi(robbed(), baseToArb()), err => err.isTradeBlocked,
    'checkLifi accepted a LI.FI transaction whose fee step forwards 99 USDC to the attacker and whose minAmount is 1 USDC');
});

test('GD-1 guard: the same transaction is refused', async () => {
  const pins = JSON.parse(JSON.stringify(guardPins.build({ ...env, swapFeeWalletEvm: FEE_WALLET })));
  const g = createGuard({ pins, ethers, location: { host: 'rektbull.test', origin: 'https://rektbull.test', pathname: '/trade' } });
  const send = q => g.evm('eth_sendTransaction', [{ from: U, to: xc.LIFI_DIAMOND, data: q.transactionRequest.data, value: '0x0' }], { address: U, chainId: 8453 });
  await send(lifiWithFee()); // control
  await assert.rejects(send(robbed()), err => err.code === 'rb_guard', 'the guard passed a LI.FI call whose fee step forwards 99 USDC to the attacker');
});

test('GD-1: an unknown LI.FI selector is named only as hex', () => {
  const { readLifi } = require('../public/guard');
  const L = { functions: {} };
  assert.throws(() => readLifi(require('ethers'), L, '0x12345678' + '00'.repeat(32), {}), /selector 0x12345678, which isn't one of the reviewed/);
  assert.throws(() => readLifi(require('ethers'), L, '<img src=x onerror=alert(1)>', {}), err => /an unreadable selector/.test(err.message) && !/</.test(err.message));
});
