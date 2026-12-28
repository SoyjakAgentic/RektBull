/**
 * A LI.FI quote carrying RektBull's fee, made from the real one (fixtures/crosschain/lifi_base_usdc_to_arbitrum_eth_nofee,
 * a Mayan bridge of 100 USDC from Base to Arbitrum): its JSON shows the integrator fee, and its transaction pays it the
 * way LI.FI's FeeForwarder does (forwardERC20Fees to LI.FI's wallet and the fee wallet, in its fee step), bridging the
 * rest. Re-encoded with the facet's own ABI (src/trade/lifiFacets.js), so it reads as LI.FI's Diamond reads it.
 *
 *   lifiWithFee(ours = '500000', { feeWallet, bridge: {…BridgeData fields}, mayan: {…MayanData fields}, fees: [{recipient, amount}] })
 */
const fs = require('fs');
const path = require('path');
const { ethers } = require('ethers');
const F = require('../../src/trade/lifiFacets');

const FIXTURE = path.join(__dirname, '..', 'fixtures', 'crosschain', 'lifi_base_usdc_to_arbitrum_eth_nofee.json');
const MAYAN_SWAP = '0x80c65808'; // swapAndStartBridgeTokensViaMayan
const FWD = new ethers.Interface(['function forwardERC20Fees(address _token, (address recipient, uint256 amount)[] _distributions)']);
const coder = ethers.AbiCoder.defaultAbiCoder();
const mayanTypes = () => F.functions(ethers, ['mayan'])[MAYAN_SWAP].types;

/** The fixture's transaction, decoded: [bridgeData, swaps, mayanData] as plain objects. */
function decoded(data) {
  const r = coder.decode(mayanTypes(), '0x' + data.slice(10));
  return [r[0].toObject(), r[1].map(s => s.toObject()), r[2].toObject()];
}
const encode = (bd, swaps, mayan) => MAYAN_SWAP + coder.encode(mayanTypes(), [bd, swaps, mayan]).slice(2);

function lifiWithFee(ours = '500000', { feeWallet = process.env.SWAP_FEE_WALLET_EVM, bridge = {}, mayan = {}, fees = null } = {}) {
  const q = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
  const split = q.estimate.feeCosts[0].feeSplit;
  split.integratorFee = String(ours);
  const lifi = BigInt(split.lifiFee);
  const [bd, swaps, md] = decoded(q.transactionRequest.data);
  const dist = fees || [{ recipient: F.LIFI_FEE_WALLET, amount: lifi }, ...(BigInt(ours) > 0n ? [{ recipient: feeWallet, amount: BigInt(ours) }] : [])];
  const total = dist.reduce((n, d) => n + BigInt(d.amount), 0n);
  swaps[0].callData = FWD.encodeFunctionData('forwardERC20Fees', [swaps[0].sendingAssetId, dist]);
  q.transactionRequest.data = encode({ ...bd, minAmount: swaps[0].fromAmount - total, ...bridge }, swaps, { ...md, ...mayan });
  return q;
}

module.exports = { lifiWithFee, decoded, encode, MAYAN_SWAP };
