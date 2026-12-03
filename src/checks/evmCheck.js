/**
 * The EIP-712 check RektBullDexBudgets' checker signs (its checkDigest; docs/BUDGET_ORDERS.md "DEX pools"): one buy or
 * sale of a coin, in one pool, for one budget, good until a deadline. Kept apart from the checks service so the
 * contract's tests can compare it with the contract's own digest.
 */
const { ethers } = require('ethers');

const DOMAIN = { name: 'RektBull DEX Budgets', version: '1' };
const CHECK_TYPES = { Check: [
  { name: 'budgetId', type: 'uint256' }, { name: 'token', type: 'address' }, { name: 'venue', type: 'uint8' }, { name: 'fee', type: 'uint24' },
  { name: 'tickSpacing', type: 'int24' }, { name: 'native', type: 'bool' }, { name: 'sell', type: 'bool' }, { name: 'deadline', type: 'uint64' },
] };

/** The digest the contract's checkDigest(budgetId, token, route, sell, deadline) gives on `chainId` at `contract`. */
function evmCheckDigest({ chainId, contract, budgetId, token, route, sell, deadline }) {
  return ethers.TypedDataEncoder.hash({ ...DOMAIN, chainId, verifyingContract: contract }, CHECK_TYPES,
    { budgetId, token, venue: route.venue, fee: route.fee, tickSpacing: route.tickSpacing, native: route.native, sell, deadline });
}

module.exports = { evmCheckDigest, DOMAIN, CHECK_TYPES };
