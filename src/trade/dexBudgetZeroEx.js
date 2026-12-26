/**
 * DEX Budgets through 0x (the contract's venue ZEROEX; docs/BUDGET_ORDERS.md "DEX pools", "Through 0x"): only for a coin
 * no venue the contract has holds a pool of with the budget's quote asset. The contract calls only 0x's AllowanceHolder,
 * lent exactly the trade's amount for that call, to the Settler 0x's registry names at that moment, with calldata the
 * checks service signed (its keccak256 is in the check). It measures what was spent and what reached the hold (a buy)
 * or itself (a sale); the pool's depth and the price impact are vouched for by the checks service's signed least out.
 *
 * This module gets one trade's Settler calldata from 0x's API (the contract as taker; a buy's coins to the hold, a
 * sale's proceeds to the contract) and reads any Settler calldata back (what it pays, to whom): the trade service
 * checks the quote before using it, and the checks service reads it again on its own before signing.
 */
const { ethers } = require('ethers');
const { PARAMS, ZEROEX, FEE_BPS } = require('./dexBudgetParams');

const AH = new ethers.Interface(['function exec(address operator, address token, uint256 amount, address target, bytes data) payable returns (bytes)']);
const SETTLER = new ethers.Interface(['function execute((address recipient, address buyToken, uint256 minAmountOut) slippage, bytes[] actions, bytes32 zid) payable returns (bool)']);
const REGISTRY = ['function ownerOf(uint256) view returns (address)'];
const ROUTE = Object.freeze({ venue: ZEROEX.venue, fee: 0, tickSpacing: 0, native: false });

const isZeroEx = route => Number(route?.venue) === ZEROEX.venue;

/** What the contract trades of `amountIn` on a buy (the fee is taken first): what AllowanceHolder is lent. */
const buyToTrade = amountIn => BigInt(amountIn) - BigInt(amountIn) * BigInt(FEE_BPS) / 10_000n;

/** The Settler 0x's registry names now for AllowanceHolder trades, read from `provider` (throws while it's paused). */
async function settlerOf(provider) {
  return String(await new ethers.Contract(ZEROEX.registry, REGISTRY, provider).ownerOf(ZEROEX.settlerFeature)).toLowerCase();
}

/**
 * Settler calldata read back: { recipient, buyToken, minAmountOut, actions } of its execute call, or throws when it
 * isn't one. A buy must pay the coin to the hold; a sale the quote asset to the contract (`want`, lowercase addresses).
 */
function readSettlerCall(data, want = null) {
  let d;
  try { d = SETTLER.decodeFunctionData('execute', data); } catch { throw new Error('the 0x calldata isn\'t a Settler execute call'); }
  const out = { recipient: String(d.slippage.recipient).toLowerCase(), buyToken: String(d.slippage.buyToken).toLowerCase(), minAmountOut: BigInt(d.slippage.minAmountOut), actions: d.actions.length };
  if (want) {
    if (out.buyToken !== want.buyToken) throw new Error(`the 0x calldata buys ${out.buyToken}, not ${want.buyToken}`);
    if (out.recipient !== want.recipient) throw new Error(`the 0x calldata pays ${out.recipient}, not ${want.recipient}`);
  }
  return out;
}

/**
 * One trade's Settler calldata from 0x: { swapData, buyAmount, minBuyAmount, settler }, or throws (no liquidity, a
 * quote that isn't through AllowanceHolder for exactly this amount, one for another Settler than the registry's
 * now: 0x's API can return the previous Settler for a while after 0x moves to a new one, and the contract uses only
 * the current one, so that quote is refused and the next pass tries again).
 *   - a buy: sell `amount` (already less the fee) of the quote asset for `coin`, paid to `hold`;
 *   - a sale: sell `amount` of `coin` for the quote asset, paid to `contract`.
 */
async function quoteTrade({ chain, contract, side, coin, quote, amount, hold, provider, slippageBps, zeroex = require('./zeroex') }) {
  const p = PARAMS[chain];
  if (!p) throw new Error(`no DEX Budgets on ${chain}`);
  const buy = side === 'buy';
  const [sellToken, buyToken] = buy ? [quote, coin] : [coin, quote];
  const recipient = String(buy ? hold : contract).toLowerCase();
  // Funded during the trade: the contract holds the tokens only once the budget's buy (or the hold's coins) moved in.
  // The Settler is read from 0x's registry on this chain's own provider, once, for 0x's read-back of the quote and this one.
  const settlerNow = settlerOf(provider);
  settlerNow.catch(() => {});
  const q = await zeroex.quote({ chainId: p.chainId, sellToken, buyToken, sellAmount: amount, taker: contract, recipient: buy ? hold : undefined, slippageBps, fundedInBatch: true, settlers: async () => [await settlerNow] });
  // A coin that taxes transfers: the contract lends 0x only what reached it, less than the quote's amount, so a sale
  // through 0x could fail. It isn't bought through 0x (a sale still tries; each is simulated before it's sent).
  if (buy && q.taxBps > 0) throw new Error(`0x reports a ${q.taxBps / 100}% transfer tax on it, which a sale through 0x may not get past`);
  const t = q.transaction;
  if (!t || String(t.to).toLowerCase() !== ZEROEX.allowanceHolder) throw new Error(`0x returned a transaction to ${t?.to}, not its AllowanceHolder`);
  if (BigInt(t.value || 0) !== 0n) throw new Error('0x asked for native coin with the trade');
  let e;
  try { e = AH.decodeFunctionData('exec', t.data); } catch { throw new Error('0x\'s transaction isn\'t an AllowanceHolder exec call'); }
  const settler = await settlerNow;
  if (String(e.operator).toLowerCase() !== settler || String(e.target).toLowerCase() !== settler) throw new Error('0x quoted another Settler than its registry names now (it is moving to a new one): tried again on the next pass');
  if (String(e.token).toLowerCase() !== String(sellToken).toLowerCase() || BigInt(e.amount) !== BigInt(amount)) throw new Error('0x\'s quote spends another token or amount than this trade');
  readSettlerCall(e.data, { buyToken: String(buyToken).toLowerCase(), recipient });
  return { swapData: e.data, buyAmount: q.buyAmount, minBuyAmount: q.minBuyAmount, settler };
}

module.exports = { ROUTE, isZeroEx, buyToTrade, settlerOf, readSettlerCall, quoteTrade, AH, SETTLER };
