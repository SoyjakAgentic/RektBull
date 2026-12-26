/**
 * Virtuals' early warning (docs/BUDGET_ORDERS.md, "Virtuals' early warning"). A Virtuals coin's own code
 * (AgentTokenV3 and V4, the same functions in both) lets its owner and Virtuals' agent factory, at any time:
 *   - refuse transfers to an address (`blacklists`): the user's wallet, so the coin can't be withdrawn from the hold
 *     (it sends only to its owner), or the hold, so nothing can be bought into it;
 *   - make a contract a "liquidity pool" (`isLiquidityPool`): the hold, so every transfer out of it pays the coin's
 *     buy tax;
 *   - set that tax and the sell tax at any rate (`projectBuyTaxBasisPoints`, `projectSellTaxBasisPoints`).
 * Every Virtuals coin read on Base has a 1% tax each way and none of the rest. The trade service reads them, from the
 * coin's own contract, before every budget buy of a Virtuals coin and at every exit check of one it holds: any of them
 * stops the buys, and sells what a budget holds while selling still works (a sale pays VIRTUAL, which the coin doesn't
 * control), within the budget's floor, and the user is told. That is the trade service's rule, not the contract's.
 */
const { ethers } = require('ethers');
const { cached } = require('../lib/cache');

const AGENT = new ethers.Interface([
  'function blacklists(address) view returns (bool)',
  'function isLiquidityPool(address) view returns (bool)',
  'function projectBuyTaxBasisPoints() view returns (uint16)',
  'function projectSellTaxBasisPoints() view returns (uint16)',
]);
const USUAL_TAX_BPS = 100; // 1% each way, on every Virtuals coin read on Base (24 and 25 December 2026)
const SOURCE = 'the coin\'s own contract on Base (Virtuals\' AgentToken)';
const pct = bps => `${Number(bps) / 100}%`;

/**
 * The coin's controls as they stand for one user's hold: { owner_blocked, hold_blocked, hold_is_pool, buy_tax_bps,
 * sell_tax_bps }. `read(chain, to, iface, fn, args)` is the caller's. A read that fails throws. Kept 30 seconds for the
 * exit checks' passes, every value read in the same 30 seconds (its taxes too, never one cached before); `fresh` reads
 * them all now, for what's acted on: a buy, or a sale the warning alone would start.
 */
async function controls(read, token, { owner, hold }, { fresh = false } = {}) {
  const now = async () => {
    const [ownerBlocked, holdBlocked, holdIsPool, t] = await Promise.all([
      read('base', token, AGENT, 'blacklists', [owner]), read('base', token, AGENT, 'blacklists', [hold]),
      read('base', token, AGENT, 'isLiquidityPool', [hold]), readTaxes(read, token),
    ]);
    return { owner_blocked: !!ownerBlocked, hold_blocked: !!holdBlocked, hold_is_pool: !!holdIsPool, ...t };
  };
  return fresh ? now() : cached(`virtuals:controls:${token}:${owner}:${hold}`, 30, now);
}

async function readTaxes(read, token) {
  const [buyTax, sellTax] = await Promise.all([read('base', token, AGENT, 'projectBuyTaxBasisPoints'), read('base', token, AGENT, 'projectSellTaxBasisPoints')]);
  return { buy_tax_bps: Number(buyTax), sell_tax_bps: Number(sellTax) };
}

/**
 * The coin's taxes alone, for the checks before any budget's buy: { buy_tax_bps, sell_tax_bps }, kept 30 seconds. Each
 * budget's buy reads its hold's controls, taxes included, again then (controls with `fresh`).
 */
const taxes = (read, token) => cached(`virtuals:taxes:${token}`, 30, () => readTaxes(read, token));

/**
 * What's changed from Virtuals' usual, in plain words: [{ id, text }], empty when nothing has. Each id names the value
 * seen (a tax with its rate), so a change of it is a new warning, and the same reading seen again isn't.
 */
function warnings(c) {
  const out = [];
  if (c.owner_blocked) out.push({ id: 'owner_blocked', text: 'Virtuals\' token admin has blocked your wallet from receiving the coin, so it can\'t be withdrawn from your hold' });
  if (c.hold_blocked) out.push({ id: 'hold_blocked', text: 'Virtuals\' token admin has blocked your hold from receiving the coin' });
  if (c.hold_is_pool) out.push({ id: `hold_is_pool_${c.buy_tax_bps}`, text: `Virtuals' token admin has marked your hold a "liquidity pool", so every transfer of the coin out of it pays its buy tax (${pct(c.buy_tax_bps)} now)` });
  if (c.buy_tax_bps > USUAL_TAX_BPS) out.push({ id: `buy_tax_${c.buy_tax_bps}`, text: `its tax on buys is ${pct(c.buy_tax_bps)}, above Virtuals' usual ${pct(USUAL_TAX_BPS)}` });
  if (c.sell_tax_bps > USUAL_TAX_BPS) out.push({ id: `sell_tax_${c.sell_tax_bps}`, text: `its tax on sales is ${pct(c.sell_tax_bps)}, above Virtuals' usual ${pct(USUAL_TAX_BPS)}` });
  return out;
}

/** The warnings as one sentence. */
const describe = list => list.map(w => w.text).join('; ');

module.exports = { controls, taxes, warnings, describe, AGENT, USUAL_TAX_BPS, SOURCE };
