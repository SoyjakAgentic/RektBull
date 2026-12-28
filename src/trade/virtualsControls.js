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

/**
 * The Trade desk's high risk on every Virtuals buy (the coin goes to the user's own wallet, not a hold): what the coin's
 * code allows, not a claim that Virtuals has used it. A plain wallet can't be made a "pool", and a blacklist checks only
 * the recipient, so a wallet blacklisted later can still sell; what can stop a sale is the coin's pool blacklisted, or
 * its tax on transfers to pools raised.
 */
const TRADE_RISK = {
  id: 'virtuals_controls', severity: 'high',
  title: 'Virtuals can block transfers of this coin to any address and tax its transfers to and from contracts at any rate',
  evidence: 'AgentToken (V3 and V4): the coin\'s owner and Virtuals\' agent factory can, before and after graduation, refuse transfers to any address (addBlacklistAddress; its pool too, which stops sales), make any contract a "liquidity pool" (addLiquidityPool; a smart-contract wallet too, not a plain one) and set the tax on transfers from and to pools at any rate, with no cap (setProjectTaxRates)',
  source: 'Virtuals\' AgentToken contract (verified source on Base)',
};
const TRADE_RISK_MESSAGE = 'This is a Virtuals coin: its code lets Virtuals block transfers of it to any address (its pool too, which stops sales) and raise its tax on sales, or on moving it out of a smart-contract wallet, to any rate. That\'s what the code allows, not a claim that Virtuals has done it. Read it, then confirm to go ahead.';

/**
 * For the Trade desk, read now: { wallet_blocked, wallet_is_pool, buy_tax_bps, sell_tax_bps } for the wallet that would
 * hold the coin. A read that fails throws, except that a wallet read as blocked is { wallet_blocked: true } whatever
 * else failed: that alone refuses the buy.
 */
async function forWallet(read, token, wallet) {
  const [blocked, pool, t] = await Promise.allSettled([
    read('base', token, AGENT, 'blacklists', [wallet]), read('base', token, AGENT, 'isLiquidityPool', [wallet]), readTaxes(read, token),
  ]);
  if (blocked.status === 'fulfilled' && blocked.value) return { wallet_blocked: true };
  const failed = [blocked, pool, t].find(r => r.status === 'rejected');
  if (failed) throw failed.reason;
  return { wallet_blocked: false, wallet_is_pool: !!pool.value, ...t.value };
}

/**
 * Does the coin's own code have AgentToken's controls (a blacklist, "pools" and their tax)? A Virtuals agent token that
 * a graduation made, at its own address, isn't in the curve's records, so it's known by its code: every coin that
 * answers these is warned of them, whoever made it. A call the coin refuses (a revert) is a no, kept a day. A node
 * answers "0x" for an address with no code, so an answer that doesn't decode is checked against the address's code:
 * none is a no (not kept: code may be put there); code that gave it, like any read that fails (no endpoint answered,
 * a node's own error such as a rate limit), throws and isn't kept, and the buy is asked to confirm that it couldn't
 * be told.
 */
async function isAgentToken(read, token, codeAt = t => require('../providers/rpc').evmRpc('base', 'eth_getCode', [t, 'latest'])) {
  const cache = require('../lib/cache');
  const key = `virtuals:agent_token:${token}`;
  const hit = await cache.get(key);
  if (hit !== null && hit !== undefined) return hit;
  const answers = (fn, args) => read('base', token, AGENT, fn, args).then(() => true, err => {
    if (require('../providers/rpc').isRevert(err) || err.code === 'CALL_EXCEPTION') return false;
    if (err.code === 'BAD_DATA') return 'undecoded';
    throw err;
  });
  const got = await Promise.all([
    answers('projectBuyTaxBasisPoints'), answers('isLiquidityPool', [ZERO]), answers('blacklists', [ZERO]),
  ]);
  if (got.includes('undecoded')) {
    const code = await codeAt(token);
    if (!code || code === '0x') return false; // no contract there: nothing to have controls
    throw Object.assign(new Error('the coin\'s contract gave an answer to AgentToken\'s calls that doesn\'t decode'), { code: 'BAD_DATA' });
  }
  const yes = got.every(Boolean);
  await cache.set(key, yes, 86400);
  return yes;
}
const ZERO = '0x0000000000000000000000000000000000000000';

/** A view call on Base through RektBull's RPC (providers/rpc, counted like every call), for callers without their own. */
async function readOnBase(chain, to, iface, fn, args = []) {
  const raw = await require('../providers/rpc').evmRpc(chain, 'eth_call', [{ to, data: iface.encodeFunctionData(fn, args) }, 'latest']);
  const r = iface.decodeFunctionResult(fn, raw);
  return r.length === 1 ? r[0] : r;
}

/** What's changed from Virtuals' usual for that wallet, as high risks to confirm (each id names the value seen); the block is the caller's refusal. */
function walletRisks(c) {
  const out = [];
  const risk = (id, title) => out.push({ id: `virtuals_${id}`, severity: 'high', title, evidence: `read now from the coin's contract: ${title}`, source: SOURCE });
  if (c.wallet_is_pool) risk(`wallet_is_pool_${c.buy_tax_bps}_${c.sell_tax_bps}`, `Virtuals' token admin has marked your wallet a "liquidity pool", so moving the coin out of it pays its tax (${pct(c.buy_tax_bps)} now)`);
  if (c.buy_tax_bps > USUAL_TAX_BPS) risk(`buy_tax_${c.buy_tax_bps}`, `this coin's tax on buys is ${pct(c.buy_tax_bps)}, above Virtuals' usual ${pct(USUAL_TAX_BPS)}`);
  if (c.sell_tax_bps > USUAL_TAX_BPS) risk(`sell_tax_${c.sell_tax_bps}`, `this coin's tax on sales is ${pct(c.sell_tax_bps)}, above Virtuals' usual ${pct(USUAL_TAX_BPS)}`);
  return out;
}

/** The warnings as one sentence. */
const describe = list => list.map(w => w.text).join('; ');

module.exports = { controls, taxes, warnings, describe, forWallet, isAgentToken, readOnBase, walletRisks, TRADE_RISK, TRADE_RISK_MESSAGE, AGENT, USUAL_TAX_BPS, SOURCE };
