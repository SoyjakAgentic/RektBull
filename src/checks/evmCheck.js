/**
 * The EIP-712 check RektBullDexBudgets' checker signs (its checkDigest; docs/BUDGET_ORDERS.md "DEX pools"): one buy or
 * sale of a coin, in one pool, for one budget, of one amount at no less than a least out, good once until a deadline. Kept apart from the checks service so the
 * contract's tests can compare it with the contract's own digest.
 */
const { ethers } = require('ethers');

const DOMAIN = { name: 'RektBull DEX Budgets', version: '1' };
const CHECK_TYPES = { Check: [
  { name: 'budgetId', type: 'uint256' }, { name: 'token', type: 'address' }, { name: 'venue', type: 'uint8' }, { name: 'fee', type: 'uint24' },
  { name: 'tickSpacing', type: 'int24' }, { name: 'native', type: 'bool' }, { name: 'sell', type: 'bool' },
  { name: 'amount', type: 'uint256' }, { name: 'minOut', type: 'uint256' }, { name: 'seq', type: 'uint256' }, { name: 'deadline', type: 'uint64' },
  { name: 'data', type: 'bytes32' },
] };
/** A pool trade's `data`: the keccak256 of no calldata (the contract builds the pool's call). */
const NO_DATA = ethers.keccak256('0x');

/**
 * The digest the contract's checkDigest(budgetId, token, route, sell, amount, minOut, seq, deadline, data) gives on
 * `chainId` at `contract`: one exact trade (its amount and least out), at `seq` (the budget's totalUsed for a buy, the
 * position's amount for a sale), used once (Opus 5.5 audit, OP-1). `swapData`: a trade through 0x's exact Settler
 * calldata (its keccak256 is signed); a pool trade has none.
 */
function evmCheckDigest({ chainId, contract, budgetId, token, route, sell, amount, minOut, seq, deadline, swapData = '0x' }) {
  return ethers.TypedDataEncoder.hash({ ...DOMAIN, chainId, verifyingContract: contract }, CHECK_TYPES,
    { budgetId, token, venue: route.venue, fee: route.fee, tickSpacing: route.tickSpacing, native: route.native, sell, amount, minOut, seq, deadline, data: ethers.keccak256(swapData) });
}

module.exports = { evmCheckDigest, DOMAIN, CHECK_TYPES, NO_DATA };
