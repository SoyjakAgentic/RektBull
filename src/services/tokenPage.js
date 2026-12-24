/**
 * One token's page (Trade desk, stage 1): what a trader looks at before a buy,
 * each part with its source, and a part that couldn't be read saying why.
 *
 * - page():    market (DexScreener), the project's links (each checked against
 *              GoPlus's phishing list; a listed one is shown but not linked),
 *              top holders (GoPlus, cached 6 hours, with pools, lockers, burn
 *              addresses and the creator marked), what the creator holds now
 *              (read from the chain), the launchpad and how close a curve is to
 *              graduating (the launchpad's own contract), and GoPlus's flags;
 * - trades():  the main pool's latest buys and sells (GeckoTerminal, 15 s);
 * - candles(): its price in dollars, in 5-minute, hourly or daily candles
 *              (GeckoTerminal), drawn by the page itself: no third-party
 *              script or frame is loaded in the visitor's browser.
 *
 * On Solana (its pools on GeckoTerminal): the market, links, trades and candles the same way; the top holders from
 * Solana RPC (a program's account, such as a pool or a curve, told apart from a wallet's); no creator, launchpad or
 * GoPlus flags yet, each saying so, and the full token check (its mint and freeze authority) a link away.
 *
 * Free data only, every call through providers/usage.track() and cached.
 */
const { ethers } = require('ethers');
const { cached } = require('../lib/cache');
const dexscreener = require('../providers/dexscreener');
const gt = require('../providers/geckoterminal');
const goplus = require('../providers/goplus');
const discover = require('./discover');
const launchpads = require('./launchpads');
const { DEAD } = require('./tokenRisk');
const rpc = require('../providers/rpc');

const CHAINS = { base: 'Base', ethereum: 'Ethereum', arbitrum: 'Arbitrum', bsc: 'BNB Chain', solana: 'Solana' };
const MINT = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SYSTEM_PROGRAM = '11111111111111111111111111111111';
const INCINERATOR = '1nc1nerator11111111111111111111111111111111';
const ERC20 = new ethers.Interface(['function balanceOf(address) view returns (uint256)', 'function totalSupply() view returns (uint256)']);

class TokenPageRefused extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

function parse(chain, token) {
  chain = String(chain || '').toLowerCase();
  if (!Object.hasOwn(CHAINS, chain)) throw new TokenPageRefused(`chain must be one of: ${Object.keys(CHAINS).join(', ')}.`);
  // A Solana mint is base58, which is case-sensitive: kept exactly as given.
  if (chain === 'solana') {
    if (!MINT.test(String(token || ''))) throw new TokenPageRefused('token must be a Solana mint address.');
    return { chain, token: String(token) };
  }
  if (!/^0x[0-9a-fA-F]{40}$/.test(String(token || ''))) throw new TokenPageRefused('token must be a contract address.');
  return { chain, token: token.toLowerCase() };
}

const poolAddress = (chain, a) => (a ? (chain === 'solana' ? String(a) : String(a).toLowerCase()) : null);

/**
 * A Solana token's largest accounts (Solana RPC, cached 5 minutes), each by its owner: the main pool's, a burn
 * address, another program's account (a pool, a curve or a locker: an owner that isn't a plain wallet), or a wallet's.
 */
function solanaHolders(mint, pool) {
  return cached(`token:holders:solana:${mint}`, 300, async () => {
    const [largest, supply] = await Promise.all([rpc.solanaRpc('getTokenLargestAccounts', [mint]), rpc.solanaRpc('getTokenSupply', [mint])]);
    const top = (largest?.value || []).slice(0, 10);
    const total = BigInt(supply?.value?.amount || '0');
    const accounts = top.length ? (await rpc.solanaRpc('getMultipleAccounts', [top.map(t => t.address), { encoding: 'jsonParsed' }]))?.value || [] : [];
    const owners = accounts.map(a => a?.data?.parsed?.info?.owner || null);
    const known = [...new Set(owners.filter(Boolean))];
    const ownerInfo = known.length ? (await rpc.solanaRpc('getMultipleAccounts', [known, { encoding: 'base64', dataSlice: { offset: 0, length: 0 } }]))?.value || [] : [];
    const programOf = new Map(known.map((o, i) => [o, ownerInfo[i]?.owner || null]));
    const pct = amount => (total > 0n ? Number(BigInt(amount || '0') * 1000000n / total) / 10000 : null);
    const rows = top.map((t, i) => {
      const owner = owners[i];
      const kind = !owner ? 'contract' : owner === INCINERATOR ? 'burn' : owner === pool ? 'pool'
        : programOf.get(owner) && programOf.get(owner) !== SYSTEM_PROGRAM ? 'contract' : 'wallet';
      return { address: owner || t.address, kind, tag: null, pct: pct(t.amount) };
    });
    const people = rows.filter(r => r.kind === 'wallet').reduce((s, r) => s + (r.pct || 0), 0);
    return { count: null, top10_people_pct: total > 0n ? Math.round(people * 100) / 100 : null, top: rows,
      source: 'Solana RPC: its 10 largest token accounts, by owner (cached 5 minutes)',
      note: 'A program\'s account (a pool, a curve or a locker) is told apart from a wallet\'s; which program isn\'t named here. Solana has no holder count on RPC.' };
  });
}

const market = (chain, token) => cached(`launches:market:${chain}:${token}`, 120, () => dexscreener.market(chain, token));

/** The project's links, each checked against GoPlus's phishing list: ok, listed (not linked), or unchecked with why. */
async function checkedLinks(list) {
  return Promise.all((list || []).map(async l => {
    const origin = new URL(l.url).origin;
    try {
      const r = await goplus.phishingSite(origin);
      return { ...l, host: new URL(l.url).hostname, phishing: r.phishing === true, checked: true };
    } catch (err) {
      return { ...l, host: new URL(l.url).hostname, phishing: null, checked: false, not_checked: `GoPlus's phishing list couldn't be read: ${err.message}` };
    }
  }));
}

/** What an address holds of the token now, as a share of the supply, read from the chain (30 s). */
function holdsNow(chain, token, who) {
  return cached(`token:holds:${chain}:${token}:${who}`, 30, async () => {
    const { multicall } = require('./approvals');
    const [bal, supply] = await multicall(chain, [
      { target: token, iface: ERC20, fn: 'balanceOf', args: [who] },
      { target: token, iface: ERC20, fn: 'totalSupply', args: [] },
    ]);
    if (!bal.ok || !supply.ok) throw new Error('the token didn\'t answer balanceOf or totalSupply');
    const b = BigInt(bal.value[0]); const s = BigInt(supply.value[0]);
    return { pct: s > 0n ? Math.round(Number(b * 1000000n / s)) / 10000 : null };
  });
}

const NOTE = 'Information with its sources, not financial advice. Most new tokens go to zero. A buy runs RektBull\'s full token check (and, for a token under a week old, the bundle check) before your wallet is asked to sign.';

/** The parts every chain's page shares: its name, market, main pool and links (DexScreener; links checked by GoPlus). */
function marketParts(chain, token, m, pool, links, pad) {
  const ageHours = m.first_pair_created_at ? Math.round((Date.now() - Date.parse(m.first_pair_created_at)) / 360000) / 10 : null;
  return {
    chain, chain_name: CHAINS[chain], token,
    name: m.token_name || null, symbol: m.token_symbol || pad?.ticker || null,
    market: m.not_checked ? { not_checked: m.not_checked } : {
      price_usd: m.price_usd ?? null, change_24h_pct: m.change_24h_pct ?? null, liquidity_usd: m.liquidity_usd_total ?? null,
      volume_24h_usd: m.volume_24h_usd ?? null, market_cap_usd: m.market_cap_usd ?? m.fdv_usd ?? null, pairs: m.pairs ?? 0,
      first_pair_created_at: m.first_pair_created_at || null, age_hours: ageHours, source: 'DexScreener (cached 2 minutes)',
    },
    pool: pool ? { address: pool, dex: m.main_pair.dex, quote: m.main_pair.quote, source: 'DexScreener: its most liquid pair' } : null,
    links: { list: links, source: m.links?.length ? 'the project\'s links on DexScreener' : pad?.links?.length ? `the creator's links on ${pad.name}` : null,
      note: 'Links the project gave, each checked against GoPlus\'s phishing list. A listed site is shown but not linked.' },
  };
}

/** The token's page: everything but its trades and candles, which the page asks for itself. */
async function page(input) {
  const { chain, token } = parse(input.chain, input.token);
  if (chain === 'solana') return solanaPage(token);
  const [m, gp, pad, flags] = await Promise.all([
    market(chain, token).catch(err => ({ not_checked: `DexScreener: ${err.message}` })),
    discover.goplusReport(chain, token).catch(err => ({ not_checked: err.message })),
    launchpads.identify(chain, token).catch(err => ({ launchpad: null, not_checked: `the launchpads couldn't be read: ${err.message}` })),
    discover.flags({ chain, token }),
  ]);
  const pool = poolAddress(chain, m.main_pair?.address);

  // The creator: as GoPlus reports it, or the launchpad's own record; what they hold now, from the chain.
  const creatorAddress = (pad.launchpad === 'virtuals' && pad.creator) || gp.creator_address || null;
  const creatorSource = pad.launchpad === 'virtuals' && pad.creator ? 'Virtuals\' contract' : 'GoPlus';
  let creator;
  if (!creatorAddress) creator = { not_checked: gp.not_checked ? `GoPlus couldn't be read: ${gp.not_checked}` : 'GoPlus doesn\'t name a creator for this token' };
  else {
    try {
      const h = await holdsNow(chain, token, creatorAddress);
      creator = { address: creatorAddress, holds_pct: h.pct, source: `the creator from ${creatorSource}; what it holds, read now from ${CHAINS[chain]}` };
    } catch (err) {
      creator = { address: creatorAddress, holds_pct: null, not_checked: `what it holds couldn't be read from ${CHAINS[chain]}: ${err.message}`, source: `the creator from ${creatorSource}` };
    }
  }

  // Top holders, each marked: the main pool, a locker, a burn address, another contract, the creator.
  const holders = gp.not_checked ? { not_checked: `GoPlus couldn't be read: ${gp.not_checked}` } : {
    count: gp.holder_count ?? null,
    top10_people_pct: gp.top10_people_pct ?? null,
    top: (gp.top_holders || []).map(h => {
      const a = String(h.address || '').toLowerCase();
      const kind = DEAD.has(a) ? 'burn' : a === pool ? 'pool' : h.is_locked ? 'locked' : a === creatorAddress ? 'creator' : h.is_contract ? 'contract' : 'wallet';
      return { address: a, kind, tag: h.tag || null, pct: h.share === null || h.share === undefined ? null : Math.round(h.share * 1000000) / 10000 };
    }),
    source: 'GoPlus token security (cached for 6 hours)',
  };

  const links = await checkedLinks(m.links?.length ? m.links : pad.links || []);
  return {
    ...marketParts(chain, token, m, pool, links, pad),
    holders, creator,
    launchpad: pad.launchpad ? {
      id: pad.launchpad, name: pad.name, state: pad.state, link: pad.link, source: pad.source,
      curve: pad.curve ? { progress_pct: pad.curve.progress_pct, in_curve: pad.curve.in_curve, graduates_at: pad.curve.graduates_at ?? null, symbol: pad.curve.in_curve_symbol, buy_tax_pct: pad.curve.buy_tax_pct, sell_tax_pct: pad.curve.sell_tax_pct, anti_sniper: pad.curve.anti_sniper || null } : null,
      agent_token: pad.agent_token || null, facts: pad.facts || [],
      // Virtuals: an operator-drainable curve, and the old curve RektBull only sells on.
      ...(pad.project_60_days ? { project_60_days: true } : {}), ...(pad.legacy ? { legacy: true } : {}),
    } : pad.not_checked ? { not_checked: pad.not_checked } : null,
    flags,
    note: NOTE,
  };
}

/** A Solana token's page: the same parts, each one this build doesn't read on Solana saying so. */
async function solanaPage(token) {
  const chain = 'solana';
  const m = await market(chain, token).catch(err => ({ not_checked: `DexScreener: ${err.message}` }));
  const pool = poolAddress(chain, m.main_pair?.address);
  const holders = await solanaHolders(token, pool).catch(err => ({ not_checked: `Solana RPC couldn't be read: ${err.message}` }));
  const links = await checkedLinks(m.links || []);
  return {
    ...marketParts(chain, token, m, pool, links, null),
    holders,
    creator: { not_checked: 'not read for Solana tokens yet; the full token check shows who can still mint or freeze it' },
    launchpad: null,
    flags: await discover.flags({ chain, token }),
    note: NOTE,
  };
}

/** The main pool's latest trades, as seen from this token. */
async function trades(input) {
  const { chain, token } = parse(input.chain, input.token);
  const m = await market(chain, token).catch(() => ({}));
  const pool = m.main_pair?.address;
  if (!pool) return { chain, token, trades: [], not_checked: m.not_checked || 'DexScreener lists no pool for it yet', source: 'GeckoTerminal' };
  try {
    return { chain, token, pool: poolAddress(chain, pool), trades: await gt.trades(chain, pool, token), source: 'GeckoTerminal (the latest trades in its most liquid pool, refreshed every 15 seconds)' };
  } catch (err) {
    return { chain, token, pool: poolAddress(chain, pool), trades: [], not_checked: `GeckoTerminal couldn't be read: ${err.response?.status === 429 ? 'it\'s busy (free plan limit); try again in a minute' : err.message}`, source: 'GeckoTerminal' };
  }
}

/** The main pool's price candles for this token, in dollars. */
async function candles(input) {
  const { chain, token } = parse(input.chain, input.token);
  const size = String(input.size || '1h');
  if (!gt.CANDLES[size]) throw new TokenPageRefused(`size must be one of: ${Object.keys(gt.CANDLES).join(', ')}.`);
  const m = await market(chain, token).catch(() => ({}));
  const pool = m.main_pair?.address;
  if (!pool) return { chain, token, size, candles: [], not_checked: m.not_checked || 'DexScreener lists no pool for it yet, so there\'s no price history', source: 'GeckoTerminal' };
  try {
    return { chain, token, size, pool: poolAddress(chain, pool), candles: await gt.candles(chain, pool, token, size), source: 'GeckoTerminal (its most liquid pool, in US dollars)' };
  } catch (err) {
    return { chain, token, size, pool: poolAddress(chain, pool), candles: [], not_checked: `GeckoTerminal couldn't be read: ${err.response?.status === 429 ? 'it\'s busy (free plan limit); try again in a minute' : err.message}`, source: 'GeckoTerminal' };
  }
}

module.exports = { page, trades, candles, parse, TokenPageRefused, CHAINS };
