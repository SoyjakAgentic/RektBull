/**
 * A token's warning signs, each with its source, and the newest pools a chain's tokens trade in (GeckoTerminal): GoPlus's flags for one token (its free plan answers one token a call,
 * so each report is cached 6 hours), and the signs a pool's own market data shows (GeckoTerminal). Used by the meme
 * picks, Launches and the token page. Nothing here is a recommendation: the signals are patterns worth a look.
 */
const gt = require('../providers/geckoterminal');
const { cached } = require('../lib/cache');
const { tokenLink } = require('./tokenLink');

class TokenSignalsRefused extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}
const NAMES = { ethereum: 'Ethereum', base: 'Base', arbitrum: 'Arbitrum', optimism: 'Optimism', polygon: 'Polygon', bsc: 'BNB Chain', solana: 'Solana' };

const usd = v => {
  const a = Math.abs(v);
  const [d, s] = a >= 1e9 ? [1e9, 'B'] : a >= 1e6 ? [1e6, 'M'] : a >= 1e3 ? [1e3, 'K'] : [1, ''];
  return `$${(v / d).toLocaleString('en-US', { maximumFractionDigits: d === 1 ? 2 : 1 })}${s}`;
};

/** The warning signs a pool's own market data shows (GeckoTerminal's numbers). */
function poolSignals(p, now = Date.now()) {
  const out = [];
  const src = 'GeckoTerminal';
  if (p.created_at) {
    const h = (now - Date.parse(p.created_at)) / 3600000;
    if (h < 1) out.push({ level: 'warn', text: `Pool opened ${Math.max(1, Math.round(h * 60))} minutes ago`, source: src });
    else if (h < 24) out.push({ level: 'warn', text: `Pool opened ${Math.round(h)} hour${Math.round(h) === 1 ? '' : 's'} ago`, source: src });
    else if (h < 24 * 7) out.push({ level: 'warn', text: `Pool opened ${Math.round(h / 24)} days ago`, source: src });
  }
  if (p.liquidity_usd !== null && p.liquidity_usd < 50000) out.push({ level: 'warn', text: `Liquidity ${usd(p.liquidity_usd)}: a large sale moves the price a lot`, source: src });
  if (p.buys_24h >= 20 && p.sells_24h === 0) out.push({ level: 'bad', text: `${p.buys_24h} buys and no sells in 24 hours: a common sign of a token that can't be sold (a pattern, not proof)`, source: src });
  else if (p.buys_24h >= 50 && p.sells_24h !== null && p.sells_24h < p.buys_24h / 20) out.push({ level: 'warn', text: `${p.buys_24h} buys but only ${p.sells_24h} sells in 24 hours`, source: src });
  if (p.change_24h_pct !== null && p.change_24h_pct >= 300) out.push({ level: 'warn', text: `Up ${Math.round(p.change_24h_pct)}% in 24 hours`, source: src });
  if (p.change_24h_pct !== null && p.change_24h_pct <= -60) out.push({ level: 'bad', text: `Down ${Math.round(-p.change_24h_pct)}% in 24 hours`, source: src });
  return out;
}

/** The newest or trending pools on a chain (GeckoTerminal, refreshed every 5 minutes), each token once, with its signs. */
async function tokens({ list = 'trending', chain = 'base' } = {}) {
  let pools;
  try { pools = await gt.pools(list, chain); } catch (err) {
    throw new TokenSignalsRefused(`GeckoTerminal didn't answer (${err.response?.status === 429 ? 'its free plan is busy' : err.message}). Try again in a minute.`, 503);
  }
  const seen = new Set();
  const rows = [];
  for (const p of pools) {
    if (!p.token.address || seen.has(p.token.address)) continue;
    seen.add(p.token.address);
    rows.push({
      ...p, chain, chain_name: NAMES[chain] || chain,
      signals: poolSignals(p),
      check: tokenLink(chain, p.token.address),
      flags_available: true,
    });
  }
  return {
    list, chain, tokens: rows,
    source: `GeckoTerminal ${list === 'new' ? 'newest' : 'trending'} pools on ${NAMES[chain] || chain} (refreshed every 5 minutes)`,
    note: list === 'new'
      ? 'New pools are where most scams start. Nothing here is a recommendation: check a token before you buy it.'
      : 'Trending means trading activity, not quality. Nothing here is a recommendation: check a token before you buy it.',
  };
}

/** GoPlus's token security report, cached 6 hours (one call per token for the flags and the token page). Throws when it couldn't be read. */
function goplusReport(chain, token) {
  return cached(`token-flags:${chain}:${token}`, 6 * 3600, async () => {
    const r = await require('./tokenRisk').goplus(chain, token);
    if (r.not_checked) throw new Error(r.not_checked); // never cache a miss
    return r;
  });
}

async function flags({ chain, token }) {
  if (chain === 'solana') return { chain, token, not_checked: 'Free flags cover EVM tokens. On Solana, the Trade desk\'s token check runs before a buy.' };
  let g;
  try {
    g = await module.exports.goplusReport(chain, token);
  } catch (err) { return { chain, token, not_checked: err.message }; }
  const out = [];
  const add = (cond, level, text) => { if (cond) out.push({ level, text, source: 'GoPlus' }); };
  add(g.honeypot, 'bad', 'Flagged as a honeypot: buyers may not be able to sell');
  add(g.cannot_sell_all, 'bad', 'Holders can\'t sell all of it');
  add(g.sell_tax_pct > 10 || g.buy_tax_pct > 10, 'bad', `Tax: ${g.buy_tax_pct ?? '?'}% to buy, ${g.sell_tax_pct ?? '?'}% to sell`);
  add(g.owner_change_balance, 'bad', 'The owner can change balances');
  add(g.hidden_owner, 'bad', 'Has a hidden owner');
  add(g.take_back_ownership, 'warn', 'Ownership can be taken back');
  add(g.mintable, 'warn', 'More can be minted');
  add(g.pausable, 'warn', 'Transfers can be paused');
  add(g.blacklist, 'warn', 'Has a blacklist');
  add(g.proxy, 'warn', 'Upgradeable (a proxy): its code can change');
  add(g.top10_people_pct > 50, 'warn', `Top 10 holders (not pools or lockers) hold ${g.top10_people_pct}%`);
  if (!out.length) out.push({ level: 'ok', text: 'None of GoPlus\'s red flags', source: 'GoPlus' });
  return {
    chain, token, flags: out,
    facts: { buy_tax_pct: g.buy_tax_pct, sell_tax_pct: g.sell_tax_pct, holders: g.holder_count, top10_people_pct: g.top10_people_pct, lp_locked_pct: g.lp_locked_pct },
    source: 'GoPlus token security (cached for 6 hours)',
    note: 'GoPlus\'s flags only. The Trade desk\'s token check, before a buy, also tests a buy and a sell, reads the contract\'s owner powers and names each source.',
  };
}

module.exports = { tokens, flags, goplusReport, poolSignals, TokenSignalsRefused };
