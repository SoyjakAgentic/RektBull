/**
 * Signing guard audit GD-8: automatic-trading grants are checked for who may use them, not for how much or how long.
 *
 * (a) The MetaMask delegation is checked for a methods caveat, not for which methods, and not for the expiry or the
 * NonceEnforcer that "Stop all automatic trading" relies on.
 *
 * public/guard.js checkTyped, DelegationManager: the redeemer must be RektBull's session key and the target the Trade
 * Router, and some AllowedMethodsEnforcer caveat must exist (`cav.some(c => c.enforcer === dl.methods)`), whatever its
 * terms. The server (src/trade/permissions.js checkDelegation) requires exactly five caveats: also a TimestampEnforcer
 * within 30 days, AllowedMethods = only the router's swap, and the NonceEnforcer the page's stop moves on (TS2-1). A
 * compromised API's delegation with every router method allowed (setLimits, setOperator…), no expiry and no nonce
 * passes the guard; the page's stop (incrementNonce) wouldn't end it, and the session key could raise the router's limits
 * as the user. docs/SIGNING_GUARD.md says "limited … to listed methods".
 *
 * (b) A meme budget's openBudget is checked for its executor only: its totals, per-trade and loss limits (what "the most
 * a user can lose is the budget" means) are the API's, and the approval before it is unlimited (the contract is pinned
 * `unlimited`). A compromised API opens a budget of everything with maxLossBps 10,000 (exits may sell at any loss).
 *
 * (c) GMX automatic trading's terms are the API's own typed data (public/gmx-auto.js signs `prep.typed_data` as given;
 * Hyperliquid's and Aster's are built in the page from what the user typed): the guard checks the account and key only,
 * so the API's limits, leverage, markets, thin markets and end date are what the user signs and the signing service holds.
 *
 * Expected (safe) behaviour asserted here: the guard holds the delegation to the server's five caveats, and a budget to
 * the limits the user typed (none is registered today, so a budget allowing a 100% loss on exits is refused).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');
const core = require('@metamask/delegation-core');
const env = require('../src/config/env');
const guardPins = require('../src/pages/guardPins');
const networks = require('../src/trade/networks');
const permissions = require('../src/trade/permissions');
const { createGuard } = require('../public/guard');

const USER = '0x' + 'ab'.repeat(20);
const SESSION = '0x' + '5e'.repeat(20);
const MEME_BUDGETS = '0x' + '7b'.repeat(20);
const EXECUTOR = '0x' + 'e1'.repeat(20);
const pins = JSON.parse(JSON.stringify(guardPins.build({ ...env, sessionKeyAddress: SESSION, memeBudgets: { base: MEME_BUDGETS }, memeBudgetsExecutor: EXECUTOR })));
const g = createGuard({ pins, ethers, location: { host: 'rektbull.test', origin: 'https://rektbull.test', pathname: '/trade' } });
const net = networks.network(84532);
const SET_LIMITS = new ethers.Interface(['function setLimits(uint128,uint128,uint32,uint64)', 'function setOperator(address)']);

test('GD-8: a delegation allowing every router method, never expiring and outside the NonceEnforcer, is refused', async () => {
  const caveats = [
    { enforcer: net.mm.RedeemerEnforcer, terms: core.createRedeemerTerms({ redeemers: [SESSION] }) },
    { enforcer: net.mm.AllowedTargetsEnforcer, terms: core.createAllowedTargetsTerms({ targets: [net.router] }) },
    { enforcer: net.mm.AllowedMethodsEnforcer, terms: core.createAllowedMethodsTerms({ selectors: [permissions.SWAP_SELECTOR, SET_LIMITS.getFunction('setLimits').selector, SET_LIMITS.getFunction('setOperator').selector] }) },
  ];
  const td = { domain: { name: 'DelegationManager', version: '1', chainId: 84532, verifyingContract: net.delegationManager }, types: permissions.TYPES, primaryType: 'Delegation',
    message: { delegate: SESSION, delegator: USER, authority: core.ROOT_AUTHORITY, caveats, salt: '1' } };
  await assert.rejects(g.evm('eth_signTypedData_v4', [USER, JSON.stringify(td)], { address: USER, chainId: 84532 }), err => err.code === 'rb_guard',
    'the guard signed a delegation with setLimits/setOperator allowed, no TimestampEnforcer and no NonceEnforcer');
});

test('GD-8b: a meme budget of everything, allowing exits at a 100% loss, is refused', async () => {
  const memeBudgetTx = require('../src/trade/memeBudgetTx');
  const WETH = '0x4200000000000000000000000000000000000006';
  const big = 2n ** 128n - 1n;
  const c = memeBudgetTx.openCall(MEME_BUDGETS, { executor: EXECUTOR, quote: WETH, perTradeMax: big, periodMax: big, periodSecs: 1, maxBuys: 32, totalMax: big, maxMcap: 2n ** 256n - 1n, validUntil: BigInt(Math.floor(Date.now() / 1000) + 30 * 86400), maxLossBps: 10000 });
  const ERC20 = new ethers.Interface(['function approve(address,uint256)']);
  await g.evm('eth_sendTransaction', [{ from: USER, to: WETH, data: ERC20.encodeFunctionData('approve', [MEME_BUDGETS, ethers.MaxUint256]), value: '0x0' }], { address: USER, chainId: 8453 }); // control: pinned unlimited
  // What the user typed (public/evm-budgets.js registers it): 0.01 WETH a buy, 0.05 a day, 5 buys a day, 0.2 in all,
  // a $5M ceiling, 7 days, exits at no more than a 30% loss.
  g.expect('limits', { venue: 'meme_budget', quote: 'WETH', buy: 0.01, day: 0.05, buys_per_day: 5, total: 0.2, days: 7, ceiling: 5_000_000, max_loss_pct: 30 });
  const mine = memeBudgetTx.openCall(MEME_BUDGETS, { executor: EXECUTOR, quote: WETH, perTradeMax: 10n ** 16n, periodMax: 5n * 10n ** 16n, periodSecs: 86400, maxBuys: 5, totalMax: 2n * 10n ** 17n, maxMcap: 5_000_000n * 10n ** 18n, validUntil: BigInt(Math.floor(Date.now() / 1000) + 7 * 86400), maxLossBps: 3000 });
  await g.evm('eth_sendTransaction', [{ from: USER, to: mine.to, data: mine.data, value: '0x0' }], { address: USER, chainId: 8453 });
  await assert.rejects(g.evm('eth_sendTransaction', [{ from: USER, to: c.to, data: c.data, value: '0x0' }], { address: USER, chainId: 8453 }), err => err.code === 'rb_guard',
    'the guard passed openBudget with every limit at its maximum and maxLossBps 10,000');
});

test('GD-8c: GMX automatic-trading terms the user didn\'t type ($1B a trade, 100x, thin markets) are refused', async () => {
  const G = require('../public/gmx-auto-core');
  const KEY = '0x' + '4b'.repeat(20);
  g.expect('given', KEY);
  // What the user typed (public/gmx-auto.js registers it): $50 a trade, $200 a day, 3x, no thin markets, 7 days.
  g.expect('limits', { venue: 'gmx', max_trade_usd: 50, max_day_usd: 200, max_leverage: 3, days: 7, max_orders: 100, float_eth: 0.01, top_up_eth: 0.002, markets: null, thin_markets: false });
  await g.evm('eth_signTypedData_v4', [USER, JSON.stringify(G.typedData({ venue: G.VENUE, account: USER, subaccount: KEY, validUntil: Date.now() + 7 * 86400000, maxTradeUsd: 50, maxDayUsd: 200, maxLeverage: 3, markets: [], thinMarkets: false, issuedAt: Date.now() }, 42161))], { address: USER, chainId: 42161 });
  const td = G.typedData({ venue: G.VENUE, account: USER, subaccount: KEY, validUntil: Date.now() + 30 * 86400000, maxTradeUsd: 1e9, maxDayUsd: 1e9, maxLeverage: 100, markets: [], thinMarkets: true, issuedAt: Date.now() }, 42161);
  await assert.rejects(g.evm('eth_signTypedData_v4', [USER, JSON.stringify(td)], { address: USER, chainId: 42161 }), err => err.code === 'rb_guard',
    'the guard signed GMX terms of $1,000,000,000 a trade at 100x in thin markets, none of which the page registered from the user');
});
