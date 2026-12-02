/**
 * RektBull's Meme Budgets contract (contracts/contracts/RektBullMemeBudgets.sol, docs/BUDGET_ORDERS.md "BNB Chain and
 * Base"), as the trade service speaks to it: the calls the user's wallet sends (open, cancel, withdraw), the calls the
 * executor sends (buy, sell), the reads, the events and the errors. contracts/test/memeBudgetsService.test.js runs
 * every one of these against the contract itself, so this file can't drift from it.
 */
const { ethers } = require('ethers');

const BUDGETS = new ethers.Interface([
  'function openBudget((address executor, address quote, uint128 perTradeMax, uint128 periodMax, uint32 periodSecs, uint8 maxBuys, uint128 totalMax, uint256 maxMcap, uint64 validUntil, uint16 maxLossBps) p) returns (uint256 id)',
  'function cancelBudget(uint256 id)',
  'function withdraw(address token)',
  'function endPosition(address token)',
  'function buy(uint256 id, address token, uint8 venue, uint256 amountIn, uint256 minOut) returns (uint256 delivered)',
  'function sell(address owner, address token, uint8 venue, uint256 amount, uint256 minOut) returns (uint256 delivered)',
  'function budgets(uint256 id) view returns (address owner, uint64 validUntil, uint16 maxLossBps, uint8 maxBuys, address executor, uint32 periodSecs, address quote, uint128 perTradeMax, uint128 periodMax, uint128 totalMax, uint128 totalUsed, uint256 maxMcap)',
  'function positions(address owner, address token) view returns (uint256 budgetId, address executor, uint64 openedAt, uint16 maxLossBps, address quote, uint64 sellUntil, uint128 cost, uint128 amount)',
  'function recentOf(uint256 id) view returns ((uint64 at, uint192 amount)[32])',
  'function holdOf(address owner) view returns (address)',
  'function budgetCount() view returns (uint256)',
  'function FEE_BPS() view returns (uint16)',
  'function FEE_WALLET() view returns (address)',
  'function WRAPPED() view returns (address)',
  'function FOURMEME_MANAGER() view returns (address)',
  'function V2_FACTORY() view returns (address)',
  'function VIRTUALS_BONDING() view returns (address)',
  'function VIRTUAL() view returns (address)',
  'function CLANKER_FACTORY() view returns (address)',
  'function POOL_MANAGER() view returns (address)',
  'function isFourMemeCode(bytes32) view returns (bool)',
  'function isClankerHook(address) view returns (bool)',
  'event BudgetOpened(uint256 indexed id, address indexed owner, address executor, address quote, uint256 perTradeMax, uint256 periodMax, uint256 periodSecs, uint256 maxBuys, uint256 totalMax, uint256 maxMcap, uint256 validUntil, uint256 maxLossBps)',
  'event BudgetCancelled(uint256 indexed id, address indexed owner)',
  'event BudgetBought(uint256 indexed id, address indexed owner, address indexed token, uint8 venue, uint256 amountIn, uint256 paid, uint256 fee, uint256 delivered, uint256 supply)',
  'event BudgetSold(address indexed owner, address indexed token, uint8 venue, uint256 sold, uint256 delivered, uint256 fee, uint256 cost, uint256 floor)',
  'event PositionWithdrawn(address indexed owner, address indexed token, uint256 amount)',
  'event PositionEnded(address indexed owner, address indexed token)',
  'error BadConfig()', 'error BadBudget()', 'error NotOwner()', 'error NotExecutor()', 'error Expired()', 'error NoMinimum()',
  'error OverTrade()', 'error OverPeriod()', 'error TooManyBuys()', 'error OverTotal()', 'error AboveMcap()', 'error CoinNotAllowed()',
  'error VenueNotAllowed()', 'error PositionElsewhere()', 'error OverPosition()', 'error BelowMinimum(uint256 delivered, uint256 minimum)',
  'error BelowFloor(uint256 delivered, uint256 floor)', 'error NotAllowed()', 'error SellEnded()',
]);
const ERC20 = new ethers.Interface([
  'function balanceOf(address) view returns (uint256)', 'function allowance(address, address) view returns (uint256)',
  'function approve(address, uint256) returns (bool)', 'function decimals() view returns (uint8)', 'function symbol() view returns (string)',
  'function totalSupply() view returns (uint256)', 'function deposit() payable',
]);

const VENUE = { fourmeme_curve: 1, v2: 2, virtuals_curve: 3, clanker_v4: 4 };
const VENUE_NAMES = { 1: 'four.meme\'s curve', 2: 'the coin\'s v2 pool', 3: 'Virtuals\' curve', 4: 'the coin\'s Uniswap v4 pool' };
const MAX_BUYS = 32;
const MAX_TERM_S = 30 * 86400;
const MAX_UINT = (1n << 256n) - 1n;

const call = (to, data, label, value = 0n) => ({ to, data, value: '0x' + BigInt(value).toString(16), label });

/** The user's calls: openBudget with these limits (bigints and numbers, as the contract takes them). */
const openCall = (contract, p) => call(contract, BUDGETS.encodeFunctionData('openBudget', [[
  p.executor, p.quote, p.perTradeMax, p.periodMax, p.periodSecs, p.maxBuys, p.totalMax, p.maxMcap, p.validUntil, p.maxLossBps,
]]), 'Open the budget');
const cancelCall = (contract, id) => call(contract, BUDGETS.encodeFunctionData('cancelBudget', [id]), 'Cancel the budget');
const withdrawCall = (contract, token) => call(contract, BUDGETS.encodeFunctionData('withdraw', [token]), 'Withdraw the coins to your wallet');
const approveCall = (token, spender, amount, symbol) => call(token, ERC20.encodeFunctionData('approve', [spender, amount]), amount === 0n ? `Revoke the budget's ${symbol} approval` : `Approve the budget for ${symbol}`);
const wrapCall = (wrapped, amount, symbol) => call(wrapped, ERC20.encodeFunctionData('deposit'), `Wrap into ${symbol}`, amount);

/** The executor's calls. */
const buyData = (id, token, venue, amountIn, minOut) => BUDGETS.encodeFunctionData('buy', [id, token, venue, amountIn, minOut]);
const sellData = (owner, token, venue, amount, minOut) => BUDGETS.encodeFunctionData('sell', [owner, token, venue, amount, minOut]);

/** The contract's own error in a revert's data: { name, args } or null. */
function budgetError(data) {
  const hex = typeof data === 'string' ? data.match(/0x[0-9a-fA-F]{8,}/)?.[0] : null;
  if (!hex) return null;
  try { const e = BUDGETS.parseError(hex); return e ? { name: e.name, args: [...e.args] } : null; } catch { return null; }
}
const revertData = err => err?.data || err?.info?.error?.data || err?.error?.data || err?.message;

/**
 * What a budget may still buy right now, as the contract counts it (_windowSlot and the total): the amount, the buys
 * left in the rolling period, and what the period has used.
 */
function room(b, recent, nowS) {
  const since = nowS > Number(b.periodSecs) ? nowS - Number(b.periodSecs) : 0;
  let used = 0n; let count = 0; let free = 0;
  for (const m of recent) {
    // By position: a decoded Result is an array, and its field `at` would be Array.prototype.at.
    const [at, amount] = Array.isArray(m) ? [m[0], m[1]] : [m.at, m.amount];
    if (BigInt(amount) > 0n && Number(at) >= since) { used += BigInt(amount); count++; } else free++;
  }
  const buysLeft = Math.max(0, Math.min(Number(b.maxBuys) - count, free));
  const periodLeft = BigInt(b.periodMax) > used ? BigInt(b.periodMax) - used : 0n;
  const totalLeft = BigInt(b.totalMax) > BigInt(b.totalUsed) ? BigInt(b.totalMax) - BigInt(b.totalUsed) : 0n;
  let amount = BigInt(b.perTradeMax);
  if (periodLeft < amount) amount = periodLeft;
  if (totalLeft < amount) amount = totalLeft;
  if (!buysLeft || nowS > Number(b.validUntil)) amount = 0n;
  return { amount, buysLeft, periodUsed: used, totalLeft };
}

/** The exit rule's floor for selling `sold` of a position, as the contract computes it. */
function floorOf(p, sold) {
  const cost = BigInt(p.cost); const amount = BigInt(p.amount);
  if (amount === 0n) return 0n;
  const share = cost * BigInt(sold) / amount;
  const keep = BigInt(10_000 - Number(p.maxLossBps));
  return (share * keep + 9_999n) / 10_000n;
}

/** The contract's events in a receipt's logs (only those from the contract): { name, args }. */
function events(logs, contract) {
  const out = [];
  for (const l of logs || []) {
    if (String(l.address).toLowerCase() !== String(contract).toLowerCase()) continue;
    try { const e = BUDGETS.parseLog(l); if (e) out.push({ name: e.name, args: e.args }); } catch { /* not ours */ }
  }
  return out;
}

const plain = o => JSON.parse(JSON.stringify(o, (_, v) => (typeof v === 'bigint' ? v.toString() : v)));

module.exports = {
  BUDGETS, ERC20, VENUE, VENUE_NAMES, MAX_BUYS, MAX_TERM_S, MAX_UINT,
  openCall, cancelCall, withdrawCall, approveCall, wrapCall, buyData, sellData, budgetError, revertData, room, floorOf, events, plain,
};
