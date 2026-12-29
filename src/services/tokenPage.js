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
const tokenSignals = require('./tokenSignals');
const launchpads = require('./launchpads');
const { DEAD } = require('./tokenRisk');
const rpc = require('../providers/rpc');
const env = require('../config/env');
const { isOffCurveAddress } = require('@solana/kit');

const { PAGE_CHAINS: CHAINS } = require('./tokenLink');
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

/*
 * Reads a minute, in this process, so token pages never take the capacity other desks need (docs/COST_LIMITS.md):
 * GeckoTerminal's trades and candles, whose free plan the Launches feed also falls back to
 * (TOKEN_GT_READS_PER_MINUTE), and the Solana RPC holder reads, on the endpoints the Trade desk's token check uses
 * (TOKEN_SOLANA_HOLDER_READS_PER_MINUTE; up to four calls each). Only reads past the cache count. Over a cap, the
 * last answer read is shown again, marked as such, or the part says why it's not checked.
 */
const reads = new Map(); // what -> [time]
function allow(what, cap, now = Date.now()) {
  const list = (reads.get(what) || []).filter(t => now - t < 60000);
  reads.set(what, list);
  if (list.length >= cap) return false;
  list.push(now);
  return true;
}
/** Whether a Solana address is off the ed25519 curve (a program address); null if it isn't a 32-byte address at all. */
const offCurve = a => { try { return isOffCurveAddress(a); } catch { return null; } };
const busy = what => Object.assign(new Error(`RektBull is reading as many ${what} a minute as it allows for token pages, to keep the rest for trading and the other desks; try again in a minute`), { overCap: true });
const last = new Map(); // key -> the last answer read
function remember(key, value) {
  last.delete(key);
  last.set(key, value);
  if (last.size > 1000) last.delete(last.keys().next().value);
}

/**
 * A Solana token's largest accounts (Solana RPC, cached 5 minutes for that mint and main pool), each by its owner:
 * the main pool's, a burn address, a program's (an address no key can sign for, or an account another program owns:
 * a pool, a curve or a locker), a wallet's (a key's), or unknown (a token account whose owner couldn't be read).
 * The wallets' share counts wallets only; what's unknown is given beside it, so it's never counted as either.
 */
function solanaHolders(mint, pool, now = Date.now()) {
  return cached(`token:holders:solana:${mint}:${pool || '-'}`, 300, async () => {
    if (!allow('holders', env.tokenSolanaHolderReadsPerMinute, now)) throw busy('holder lists');
    const [largest, supply] = await Promise.all([rpc.solanaRpc('getTokenLargestAccounts', [mint]), rpc.solanaRpc('getTokenSupply', [mint])]);
    const top = (largest?.value || []).slice(0, 10);
    const total = BigInt(supply?.value?.amount || '0');
    const accounts = top.length ? (await rpc.solanaRpc('getMultipleAccounts', [top.map(t => t.address), { encoding: 'jsonParsed' }]))?.value || [] : [];
    const owners = top.map((t, i) => {
      const o = accounts[i]?.data?.parsed?.info?.owner;
      return typeof o === 'string' && offCurve(o) !== null ? o : null;
    });
    // Keys only: an owner off the curve is a program address (no key can sign for it), whatever its account says.
    const keys = [...new Set(owners.filter(o => o && o !== INCINERATOR && o !== pool && !offCurve(o)))];
    const ownerInfo = keys.length ? (await rpc.solanaRpc('getMultipleAccounts', [keys, { encoding: 'base64', dataSlice: { offset: 0, length: 0 } }]))?.value || [] : [];
    // A key with no account yet (no SOL) is still a wallet; one whose account another program owns is that program's.
    const programOf = new Map(keys.map((o, i) => [o, ownerInfo[i]?.owner || null]));
    const pct = amount => (total > 0n ? Number(BigInt(amount || '0') * 1000000n / total) / 10000 : null);
    const rows = top.map((t, i) => {
      const owner = owners[i];
      const kind = !owner ? 'unknown' : owner === INCINERATOR ? 'burn' : owner === pool ? 'pool'
        : offCurve(owner) ? 'contract'
          : programOf.get(owner) && programOf.get(owner) !== SYSTEM_PROGRAM ? 'contract' : 'wallet';
      return { address: owner || t.address, kind, tag: kind === 'unknown' ? 'the token account\'s owner couldn\'t be read' : null, pct: pct(t.amount) };
    });
    const share = kind => Math.round(rows.filter(r => r.kind === kind).reduce((s, r) => s + (r.pct || 0), 0) * 100) / 100;
    const unknown = rows.some(r => r.kind === 'unknown');
    return { count: null, top10_people_pct: total > 0n ? share('wallet') : null,
      top10_unknown_pct: unknown && total > 0n ? share('unknown') : null, top: rows,
      source: 'Solana RPC: its 10 largest token accounts, by owner (cached 5 minutes)',
      note: `A program's account (a pool, a curve or a locker: an address no key can sign for, or one another program owns) is told apart from a wallet's; which program isn't named here.${unknown ? ' An account whose owner couldn\'t be read is marked unknown and counted as neither.' : ''} Solana has no holder count on RPC.` };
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
    const { multicall } = require('../providers/multicall');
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
      ...(m.price_note ? { price_note: m.price_note } : {}),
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
  const vc = require('../trade/virtualsControls');
  const [m, gp, found, flags, agent] = await Promise.all([
    market(chain, token).catch(err => ({ not_checked: `DexScreener: ${err.message}` })),
    tokenSignals.goplusReport(chain, token).catch(err => ({ not_checked: err.message })),
    launchpads.identify(chain, token).catch(err => ({ launchpad: null, not_checked: `the launchpads couldn't be read: ${err.message}` })),
    tokenSignals.flags({ chain, token }),
    // A Virtuals agent token at its own address (made at graduation) isn't in the curve's records: known by its code.
    chain === 'base' ? vc.isAgentToken(vc.readOnBase, token).then(yes => ({ yes }), err => ({ error: err.message })) : null,
  ]);
  // A launchpad's own record first; then the coin's own code, even when the launchpads couldn't be read (its controls
  // are what the notice is about); then whichever read failed.
  const pad = found.launchpad ? found
    : agent?.yes ? { launchpad: 'virtuals', name: 'Virtuals\' AgentToken code', state: null, source: `${vc.SOURCE}: it answers AgentToken's blacklist, "pool" and tax calls`, agent_token: null }
      : found.not_checked ? found
        : agent?.error ? { launchpad: null, not_checked: `couldn't read whether this coin's own code is Virtuals' AgentToken: ${agent.error}` } : found;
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
  const key = `holders:${token}:${pool || '-'}`;
  const holders = await solanaHolders(token, pool).then(h => { remember(key, h); return h; }, err => {
    const why = err.overCap ? err.message.replace(/; try again in a minute$/, '') : `Solana RPC couldn't be read: ${err.message}`;
    return last.has(key) ? { ...last.get(key), stale: true, stale_why: why } : { not_checked: `${why}; try again in a minute` };
  });
  const links = await checkedLinks(m.links || []);
  return {
    ...marketParts(chain, token, m, pool, links, null),
    holders,
    creator: { not_checked: 'not read for Solana tokens yet; the check before each trade reads who can still mint or freeze it' },
    launchpad: null,
    flags: await tokenSignals.flags({ chain, token }),
    note: NOTE,
  };
}

/** A GeckoTerminal read for a token page, within its per-minute cap; over it, or when GeckoTerminal fails, the last answer read again, marked as such. */
async function gtRead(key, read, now) {
  try {
    const out = await read(() => allow('gt', env.tokenGtReadsPerMinute, now));
    remember(key, out);
    return { value: out };
  } catch (err) {
    const why = err.overCap ? err.message.replace(/; try again in a minute$/, '')
      : `GeckoTerminal couldn't be read: ${err.response?.status === 429 ? 'it\'s busy (free plan limit)' : err.message}`;
    if (last.has(key)) return { value: last.get(key), stale: true, stale_why: why };
    return { not_checked: `${why}; try again in a minute` };
  }
}
const busyGt = allowed => { if (!allowed()) throw busy('pools\' trades and prices from GeckoTerminal'); };

/** The main pool's latest trades, as seen from this token. */
async function trades(input, now = Date.now()) {
  const { chain, token } = parse(input.chain, input.token);
  const m = await market(chain, token).catch(() => ({}));
  const pool = m.main_pair?.address;
  const source = 'GeckoTerminal (the latest trades in its most liquid pool, refreshed every 15 seconds)';
  if (!pool) return { chain, token, trades: [], not_checked: m.not_checked || 'DexScreener lists no pool for it yet', source: 'GeckoTerminal' };
  const r = await gtRead(`trades:${chain}:${pool}:${token}`, allowed => gt.trades(chain, pool, token, { before: () => busyGt(allowed) }), now);
  const base = { chain, token, pool: poolAddress(chain, pool), source };
  if (r.not_checked) return { ...base, trades: [], not_checked: r.not_checked, source: 'GeckoTerminal' };
  return { ...base, trades: r.value, ...(r.stale ? { stale: true, stale_why: r.stale_why } : {}) };
}

/** The main pool's price candles for this token, in dollars. */
async function candles(input, now = Date.now()) {
  const { chain, token } = parse(input.chain, input.token);
  const size = String(input.size || '1h');
  if (!gt.CANDLES[size]) throw new TokenPageRefused(`size must be one of: ${Object.keys(gt.CANDLES).join(', ')}.`);
  const m = await market(chain, token).catch(() => ({}));
  const pool = m.main_pair?.address;
  if (!pool) return { chain, token, size, candles: [], not_checked: m.not_checked || 'DexScreener lists no pool for it yet, so there\'s no price history', source: 'GeckoTerminal' };
  const r = await gtRead(`candles:${chain}:${pool}:${token}:${size}`, allowed => gt.candles(chain, pool, token, size, { before: () => busyGt(allowed) }), now);
  const base = { chain, token, size, pool: poolAddress(chain, pool), source: 'GeckoTerminal (its most liquid pool, in US dollars)' };
  if (r.not_checked) return { ...base, candles: [], not_checked: r.not_checked, source: 'GeckoTerminal' };
  return { ...base, candles: r.value, ...(r.stale ? { stale: true, stale_why: r.stale_why } : {}) };
}

module.exports = { page, trades, candles, parse, TokenPageRefused, CHAINS, _reset: () => { reads.clear(); last.clear(); } };
