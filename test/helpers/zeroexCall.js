/**
 * A stand-in for 0x's quote transaction that the browser's signing guard (public/guard.js) accepts: AllowanceHolder's
 * exec lending to a Settler and calling its execute, which pays the taker at least the quote's minimum. The Settler's
 * actions are opaque here, as they are to the guard.
 */
const { ethers } = require('ethers');

const SETTLER = '0x' + '5e'.repeat(19) + '01';
const AH = new ethers.Interface(['function exec(address operator, address token, uint256 amount, address target, bytes data)']);
const SETTLER_ABI = new ethers.Interface(['function execute((address recipient, address buyToken, uint256 minAmountOut) slippage, bytes[] actions, bytes32 zid)']);

module.exports = function zeroexCall({ taker, sellToken, sellAmount, buyToken, minBuyAmount }) {
  const inner = SETTLER_ABI.encodeFunctionData('execute', [[taker, buyToken, BigInt(minBuyAmount)], ['0x01'], ethers.ZeroHash]);
  return AH.encodeFunctionData('exec', [SETTLER, sellToken, BigInt(sellAmount), SETTLER, inner]);
};
module.exports.SETTLER = SETTLER;
