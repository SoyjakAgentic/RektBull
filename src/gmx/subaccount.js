/**
 * GMX's subaccounts on Arbitrum (docs/GMX.md, "Automatic trading"): the permission a user's wallet gives RektBull's key
 * for one grant, and what GMX's own contracts hold that key to.
 *
 * The live SubaccountRouter, read 22 December 2026: 0x63e3ffcf0bbc43f2ed253134eba534e31a268509, the one router among
 * the members of CONTROLLER in GMX's RoleStore (getRoleMembers) with addSubaccount, setSubaccountAutoTopUpAmount and
 * setIntegrationId in its code, built on the same OrderHandler (0x2dc2…af98) and OrderVault as the ExchangeRouter in
 * constants.js; its source is verified on Sourcify (exact match, SubaccountRouter, solc 0.8.29). The SubaccountRouter in
 * gmx-synthetics' main branch deployment files (0xdd00…b161) holds no role: never use it.
 *
 * What GMX enforces for a subaccount (SubaccountRouter.createOrder, SubaccountUtils):
 *   - the key is in the account's subaccount list (addSubaccount, from the user's own wallet);
 *   - before an expiry, and at most a number of order actions (creates, updates, cancels), both set by the user;
 *   - every order's receiver is the account, and its cancellation receiver the account or none;
 *   - its collateral comes from the account through GMX's Router, so only up to what the account approved there;
 *   - after each action, it tops the key up from the account's WETH (what the action cost in gas and execution fee, at
 *     most the amount the user set, only while the account approved that much WETH to the Router);
 *   - removeSubaccount (from the user's wallet) ends it at once: the expiry, count and top-up are reset to none.
 * What it doesn't: the market, the size, the leverage (GMX's own limits apply), the UI fee receiver, the callback, the
 * swap path. The signing service holds the key to those (signer/gmx.js), not GMX.
 *
 * Read only here: nothing in this file signs or sends.
 */
const { ethers } = require('ethers');
const rpc = require('../providers/rpc');
const C = require('./constants');

const SUBACCOUNT_ROUTER = '0x63e3ffcf0bbc43f2ed253134eba534e31a268509';

/** The most a grant may ask of GMX, the same in the trade service (gmx/auto.js) and the page's signing guard. */
const GRANT_CAPS = Object.freeze({ maxDays: 30, maxCount: 5000, maxFloatEth: 0.05, maxTopUpEth: 0.005 });

const ROUTER = new ethers.Interface([
  'function multicall(bytes[] data) payable returns (bytes[] results)',
  'function sendWnt(address receiver, uint256 amount) payable',
  'function sendNativeToken(address receiver, uint256 amount) payable',
  `function createOrder(address account, ${C.CREATE_ORDER_PARAMS} params) payable returns (bytes32)`,
  'function cancelOrder(bytes32 key) payable',
  'function addSubaccount(address subaccount) payable',
  'function removeSubaccount(address subaccount) payable',
  'function setSubaccountExpiresAt(address subaccount, bytes32 actionType, uint256 expiresAt) payable',
  'function setMaxAllowedSubaccountActionCount(address subaccount, bytes32 actionType, uint256 maxAllowedCount) payable',
  'function setSubaccountAutoTopUpAmount(address subaccount, uint256 amount) payable',
]);
const DATA_STORE = new ethers.Interface([
  'function getUint(bytes32 key) view returns (uint256)',
  'function getBool(bytes32 key) view returns (bool)',
  'function getBytes32(bytes32 key) view returns (bytes32)',
  'function containsAddress(bytes32 setKey, address value) view returns (bool)',
]);
const MULTICALL3 = '0xca11bde05977b3631167028862be2a173976ca11';
const MC = new ethers.Interface(['function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)']);

/* GMX's Keys.sol: keccak256(abi.encode(NAME)), and keccak256(abi.encode(NAME, ...)) for an account and subaccount. */
const coder = ethers.AbiCoder.defaultAbiCoder();
const name = s => ethers.keccak256(coder.encode(['string'], [s]));
const ORDER_ACTION = name('SUBACCOUNT_ORDER_ACTION');
const enc = (types, values) => ethers.keccak256(coder.encode(types, values));
const KEYS = Object.freeze({
  list: account => enc(['bytes32', 'address'], [name('SUBACCOUNT_LIST'), account]),
  expiresAt: (account, sub) => enc(['bytes32', 'address', 'address', 'bytes32'], [name('SUBACCOUNT_EXPIRES_AT'), account, sub, ORDER_ACTION]),
  maxCount: (account, sub) => enc(['bytes32', 'address', 'address', 'bytes32'], [name('MAX_ALLOWED_SUBACCOUNT_ACTION_COUNT'), account, sub, ORDER_ACTION]),
  count: (account, sub) => enc(['bytes32', 'address', 'address', 'bytes32'], [name('SUBACCOUNT_ACTION_COUNT'), account, sub, ORDER_ACTION]),
  topUp: (account, sub) => enc(['bytes32', 'address', 'address'], [name('SUBACCOUNT_AUTO_TOP_UP_AMOUNT'), account, sub]),
  integrationId: (account, sub) => enc(['bytes32', 'address', 'address'], [name('SUBACCOUNT_INTEGRATION_ID'), account, sub]),
  integrationDisabled: id => enc(['bytes32', 'bytes32'], [name('SUBACCOUNT_INTEGRATION_DISABLED'), id]),
  featureDisabled: module => enc(['bytes32', 'address'], [name('SUBACCOUNT_FEATURE_DISABLED'), module]),
});

/**
 * What GMX's DataStore shows for this key on this account, read now, in one call: { listed, expires_at (seconds),
 * max_count, count, top_up (wei of WETH), disabled (GMX switched subaccounts off, or this key's integration) }. A read
 * that fails throws: nothing is assumed.
 */
async function status(account, sub) {
  const a = ethers.getAddress(account);
  const s = ethers.getAddress(sub);
  const ds = C.ADDRESSES.dataStore;
  const calls = [
    ['containsAddress', [KEYS.list(a), s]],
    ['getUint', [KEYS.expiresAt(a, s)]],
    ['getUint', [KEYS.maxCount(a, s)]],
    ['getUint', [KEYS.count(a, s)]],
    ['getUint', [KEYS.topUp(a, s)]],
    ['getBytes32', [KEYS.integrationId(a, s)]],
    ['getBool', [KEYS.featureDisabled(SUBACCOUNT_ROUTER)]],
  ];
  const data = MC.encodeFunctionData('aggregate3', [calls.map(([fn, args]) => ({ target: ds, allowFailure: false, callData: DATA_STORE.encodeFunctionData(fn, args) }))]);
  const [results] = MC.decodeFunctionResult('aggregate3', await rpc.evmRpc(C.CHAIN, 'eth_call', [{ to: MULTICALL3, data }, 'latest']));
  const out = results.map((r, i) => DATA_STORE.decodeFunctionResult(calls[i][0], r.returnData)[0]);
  const [listed, expiresAt, maxCount, count, topUp, integrationId, featureOff] = out;
  let integrationOff = false;
  if (integrationId !== ethers.ZeroHash) {
    const raw = await rpc.evmRpc(C.CHAIN, 'eth_call', [{ to: ds, data: DATA_STORE.encodeFunctionData('getBool', [KEYS.integrationDisabled(integrationId)]) }, 'latest']);
    [integrationOff] = DATA_STORE.decodeFunctionResult('getBool', raw);
  }
  return {
    listed, expires_at: Number(expiresAt), max_count: Number(maxCount), count: Number(count), top_up: topUp,
    disabled: featureOff || integrationOff,
  };
}

/**
 * Why GMX would refuse this key an order for this account now, or null: not listed, expired (within `marginS`), its
 * order count used up, or subaccounts switched off.
 */
function whyNot(st, { nowS = Math.floor(Date.now() / 1000), marginS = 60 } = {}) {
  if (!st.listed) return 'GMX doesn\'t list this key as one of the account\'s subaccounts';
  if (st.disabled) return 'GMX has switched subaccount orders off';
  if (st.expires_at <= nowS + marginS) return 'the account\'s approval of this key on GMX has expired';
  if (st.count >= st.max_count) return 'the key has placed as many orders as the account allowed on GMX';
  return null;
}

module.exports = { SUBACCOUNT_ROUTER, GRANT_CAPS, ROUTER, DATA_STORE, KEYS, ORDER_ACTION, status, whyNot };
