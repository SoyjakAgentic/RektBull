/**
 * Virtuals' AgentToken controls (src/trade/virtualsControls.js): the Trade desk asks every coin on Base whether its
 * code has them. A plain token has no such functions, so a real node reverts those calls: fake nodes in tests do too.
 */
const { ethers } = require('ethers');

const SELECTORS = new Set(['blacklists(address)', 'isLiquidityPool(address)', 'projectBuyTaxBasisPoints()', 'projectSellTaxBasisPoints()']
  .map(f => ethers.id(f).slice(0, 10)));

/** Is this eth_call one of AgentToken's controls? */
const isAgentCall = data => SELECTORS.has(String(data).slice(0, 10));

/** What a node answers for a revert, as providers/rpc throws it. */
const reverted = () => Object.assign(new Error('execution reverted'), { fromNode: true, code: 3 });

module.exports = { isAgentCall, reverted, SELECTORS };
