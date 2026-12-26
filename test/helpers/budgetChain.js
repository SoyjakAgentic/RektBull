/**
 * A stand-in chain for the budget service's tests (test/memeBudgets.test.js): an RPC provider that answers as the
 * Meme Budgets contract, the tokens and a v2 pool would, with balances, approvals, budgets, positions, receipts, and
 * what was sent. A buy simulated returns what the contract would deliver at the coin's price; a sale simulated with an
 * impossible minimum reverts with BelowMinimum or BelowFloor, as the contract does. The contract's own behaviour is
 * tested against it in contracts/test/memeBudgetsService.test.js; this is only the service's view of it.
 */
const { ethers } = require('ethers');
const tx = require('../../src/trade/memeBudgetTx');
const params = require('../../src/trade/memeBudgetParams');

const E18 = 10n ** 18n;
const CONTRACT = { bsc: '0x' + '3'.repeat(40), base: '0x' + '4'.repeat(40) };
const CHAIN_OF = { 56: 'bsc', 8453: 'base' };
const FEE_WALLET = '0x' + 'fe'.repeat(20);
const V2 = new ethers.Interface(['function getPair(address, address) view returns (address)', 'function getReserves() view returns (uint112, uint112, uint32)', 'function token0() view returns (address)']);
const IMPL = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
const AGENT = require('../../src/trade/virtualsControls').AGENT;

function standIn() {
  const s = {
    tokens: new Map(), allowances: new Map(), native: new Map(),
    budgets: new Map(), recent: new Map(), positions: new Map(), // `${chain}:${id}` / `${chain}:${owner}:${token}`
    buyRate: new Map(), sellRate: new Map(), // token -> coins per wei of the quote asset
    pairs: new Map(), // `${token}:${quote}` -> { pair, coinReserve, quoteReserve }
    receipts: new Map(), sent: [], calls: [], nextId: 7n,
    // Virtuals coins (AgentToken): token -> { blocked: Set, pools: Set, buyTax, sellTax, down }, as Virtuals' admin sets them.
    agents: new Map(),
  };
  const revert = (name, args = []) => Object.assign(new Error(`reverted: ${name}`), { data: tx.BUDGETS.encodeErrorResult(name, args) });
  const k = (...a) => a.map(x => String(x).toLowerCase()).join(':');
  const bal = (token, who) => s.tokens.get(token.toLowerCase())?.get(who.toLowerCase()) ?? 0n;
  const emptyBudget = [ethers.ZeroAddress, 0n, 0, 0, ethers.ZeroAddress, 0, ethers.ZeroAddress, 0n, 0n, 0n, 0n, 0n];
  const emptyPos = [0n, ethers.ZeroAddress, 0n, 0, ethers.ZeroAddress, 0n, 0n, 0n];
  s.holdOf = owner => ethers.getAddress('0x' + ethers.keccak256(ethers.toUtf8Bytes(`hold:${owner.toLowerCase()}`)).slice(-40)).toLowerCase();

  s.provider = chainId => {
    const chain = CHAIN_OF[chainId];
    const contract = CONTRACT[chain];
    const p = params.PARAMS[chain];
    const answer = async ({ from, to, data }) => {
      to = to.toLowerCase();
      if (to === contract) {
        const c = tx.BUDGETS.parseTransaction({ data });
        const out = (...v) => tx.BUDGETS.encodeFunctionResult(c.name, v);
        switch (c.name) {
          case 'FEE_BPS': return out(100);
          case 'FEE_WALLET': return out(FEE_WALLET);
          case 'WRAPPED': return out(p.wrapped);
          case 'FOURMEME_MANAGER': return out(p.fourMemeManager);
          case 'V2_FACTORY': return out(p.v2Factory);
          case 'VIRTUALS_BONDING': return out(p.virtualsBonding);
          case 'CLANKER_FACTORY': return out(p.clankerFactory);
          case 'holdOf': return out(s.holdOf(c.args[0]));
          case 'budgets': return out(...(s.budgets.get(k(chain, c.args[0])) || emptyBudget));
          case 'recentOf': return out((s.recent.get(k(chain, c.args[0])) || []).concat(Array(32).fill([0n, 0n])).slice(0, 32));
          case 'positions': return out(...(s.positions.get(k(chain, c.args[0], c.args[1])) || emptyPos));
          case 'openBudget': return out(s.nextId);
          case 'buy': {
            const [id, token, , amountIn, minOut] = c.args;
            const b = s.budgets.get(k(chain, id));
            if (!b || b[0] === ethers.ZeroAddress) throw revert('BadBudget');
            if (from?.toLowerCase() !== b[4].toLowerCase()) throw revert('NotExecutor');
            if (amountIn > b[7]) throw revert('OverTrade');
            const delivered = (amountIn - amountIn / 100n) * (s.buyRate.get(token.toLowerCase()) ?? 0n);
            if (delivered < minOut) throw revert('BelowMinimum', [delivered, minOut]);
            return out(delivered);
          }
          case 'sell': {
            const [owner, token, , amount, minOut] = c.args;
            const pos = s.positions.get(k(chain, owner, token));
            if (!pos || pos[0] === 0n) throw revert('OverPosition');
            if (from?.toLowerCase() !== pos[1].toLowerCase()) throw revert('NotExecutor');
            if (BigInt(Math.floor(Date.now() / 1000)) > pos[5]) throw revert('SellEnded');
            if (amount > pos[7]) throw revert('OverPosition');
            if (s.refuseSell) throw revert('NotExecutor'); // a test's stand-in for a sale the contract refuses now
            const gross = amount / (s.sellRate.get(token.toLowerCase()) ?? 1n);
            const delivered = gross - gross / 100n;
            const floor = tx.floorOf({ cost: pos[6], amount: pos[7], maxLossBps: pos[3] }, amount);
            if (delivered < floor) throw revert('BelowFloor', [delivered, floor]);
            if (delivered < minOut) throw revert('BelowMinimum', [delivered, minOut]);
            return out(delivered);
          }
          default: throw new Error(`unexpected contract call ${c.name}`);
        }
      }
      if (to === p.v2Factory) {
        const c = V2.parseTransaction({ data });
        const hit = s.pairs.get(k(c.args[0], c.args[1])) || s.pairs.get(k(c.args[1], c.args[0]));
        return V2.encodeFunctionResult('getPair', [hit ? hit.pair : ethers.ZeroAddress]);
      }
      for (const [key, pr] of s.pairs) {
        if (pr.pair.toLowerCase() !== to) continue;
        const [token] = key.split(':');
        const c = V2.parseTransaction({ data });
        const coinIs0 = token < key.split(':')[1];
        if (c.name === 'token0') return V2.encodeFunctionResult('token0', [coinIs0 ? token : key.split(':')[1]]);
        return V2.encodeFunctionResult('getReserves', coinIs0 ? [pr.coinReserve, pr.quoteReserve, 0] : [pr.quoteReserve, pr.coinReserve, 0]);
      }
      const agent = s.agents.get(to);
      const ac = agent && AGENT.parseTransaction({ data });
      if (ac) {
        if (agent.down) throw new Error('the node did not answer');
        const out = v => AGENT.encodeFunctionResult(ac.name, [v]);
        switch (ac.name) {
          case 'blacklists': return out(agent.blocked.has(ac.args[0].toLowerCase()));
          case 'isLiquidityPool': return out(agent.pools.has(ac.args[0].toLowerCase()));
          case 'projectBuyTaxBasisPoints': return out(agent.buyTax);
          default: return out(agent.sellTax);
        }
      }
      if (s.tokens.has(to)) {
        const c = tx.ERC20.parseTransaction({ data });
        const out = v => tx.ERC20.encodeFunctionResult(c.name, [v]);
        switch (c.name) {
          case 'decimals': return out(18);
          case 'symbol': return out('TKN');
          case 'totalSupply': return out(10n ** 27n);
          case 'balanceOf': return out(bal(to, c.args[0]));
          case 'allowance': return out(s.allowances.get(k(to, c.args[0], c.args[1])) ?? 0n);
          default: throw new Error(`unexpected token call ${c.name}`);
        }
      }
      throw new Error(`unexpected call to ${to}`);
    };
    return {
      getCode: async a => (a.toLowerCase() === contract ? '0x6080' : '0x'),
      getBalance: async a => s.native.get(a.toLowerCase()) ?? 0n,
      getStorage: async (a, slot) => {
        const impl = slot === IMPL && require('../../src/trade/memeRouterParams').PARAMS.base.implementations[a.toLowerCase()];
        return impl ? ethers.zeroPadValue(impl, 32) : ethers.ZeroHash;
      },
      getFeeData: async () => ({ maxFeePerGas: 1_000_000_000n, gasPrice: 1_000_000_000n }),
      // The account's count: one past the highest nonce it has sent on this chain (what a node's pending count sees).
      getTransactionCount: async a => Math.max(0, ...s.sent.filter(x => x.chain === chain && x.tx.from?.toLowerCase() === String(a).toLowerCase()).map(x => x.tx.nonce + 1)),
      getTransactionReceipt: async h => s.receipts.get(h) || null,
      broadcastTransaction: async raw => { if (s.broadcastError) throw s.broadcastError; s.sent.push({ chain, raw, tx: ethers.Transaction.from(raw) }); },
      call: async c => { s.calls.push({ to: c.to.toLowerCase() }); return answer(c); },
    };
  };
  s.hold = (token, owner, amount) => { const t = token.toLowerCase(); if (!s.tokens.has(t)) s.tokens.set(t, new Map()); s.tokens.get(t).set(owner.toLowerCase(), amount); };
  s.agent = token => { const t = token.toLowerCase(); if (!s.agents.has(t)) s.agents.set(t, { blocked: new Set(), pools: new Set(), buyTax: 100, sellTax: 100, down: false }); return s.agents.get(t); };
  s.approve = (token, owner, spender, amount) => s.allowances.set(k(token, owner, spender), amount);
  s.setBudget = (chain, id, b) => s.budgets.set(k(chain, id), [b.owner, b.validUntil, b.maxLossBps, b.maxBuys, b.executor, b.periodSecs, b.quote, b.perTradeMax, b.periodMax, b.totalMax, b.totalUsed || 0n, b.maxMcap]);
  s.setPosition = (chain, owner, token, p) => s.positions.set(k(chain, owner, token), p ? [p.budgetId, p.executor, p.openedAt || 0n, p.maxLossBps, p.quote, p.sellUntil ?? BigInt(Math.floor(Date.now() / 1000) + 60 * 86400), p.cost, p.amount] : null);
  /** A receipt for a sent transaction, with the contract's events in it. */
  s.land = (chain, hash, events, status = 1) => s.receipts.set(hash, {
    status, logs: events.map(([name, values]) => ({ address: CONTRACT[chain], ...tx.BUDGETS.encodeEventLog(name, values) })),
  });
  return s;
}

module.exports = { standIn, E18, CONTRACT, FEE_WALLET };
