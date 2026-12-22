/**
 * GMX v2 (GMX Synthetics) on Arbitrum: the live contracts RektBull builds orders for (docs/GMX.md).
 *
 * Sources, read 6 December 2026: GMX's own interface config (github.com/gmx-io/gmx-interface,
 * sdk/src/configs/contracts.ts, commit 8970c002 of 4 December 2026) and GMX's deployment files
 * (github.com/gmx-io/gmx-synthetics, branch 2026-10-23-deployments, commit 5891b295, deployments/arbitrum/*.json).
 * Checked onchain the same day: ExchangeRouter holds CONTROLLER and ROUTER_PLUGIN in GMX's RoleStore
 * (getRoleMembers), and its router() and dataStore() are the Router and DataStore below. The addresses in
 * gmx-synthetics' main branch are older routers that no longer hold those roles: never use them.
 */
const { ethers } = require('ethers');

const CHAIN = 'arbitrum';
const CHAIN_ID = 42161;
const CHAIN_HEX = '0xa4b1';

const ADDRESSES = Object.freeze({
  exchangeRouter: '0x6776c2b52179bc737193de3bc75262681006aa27',
  router: '0x7452c558d45f8afc8c83dae62c3f8a5be19c71f6', // the token approval goes here (GMX's Router: pluginTransfer)
  dataStore: '0xfd70de6b91282d8017aa4e741e9ae325cab992d8',
  roleStore: '0x3c3d99fd298f679dbc2cecd132b4ec4d0f5e6e72',
  orderVault: '0x31ef83a530fde1b38ee9a18093a333d8bbbc40d5',
  reader: '0xada708aff0f1d784d28cd8ff4d6d977ff9599e5d',
  eventEmitter: '0xc8ee91a54287db53897056e12d9819156d3822fb', // logs every order and position event (its roleStore() is GMX's RoleStore above)
  referralStorage: '0xe6fab3f0c7199b0d34d7fbe83394fc0e0d06e99d', // GMX's referral codes (the OrderHandler's referralStorage())
  weth: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', // GMX's wrapped native token (execution fees)
  usdc: '0xaf88d065e77c8cc2239327c5edb3a432268e5831', // native USDC: the only collateral RektBull's page uses
});
const USDC_DECIMALS = 6;
const SOURCE = 'GMX v2 on Arbitrum: GMX\'s API (arbitrum-api.gmxinfra.io) and its DataStore and Reader contracts, read onchain';

const CREATE_ORDER_PARAMS = '((address receiver,address cancellationReceiver,address callbackContract,address uiFeeReceiver,address market,address initialCollateralToken,address[] swapPath) addresses,(uint256 sizeDeltaUsd,uint256 initialCollateralDeltaAmount,uint256 triggerPrice,uint256 acceptablePrice,uint256 executionFee,uint256 callbackGasLimit,uint256 minOutputAmount,uint256 validFromTime) numbers,uint8 orderType,uint8 decreasePositionSwapType,bool isLong,bool shouldUnwrapNativeToken,bool autoCancel,bytes32 referralCode,bytes32[] dataList)';
const CREATE_ORDER = 'function createOrder(((address receiver,address cancellationReceiver,address callbackContract,address uiFeeReceiver,address market,address initialCollateralToken,address[] swapPath) addresses,(uint256 sizeDeltaUsd,uint256 initialCollateralDeltaAmount,uint256 triggerPrice,uint256 acceptablePrice,uint256 executionFee,uint256 callbackGasLimit,uint256 minOutputAmount,uint256 validFromTime) numbers,uint8 orderType,uint8 decreasePositionSwapType,bool isLong,bool shouldUnwrapNativeToken,bool autoCancel,bytes32 referralCode,bytes32[] dataList) params) payable returns (bytes32)';
const EXCHANGE_ROUTER = new ethers.Interface([
  CREATE_ORDER,
  'function multicall(bytes[] data) payable returns (bytes[] results)',
  'function sendWnt(address receiver, uint256 amount) payable',
  'function sendTokens(address token, address receiver, uint256 amount) payable',
  'function cancelOrder(bytes32 key) payable',
]);
const ERC20 = new ethers.Interface([
  'function approve(address spender, uint256 amount) returns (bool)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function balanceOf(address owner) view returns (uint256)',
]);
const DATA_STORE = new ethers.Interface(['function getUint(bytes32 key) view returns (uint256)']);
const REFERRAL_STORAGE = new ethers.Interface([
  'function codeOwners(bytes32 code) view returns (address)',
  'function traderReferralCodes(address account) view returns (bytes32)',
  'function referrerTiers(address account) view returns (uint256)',
  'function referrerDiscountShares(address account) view returns (uint256)',
  'function tiers(uint256 tier) view returns (uint256 totalRebate, uint256 discountShare)',
  'function registerCode(bytes32 code)',
]);
const READER = new ethers.Interface([
  'function getAccountPositions(address dataStore, address account, uint256 start, uint256 end) view returns (((address account,address market,address collateralToken) addresses,(uint256 sizeInUsd,uint256 sizeInTokens,uint256 collateralAmount,int256 pendingImpactAmount,int256 realizedUncappedPnlUsd,int256 realizedPnlUsd,uint256 cappedPnlPoolTokenAmount,uint256 borrowingFactor,uint256 fundingFeeAmountPerSize,uint256 longTokenClaimableFundingAmountPerSize,uint256 shortTokenClaimableFundingAmountPerSize,uint256 increasedAtTime,uint256 decreasedAtTime,int256 cappedPnlReferencePoolPnlUsd,uint256 cappedPnlAllowancePerPrice) numbers,(bool isLong) flags)[])',
  'function getAccountOrders(address dataStore, address account, uint256 start, uint256 end) view returns ((bytes32 orderKey,((address account,address receiver,address cancellationReceiver,address callbackContract,address uiFeeReceiver,address market,address initialCollateralToken,address[] swapPath) addresses,(uint8 orderType,uint8 decreasePositionSwapType,uint256 sizeDeltaUsd,uint256 initialCollateralDeltaAmount,uint256 triggerPrice,uint256 acceptablePrice,uint256 executionFee,uint256 callbackGasLimit,uint256 minOutputAmount,uint256 uiFeeFactor,uint256 updatedAtTime,uint256 validFromTime,uint256 srcChainId) numbers,(bool isLong,bool shouldUnwrapNativeToken,bool isFrozen,bool autoCancel) flags,bytes32[] _dataList) order)[])',
]);

const ORDER_TYPE = Object.freeze({ MarketSwap: 0, LimitSwap: 1, MarketIncrease: 2, LimitIncrease: 3, MarketDecrease: 4, LimitDecrease: 5, StopLossDecrease: 6, Liquidation: 7, StopIncrease: 8 });
const ORDER_TYPE_NAME = Object.fromEntries(Object.entries(ORDER_TYPE).map(([k, v]) => [v, k]));
const SWAP_TYPE = Object.freeze({ NoSwap: 0, SwapPnlTokenToCollateralToken: 1, SwapCollateralTokenToPnlToken: 2 });

/* DataStore keys: keccak256(abi.encode("NAME")), and keccak256(abi.encode(NAME, address)) for one market or account. */
const coder = ethers.AbiCoder.defaultAbiCoder();
const name = s => ethers.keccak256(coder.encode(['string'], [s]));
const KEYS = Object.freeze({
  ESTIMATED_GAS_FEE_BASE_AMOUNT_V2_1: name('ESTIMATED_GAS_FEE_BASE_AMOUNT_V2_1'),
  ESTIMATED_GAS_FEE_PER_ORACLE_PRICE: name('ESTIMATED_GAS_FEE_PER_ORACLE_PRICE'),
  ESTIMATED_GAS_FEE_MULTIPLIER_FACTOR: name('ESTIMATED_GAS_FEE_MULTIPLIER_FACTOR'),
  INCREASE_ORDER_GAS_LIMIT: name('INCREASE_ORDER_GAS_LIMIT'),
  DECREASE_ORDER_GAS_LIMIT: name('DECREASE_ORDER_GAS_LIMIT'),
  SINGLE_SWAP_GAS_LIMIT: name('SINGLE_SWAP_GAS_LIMIT'),
  MIN_COLLATERAL_USD: name('MIN_COLLATERAL_USD'),
  MIN_POSITION_SIZE_USD: name('MIN_POSITION_SIZE_USD'),
  MAX_UI_FEE_FACTOR: name('MAX_UI_FEE_FACTOR'),
});
const keyFor = (base, address) => ethers.keccak256(coder.encode(['bytes32', 'address'], [name(base), address]));
const uiFeeFactorKey = receiver => keyFor('UI_FEE_FACTOR', receiver);
const minCollateralFactorKey = market => keyFor('MIN_COLLATERAL_FACTOR', market);

/** GMX's 30-decimal fixed point (USD amounts, factors). */
const PRECISION = 10n ** 30n;
/** A fixed-point whole number with `decimals` places as a Number, cut to 9 places in BigInt first (no float drift). */
function toNumber(v, decimals) {
  const big = BigInt(v);
  if (decimals <= 9) return Number(big) / 10 ** decimals;
  return Number(big / 10n ** BigInt(decimals - 9)) / 1e9;
}

module.exports = {
  CHAIN, CHAIN_ID, CHAIN_HEX, ADDRESSES, USDC_DECIMALS, SOURCE, CREATE_ORDER_PARAMS,
  EXCHANGE_ROUTER, ERC20, DATA_STORE, READER, REFERRAL_STORAGE, ORDER_TYPE, ORDER_TYPE_NAME, SWAP_TYPE,
  KEYS, uiFeeFactorKey, minCollateralFactorKey, PRECISION, toNumber,
};
