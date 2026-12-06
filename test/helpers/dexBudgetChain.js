/**
 * A stand-in chain for the DEX budget service's tests (test/dexBudgets.test.js): an RPC provider that answers as the
 * DEX Budgets contract and the tokens would, with balances, approvals, budgets, positions, the pools its venues'
 * factories record (poolOf), receipts, and what was sent. Like the contract, a buy or a sale is refused without the
 * budget's (or position's) checker's EIP-712 signature for exactly that trade (budget, coin, route, side, amount, least
 * out, and the budget's totalUsed or the position's amount), before its deadline, used once. A buy simulated returns what it would deliver at the coin's price; a sale simulated with an impossible
 * minimum reverts with BelowMinimum or BelowFloor. The contract itself is tested in contracts/test/dexBudgets*.test.js;
 * this is only the service's view of it.
 */
const { ethers } = require('ethers');
const tx = require('../../src/trade/dexBudgetTx');
const params = require('../../src/trade/dexBudgetParams');
const { evmCheckDigest } = require('../../src/checks/evmCheck');

const E18 = 10n ** 18n;
const CONTRACT = '0x' + '5'.repeat(40);
const FEE_WALLET = '0x' + 'fe'.repeat(20);

function standIn(chain = 'base') {
  const p = params.PARAMS[chain];
  const s = {
    tokens: new Map(), allowances: new Map(), native: new Map(), supply: 10n ** 24n,
    budgets: new Map(), positions: new Map(), pools: new Map(), // `${token}:${quote}:${venue}:${fee}:${tick}:${native}` -> pool
    buyRate: new Map(), sellRate: new Map(), receipts: new Map(), sent: [], nextId: 7n,
  };
  const revert = (name, args = []) => Object.assign(new Error(`reverted: ${name}`), { data: tx.BUDGETS.encodeErrorResult(name, args) });
  const k = (...a) => a.map(x => String(x).toLowerCase()).join(':');
  const bal = (token, who) => s.tokens.get(token.toLowerCase())?.get(who.toLowerCase()) ?? 0n;
  const routeKey = (token, quote, r) => k(token, quote, r[0], r[1], r[2], r[3]);
  const emptyBudget = [ethers.ZeroAddress, 0n, 0, 0, 0, ethers.ZeroAddress, 0, ethers.ZeroAddress, ethers.ZeroAddress, 0n, 0n, 0n, 0n, 0n, 0n];
  const emptyPos = [0n, ethers.ZeroAddress, ethers.ZeroAddress, 0n, 0, ethers.ZeroAddress, 0n, 0n, 0n];
  s.holdOf = owner => ethers.getAddress('0x' + ethers.keccak256(ethers.toUtf8Bytes(`dexhold:${owner.toLowerCase()}`)).slice(-40)).toLowerCase();
  s.usedChecks = new Set();
  const signedBy = (id, token, r, sell, amount, minOut, seq, deadline, sig, checker) => {
    if (BigInt(deadline) < BigInt(Math.floor(Date.now() / 1000))) return false;
    const digest = evmCheckDigest({ chainId: params.PARAMS[chain].chainId, contract: CONTRACT, budgetId: BigInt(id), token, route: { venue: Number(r[0]), fee: Number(r[1]), tickSpacing: Number(r[2]), native: r[3] }, sell, amount, minOut, seq, deadline: BigInt(deadline) });
    try { return ethers.recoverAddress(digest, sig).toLowerCase() === checker.toLowerCase() && !s.usedChecks.has(digest) && digest; } catch { return false; }
  };

  const answer = async ({ from, to, data }) => {
    to = to.toLowerCase();
    if (to === CONTRACT) {
      const c = tx.BUDGETS.parseTransaction({ data });
      const out = (...v) => tx.BUDGETS.encodeFunctionResult(c.name, v);
      switch (c.name) {
        case 'FEE_BPS': return out(100);
        case 'FEE_WALLET': return out(FEE_WALLET);
        case 'WRAPPED': return out(p.wrapped);
        case 'venueCount': return out(p.venues.length);
        case 'venueOf': { const v = p.venues[Number(c.args[0]) - 1]; return out([v.lookup, v.swapKind, v.feeBps, v.factory]); }
        case 'isQuote': return out([p.wrapped, ...p.stableQuotes].map(a => a.toLowerCase()).includes(c.args[0].toLowerCase()));
        case 'holdOf': return out(s.holdOf(c.args[0]));
        case 'budgets': return out(...(s.budgets.get(k(c.args[0])) || emptyBudget));
        case 'recentOf': return out(Array(32).fill([0n, 0n]));
        case 'positions': return out(...(s.positions.get(k(c.args[0], c.args[1])) || emptyPos));
        case 'poolOf': return out(s.pools.get(routeKey(c.args[0], c.args[1], c.args[2])) || ethers.ZeroAddress);
        case 'openBudget': return out(s.nextId);
        case 'buy': {
          const [id, token, r, amountIn, minOut, deadline, sig] = c.args;
          const b = s.budgets.get(k(id));
          if (!b || b[0] === ethers.ZeroAddress) throw revert('BadBudget');
          if (from?.toLowerCase() !== b[5].toLowerCase()) throw revert('NotExecutor');
          if (amountIn > b[9]) throw revert('OverTrade');
          if (!signedBy(id, token, r, false, amountIn, minOut, b[12], deadline, sig, b[7])) throw revert('NotChecked');
          if (!s.pools.get(routeKey(token, b[8], r))) throw revert('VenueNotAllowed');
          const delivered = (amountIn - amountIn / 100n) * (s.buyRate.get(token.toLowerCase()) ?? 0n);
          if (delivered < minOut) throw revert('BelowMinimum', [delivered, minOut]);
          return out(delivered);
        }
        case 'sell': {
          const [owner, token, r, amount, minOut, deadline, sig] = c.args;
          const pos = s.positions.get(k(owner, token));
          if (!pos || pos[0] === 0n) throw revert('OverPosition');
          if (from?.toLowerCase() !== pos[1].toLowerCase()) throw revert('NotExecutor');
          if (!signedBy(pos[0], token, r, true, amount, minOut, pos[8], deadline, sig, pos[2])) throw revert('NotChecked');
          if (amount > pos[8]) throw revert('OverPosition');
          const gross = amount / (s.sellRate.get(token.toLowerCase()) ?? 1n);
          const delivered = gross - gross / 100n;
          const floor = tx.floorOf({ cost: pos[7], amount: pos[8], maxLossBps: pos[4] }, amount);
          if (delivered < floor) throw revert('BelowFloor', [delivered, floor]);
          if (delivered < minOut) throw revert('BelowMinimum', [delivered, minOut]);
          return out(delivered);
        }
        default: throw new Error(`unexpected contract call ${c.name}`);
      }
    }
    if (s.tokens.has(to)) {
      const c = tx.ERC20.parseTransaction({ data });
      const out = v => tx.ERC20.encodeFunctionResult(c.name, [v]);
      switch (c.name) {
        case 'decimals': return out(18);
        case 'symbol': return out('DEXC');
        case 'totalSupply': return out(s.supply);
        case 'balanceOf': return out(bal(to, c.args[0]));
        case 'allowance': return out(s.allowances.get(k(to, c.args[0], c.args[1])) ?? 0n);
        default: throw new Error(`unexpected token call ${c.name}`);
      }
    }
    throw new Error(`unexpected call to ${to}`);
  };
  s.provider = () => ({
    getCode: async a => (a.toLowerCase() === CONTRACT ? '0x6080' : '0x'),
    getBalance: async a => s.native.get(a.toLowerCase()) ?? 0n,
    getFeeData: async () => ({ maxFeePerGas: 1_000_000_000n, gasPrice: 1_000_000_000n }),
    getTransactionCount: async () => 0,
    getTransactionReceipt: async h => s.receipts.get(h) || null,
    broadcastTransaction: async raw => { if (s.broadcastError) throw s.broadcastError; s.sent.push({ raw, tx: ethers.Transaction.from(raw) }); },
    call: async c => answer(c),
    // What the checks service's ethers.Contract uses.
    getNetwork: async () => new ethers.Network(chain, params.PARAMS[chain].chainId),
    resolveName: async n => n,
  });
  s.hold = (token, owner, amount) => { const t = token.toLowerCase(); if (!s.tokens.has(t)) s.tokens.set(t, new Map()); s.tokens.get(t).set(owner.toLowerCase(), amount); };
  s.approve = (token, owner, spender, amount) => s.allowances.set(k(token, owner, spender), amount);
  s.pool = (token, quote, route, pool) => s.pools.set(routeKey(token, quote, tx.tuple(route)), pool);
  s.setBudget = (id, b) => s.budgets.set(k(id), [b.owner, b.validUntil, b.maxLossBps, b.maxImpactBps, b.maxBuys, b.executor, b.periodSecs, b.checker, b.quote, b.perTradeMax, b.periodMax, b.totalMax, b.totalUsed || 0n, b.minLiquidity, b.maxMcap]);
  s.setPosition = (owner, token, x) => s.positions.set(k(owner, token), x ? [x.budgetId, x.executor, x.checker, 0n, x.maxLossBps, x.quote, x.sellUntil ?? BigInt(Math.floor(Date.now() / 1000) + 60 * 86400), x.cost, x.amount] : null);
  s.land = (hash, events, status = 1, extra = []) => s.receipts.set(hash, {
    status, logs: [...extra, ...events.map(([name, values]) => ({ address: CONTRACT, ...tx.BUDGETS.encodeEventLog(name, values) }))],
  });
  return s;
}

module.exports = { standIn, E18, CONTRACT, FEE_WALLET };
