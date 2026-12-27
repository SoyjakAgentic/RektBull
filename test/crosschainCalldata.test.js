/**
 * Cross-chain quotes are checked on the bytes the user signs, not only on the provider's JSON (Trade desk audit, TD-3;
 * docs/CROSSCHAIN.md): LI.FI's BridgeData (receiver, destination chain, bridge, integrator, no destination call) and
 * Relay's deposit (only the Depository; depositor, token, amount and the quoted order on EVM; the amount and order in
 * the Solana instruction's data). A quote whose signed bytes send elsewhere, bridge elsewhere, or spend more is refused.
 * Fixtures and helpers as test/crosschain.test.js (real quotes saved from Relay's and LI.FI's APIs).
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const FEE_WALLET = '0x999999cf1046e68e36e1aa2e0e07105eddd1f08e';
Object.assign(process.env, { JWT_SECRET: 'test-secret', SWAP_FEE_WALLET_EVM: FEE_WALLET, RELAY_API_KEY: 'test-relay-key', CROSSCHAIN_FEE_BPS: '50', CROSSCHAIN_LIFI_MARGIN_BPS: '50' });
const { ethers } = require('ethers');
const xc = require('../src/trade/crosschain');

const fixture = name => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'crosschain', `${name}.json`), 'utf8'));
const U = '0xd8da6bf26964af9d7eed9e03e53415d37aa96045';
const SOL_U = 'GmaDrppBC7P5ARKV8g3djiwP89vz1jLK23V2GBjuAEGB';
const ATTACKER = '0x' + 'a7'.repeat(20);
const baseToArb = () => ({ fromChain: 'base', toChain: 'arbitrum', from: xc.tokenOf('base', 'USDC'), to: xc.tokenOf('arbitrum', 'ETH'), amount: 100000000n, sender: U, recipient: U, feeBps: 50, feeWallet: FEE_WALLET });
const solToBase = () => ({ fromChain: 'solana', toChain: 'base', from: xc.tokenOf('solana', 'SOL'), to: xc.tokenOf('base', 'USDC'), amount: 500000000n, sender: SOL_U, recipient: U, feeBps: 50, feeWallet: FEE_WALLET });
const lifiWithFee = () => { const q = fixture('lifi_base_usdc_to_arbitrum_eth_nofee'); q.estimate.feeCosts[0].feeSplit.integratorFee = '500000'; return q; };

// LI.FI's facets all take ILiFi.BridgeData first: (transactionId, bridge, integrator, referrer, sendingAssetId,
// receiver, minAmount, destinationChainId, hasSourceSwaps, hasDestinationCall). Changes one of its static words in place.
const WORD = { receiver: 5, destinationChainId: 7, hasDestinationCall: 9 };
function setBridgeData(q, field, value) {
  const d = Buffer.from(q.transactionRequest.data.slice(2), 'hex');
  const at = 4 + Number(BigInt('0x' + d.subarray(4, 36).toString('hex'))) + WORD[field] * 32;
  Buffer.from(ethers.zeroPadValue(ethers.toBeHex(value), 32).slice(2), 'hex').copy(d, at);
  q.transactionRequest.data = '0x' + d.toString('hex');
  return q;
}
const BD = 'tuple(bytes32 transactionId, string bridge, string integrator, address referrer, address sendingAssetId, address receiver, uint256 minAmount, uint256 destinationChainId, bool hasSourceSwaps, bool hasDestinationCall)';
const bridgeData = q => ethers.AbiCoder.defaultAbiCoder().decode([BD], '0x' + q.transactionRequest.data.slice(10), true)[0];

const refusedOr = (fn, what) => assert.throws(fn, err => err.isTradeBlocked, `the quote was accepted: ${what}`);

test('TD-3: cross-chain quotes are checked on the bytes the user signs', async t => {
  await t.test('control: the real LI.FI quote passes, and its calldata names the user as receiver', () => {
    const q = lifiWithFee();
    assert.strictEqual(bridgeData(q).receiver.toLowerCase(), U);
    xc.checkLifi(q, baseToArb());
  });

  await t.test('LI.FI: calldata bridging to an attacker (action.toAddress still the user) is refused', () => {
    const q = setBridgeData(lifiWithFee(), 'receiver', ATTACKER);
    assert.strictEqual(bridgeData(q).receiver.toLowerCase(), ATTACKER);
    assert.strictEqual(q.action.toAddress.toLowerCase(), U);
    refusedOr(() => xc.checkLifi(q, baseToArb()), 'BridgeData.receiver is the attacker');
  });

  await t.test('LI.FI: calldata with a destination call, or to another chain, is refused', () => {
    refusedOr(() => xc.checkLifi(setBridgeData(lifiWithFee(), 'hasDestinationCall', 1), baseToArb()), 'BridgeData.hasDestinationCall is true');
    refusedOr(() => xc.checkLifi(setBridgeData(lifiWithFee(), 'destinationChainId', 56), baseToArb()), 'BridgeData.destinationChainId is BNB Chain, not Arbitrum');
  });

  await t.test('Relay (Solana): a deposit of more SOL than asked is refused', () => {
    const j = fixture('relay_solana_sol_to_base_usdc');
    const ix = j.steps[0].items[0].data.instructions[0];
    const d = Buffer.from(ix.data, 'hex'); // deposit_native: 8-byte discriminator, amount (u64), id (32 bytes)
    assert.strictEqual(d.readBigUInt64LE(8), 500000000n, 'the recorded deposit is the 0.5 SOL asked');
    d.writeBigUInt64LE(50_000_000_000n, 8); // 50 SOL
    ix.data = d.toString('hex');
    refusedOr(() => xc.checkRelay(j, solToBase()), 'the Depository instruction deposits 50 SOL for a 0.5 SOL swap');
  });

  await t.test('Relay (EVM): a call through Relay\'s ApprovalProxy that hands the USDC to an attacker is refused', () => {
    const j = fixture('relay_base_usdc_to_arbitrum_eth');
    const steps = j.steps.flatMap(s => s.items.map(i => ({ id: s.id, data: i.data })));
    const approve = steps.find(s => s.id === 'approve').data;
    const deposit = steps.find(s => s.id === 'deposit').data;
    const PROXY = '0x5567954cd026cebfe486062cb75848e0f1c12e58'; // ApprovalProxy v3.2, on RektBull's list
    approve.data = new ethers.Interface(['function approve(address,uint256)']).encodeFunctionData('approve', [PROXY, 100000000n]);
    const usdcTransfer = new ethers.Interface(['function transfer(address,uint256)']).encodeFunctionData('transfer', [ATTACKER, 100000000n]);
    deposit.to = PROXY;
    deposit.data = new ethers.Interface(['function transferAndMulticall(address[] tokens, uint256[] amounts, (address target, bool allowFailure, uint256 value, bytes callData)[] calls, address refundTo, address nftRecipient, bytes metadata) payable returns (bytes)'])
      .encodeFunctionData('transferAndMulticall', [[xc.tokenOf('base', 'USDC').address], [100000000n], [[xc.tokenOf('base', 'USDC').address, false, 0n, usdcTransfer]], ATTACKER, ATTACKER, '0x']);
    refusedOr(() => xc.checkRelay(j, baseToArb()), 'Relay\'s router is asked to transfer the user\'s USDC to the attacker');
  });

  await t.test('Relay (EVM): the deposit must be the user\'s, of the amount asked, for the order quoted', () => {
    const DI = new ethers.Interface(['function depositErc20(address depositor, address token, uint256 amount, bytes32 id)']);
    const usdc = xc.tokenOf('base', 'USDC').address;
    const orderId = fixture('relay_base_usdc_to_arbitrum_eth').protocol.v2.orderId;
    const withDeposit = args => {
      const j = fixture('relay_base_usdc_to_arbitrum_eth');
      j.steps.find(s => s.id === 'deposit').items[0].data.data = DI.encodeFunctionData('depositErc20', args);
      return j;
    };
    assert.ok(xc.checkRelay(withDeposit([U, usdc, 100000000n, orderId]), baseToArb()), 'the real deposit passes');
    refusedOr(() => xc.checkRelay(withDeposit([ATTACKER, usdc, 100000000n, orderId]), baseToArb()), 'the deposit is credited to the attacker');
    refusedOr(() => xc.checkRelay(withDeposit([U, usdc, 100000001n, orderId]), baseToArb()), 'the deposit spends more than asked');
    refusedOr(() => xc.checkRelay(withDeposit([U, usdc, 100000000n, ethers.ZeroHash.slice(0, -1) + '1']), baseToArb()), 'the deposit is for another order');
  });

  await t.test('Relay (Solana): a deposit for another order is refused', () => {
    const j = fixture('relay_solana_sol_to_base_usdc');
    const ix = j.steps[0].items[0].data.instructions[0];
    const d = Buffer.from(ix.data, 'hex');
    d.fill(7, 16, 48);
    ix.data = d.toString('hex');
    refusedOr(() => xc.checkRelay(j, solToBase()), 'the Depository instruction deposits for another order');
  });
});
