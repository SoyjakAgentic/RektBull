/**
 * The LI.FI calls a cross-chain swap may make (signing guard audit GD-1, GD-2): read by the server (crosschain.js
 * checkLifi) and the signing guard (public/guard.js, through the pins, src/pages/guardPins.js), with one reader
 * (public/guard.js readLifi), so both read the transaction the way LI.FI's Diamond will.
 *
 * Only the bridge functions of the facets of the bridges RektBull reviewed (env.lifiBridges), each decoded with its own
 * ABI, from LI.FI's contracts' source (lifinance/contracts, src/Facets, 26 December 2026), its selector checked against
 * the Diamond itself (DiamondLoupe facetAddress on Ethereum, Arbitrum, Base and BNB Chain, the same day: each reaches the
 * facet LI.FI's deployments list names). Any other function (GenericSwapFacetV3's swaps, the packed Across calls, a
 * facet RektBull didn't review) is refused.
 *
 * Source swaps: only LI.FI's own fee step, FeeForwarder.forwardERC20Fees / forwardNativeFees, which pays the named
 * recipients out of what the user sends and leaves the rest to be bridged. FeeForwarder pays whoever the call names, so
 * the recipients are checked: RektBull's fee wallet and LI.FI's own (its config's feeCollectorOwner). Any other swap
 * (a DEX step whose recipient can't be read) is refused.
 *
 * `refund`: the facet's own refund address, where it has one; it must be the user's wallet.
 */
const BRIDGE_DATA = 'tuple(bytes32 transactionId, string bridge, string integrator, address referrer, address sendingAssetId, address receiver, uint256 minAmount, uint256 destinationChainId, bool hasSourceSwaps, bool hasDestinationCall)';
const SWAP_DATA = 'tuple(address callTo, address approveTo, address sendingAssetId, address receivingAssetId, uint256 fromAmount, bytes callData, bool requiresDeposit)[]';

// LI.FI's FeeForwarder (the same address on every chain, LI.FI's deployments) and its fee wallet (config/global.json).
const FEE_FORWARDER = '0xde2b920506ee931a6a2abdf566526220214fbbae';
const LIFI_FEE_WALLET = '0xc06ebbefd94032b85424d51906e2a335efae264b';
// The most LI.FI's own fee may be of what's sent: a quote asking more is refused (its fixed fee is 0.25 USDC).
const LIFI_MAX_FEE_BPS = 100;

// Each facet: its function name, the bridges (LI.FI tool keys) it carries, its own data, and its refund field.
const FACETS = [
  { via: 'AcrossV4', bridges: ['across'], extra: 'tuple(bytes32 receiverAddress, bytes32 refundAddress, bytes32 sendingAssetId, bytes32 receivingAssetId, uint256 outputAmount, uint128 outputAmountMultiplier, bytes32 exclusiveRelayer, uint32 quoteTimestamp, uint32 fillDeadline, uint32 exclusivityParameter, bytes message)', refund: 'refundAddress' },
  { via: 'Stargate', bridges: ['stargateV2'], extra: 'tuple(uint16 assetId, tuple(uint32 dstEid, bytes32 to, uint256 amountLD, uint256 minAmountLD, bytes extraOptions, bytes composeMsg, bytes oftCmd) sendParams, tuple(uint256 nativeFee, uint256 lzTokenFee) fee, address refundAddress)', refund: 'refundAddress' },
  // CCTP: LI.FI's two CCTP facets (Celer's and Polymer's); which carries LI.FI's cctp and cctpFast tools is LI.FI's choice.
  { via: 'CelerCircleBridge', bridges: ['cctp', 'cctpFast'], extra: 'tuple(uint256 maxFee, uint32 minFinalityThreshold)' },
  { via: 'PolymerCCTP', bridges: ['cctp', 'cctpFast'], extra: 'tuple(uint256 polymerTokenFee, uint256 maxCCTPFee, bytes32 nonEVMReceiver, bytes32 solanaReceiverATA, uint32 minFinalityThreshold, address refundRecipient, bytes hookData)', refund: 'refundRecipient' },
  { via: 'RelayDepository', bridges: ['relaydepository'], extra: 'tuple(bytes32 orderId, address depositorAddress)', refund: 'depositorAddress' },
  { via: 'Mayan', bridges: ['mayan', 'mayanMCTP', 'mayanFastMCTP'], extra: 'tuple(bytes32 nonEVMReceiver, address mayanProtocol, bytes protocolData, address swapProtocol, bytes swapData, address middleToken, uint256 minMiddleAmount, address refundRecipient, uint256 mayanAmountIn)', refund: 'refundRecipient' },
  { via: 'ArbitrumBridge', bridges: ['arbitrum'], extra: 'tuple(uint256 maxSubmissionCost, uint256 maxGas, uint256 maxGasPrice)' },
  { via: 'PolygonBridge', bridges: ['polygon'], extra: null },
  { via: 'NEARIntents', bridges: ['near'], extra: 'tuple(bytes32 nonEVMReceiver, bytes32 destinationAsset, address depositAddress, bytes32 quoteId, uint256 deadline, uint256 minAmountOut, address refundRecipient, bytes signature)', refund: 'refundRecipient' },
];

/** The pinned LI.FI calls, by selector: { name, bridges, swaps, types, refund }, for the bridges given. */
function functions(ethers, bridges) {
  const out = {};
  const allowed = new Set(bridges);
  for (const f of FACETS) {
    const b = f.bridges.filter(x => allowed.has(x));
    if (!b.length) continue;
    for (const swaps of [false, true]) {
      const name = `${swaps ? 'swapAndStartBridgeTokensVia' : 'startBridgeTokensVia'}${f.via}`;
      const types = [BRIDGE_DATA, ...(swaps ? [SWAP_DATA] : []), ...(f.extra ? [f.extra] : [])];
      const sig = `${name}(${types.map(t => ethers.ParamType.from(t).format('sighash')).join(',')})`;
      out[ethers.id(sig).slice(0, 10)] = { name, bridges: b, swaps, types, refund: f.refund || null };
    }
  }
  return out;
}

module.exports = { BRIDGE_DATA, SWAP_DATA, FEE_FORWARDER, LIFI_FEE_WALLET, LIFI_MAX_FEE_BPS, FACETS, functions };
