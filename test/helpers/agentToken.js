/**
 * Virtuals' AgentToken controls (src/trade/virtualsControls.js): the Trade desk asks every coin on Base whether its
 * code has them. A plain token has no such functions, so a real node reverts those calls: fake nodes in tests do too.
 */
const { ethers } = require('ethers');

const SELECTORS = new Set(['blacklists(address)', 'isLiquidityPool(address)', 'projectBuyTaxBasisPoints()', 'projectSellTaxBasisPoints()']
  .map(f => ethers.id(f).slice(0, 10)));

/** Is this eth_call one of AgentToken's controls? */
const isAgentCall = data => SELECTORS.has(String(data).slice(0, 10));

// The launchpads' registries on Base (src/services/launchpads.js), asked about every coin there. A fake node that
// answers every call with a number would give them an answer they can't have given, which is a failed read: a real
// one refuses a coin they don't know, so fakes revert them.
// Read when first asked, not when this file loads: launchpads loads the app's settings, which a test sets up first.
let registries;
const REGISTRIES = () => {
  const { ADDR } = require('../../src/services/launchpads');
  registries ||= new Set([ADDR.clanker, ADDR.zora, ADDR.bondingV5, ADDR.bonding].map(a => a.toLowerCase()));
  return registries;
};
/** Would a real node revert this eth_call for a plain token (an AgentToken control, or a launchpad registry's lookup)? */
const plainReverts = ({ to, data }) => isAgentCall(data) || REGISTRIES().has(String(to).toLowerCase());

/** What a node answers for a revert, as providers/rpc throws it. */
const reverted = () => Object.assign(new Error('execution reverted'), { fromNode: true, code: 3 });

module.exports = { isAgentCall, plainReverts, reverted, SELECTORS };
