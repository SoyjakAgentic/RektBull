/**
 * The checks service (SERVICE_ROLE=checks): the second key on every DEX budget trade (docs/BUDGET_ORDERS.md, "Solana DEX
 * pools and launchpads" and "DEX pools"). The trade service proposes a trade; this service checks it on its own, from
 * the chain and its own sources, and signs only what passes. A stolen executor key alone can't buy a coin that didn't
 * pass, or trade in a pool someone set up at more than 3% off the market's price: the program and the contract refuse
 * a trade without this signature.
 *
 * What it checks before signing, each naming its source (a check that can't run refuses):
 *   - the budget (a buy) or the position (a sale) names this service's key as its checker (the chain);
 *   - a buy: the coin passes RektBull's checks (the token check, the bundle and insider check, its mint), run here;
 *   - the pool is the venue's, between the coin and wrapped SOL (a launchpad's: the coin's own curve), its wrapped-SOL
 *     vault is in the swap, and a DEX pool holds at least the budget's depth (the chain, as the program reads it);
 *   - Solana: the least out is no more than CHECKS_POOL_PRICE_GAP_BPS (3%) under its own quote, Jupiter's best price
 *     for the same trade (the program can't measure price impact on these venues, so this signature vouches for it);
 *   - EVM: the pool is the one the contract finds for the coin on that venue (the contract checks a buy's depth and
 *     impact; a sale's price only against its floor and this signature's least out),
 *     and the least out is no more than CHECKS_POOL_PRICE_GAP_BPS (3%) under its own 0x price for the same trade, the
 *     best across the chain's pools (the checks audit, CK2-1), and no more than CHECKS_MAX_PRICE_GAP_BPS under
 *     DexScreener's price of the coin against the quote asset's (OP-1 and OP-2). A simulation's signature (the least
 *     out at the most there is, which can never fill) needs neither the coin's checks nor the price;
 *   - EVM through 0x: the calldata is this service's own, from its own 0x quote (the trade service sends none, and gets
 *     back what was signed), the least out within CHECKS_ZEROEX_PRICE_GAP_BPS of that quote; a buy only while no pool on
 *     the contract's venues holds the budget's depth (src/trade/dexBudgetPools.js), a sale only of a position this
 *     service signed a 0x buy for (the 0x audit, ZX-1 to ZX-3);
 *   - what it signs is one exact trade (its amount and least out), good for CHECKS_TTL_SECONDS and only once (the
 *     budget's spend so far, or the position's coins, read here from the chain, are signed; the program and the
 *     contract also record each signature used).
 * Every decision, signed or refused, is recorded (check_decisions), and every signature in key_signatures.
 */
const { ethers } = require('ethers');
const env = require('../config/env');
const db = require('../config/db');
const logger = require('../config/logger');
const keys = require('./keys');
const op = require('../trade/solanaOrderProgram');
const dex = require('../trade/solanaDex');
const { scrubUrls, safeMessage } = require('../lib/scrubUrls');

class CheckRefused extends Error {
  constructor(message, checks = []) { super(message); this.checks = checks; this.status = 422; }
}

const big = (x, what) => {
  // Up to uint256's 78 digits: an EVM coin's raw amounts can pass 10^30.
  if (!/^\d{1,78}$/.test(String(x ?? ''))) throw new CheckRefused(`${what} isn't a whole number`);
  return BigInt(x);
};

async function record(d) {
  if (!env.databaseUrl) return;
  await recordOrRefuse(d).catch(err => logger.warn('checks: a decision wasn\'t recorded', { error: err.message }));
}
async function recordOrRefuse(d) {
  if (!env.databaseUrl) throw new Error('this service keeps no record of what it signed here (DATABASE_URL)');
  await db.query(
    `INSERT INTO check_decisions (chain, side, target, coin, venue, pool, amount, min_out, verdict, reason, checks, deadline) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [d.chain, d.side, d.target, d.coin, d.venue, d.pool, d.amount ?? null, d.minOut ?? null, d.verdict, d.reason || null, JSON.stringify(d.checks || []), d.deadline ?? null],
  );
}

// The parts of the token scan the checks service signs only once they've run: a coin GoPlus, the explorer, the RPC's
// ownership read or 0x's sell-back probe couldn't check is refused, not passed on what's left (the checks audit, CK2-2).
const MUST_RUN = { goplus: 'GoPlus', source: 'the explorer (its source)', ownership: 'the RPC (its owner and whether it can be replaced)', trading: '0x (buying it and selling it back)' };

/** The coin's checks (the sniper's, each naming its source), run here: { passed, checks, reason }. */
async function coinChecks(chain, coin) {
  // A Solana buy too is signed only on a scan at most CHECKS_COIN_SCAN_TTL_SECONDS old (CK2-4, #238 review).
  if (chain === 'solana') return require('../trade/sniper').checkCoin(coin, { ttl: env.checksCoinScanTtlSeconds });
  const checks = [];
  // Both reads start at once; they're judged in order, and the first that fails is the reason. The scan is at most
  // CHECKS_COIN_SCAN_TTL_SECONDS old (CK2-4).
  const riskP = require('../services/dueDiligence').quickCheck({ chain, token: coin, ttl: env.checksCoinScanTtlSeconds }).catch(err => ({ incomplete: err.message }));
  const launchP = require('../services/launches').forTrade({ chain, token: coin }).catch(err => ({ risk: 'unknown', detail: err.message }));
  const risk = await riskP;
  if (risk.incomplete) {
    checks.push({ check: 'token_risk', ok: false, detail: `couldn't run: ${risk.incomplete}`, source: 'RektBull\'s token check' });
    return { passed: false, checks, reason: `The token check couldn't run (${risk.incomplete}).` };
  }
  const gaps = (risk.not_checked || []).filter(n => MUST_RUN[String(n.check).split('.')[0]]);
  if (gaps.length) {
    const named = gaps.map(n => `${MUST_RUN[String(n.check).split('.')[0]]}: ${n.reason}`);
    checks.push({ check: 'token_risk', ok: false, detail: `couldn't run in full: ${named.join('; ')}`, source: 'RektBull\'s token check' });
    return { passed: false, checks, reason: `The token check couldn't run in full (${named[0]}).` };
  }
  const bad = (risk.flags || []).filter(f => f.severity === 'critical' || f.severity === 'high');
  checks.push({ check: 'token_risk', ok: !bad.length, detail: bad.length ? bad.map(f => f.title).join('; ') : `verdict ${risk.verdict}, no critical or high risk (GoPlus, the explorer, the RPC and 0x each answered)`, source: 'RektBull\'s token check' });
  if (bad.length) return { passed: false, checks, reason: `The token check found ${bad[0].severity === 'critical' ? 'a critical' : 'a high'} risk: ${bad[0].title}.` };
  const launch = await launchP;
  checks.push({ check: 'bundle', ok: launch.risk === 'ok', detail: launch.detail, source: 'Launch Safety (bundles and insiders)' });
  if (launch.risk !== 'ok') return { passed: false, checks, reason: launch.risk === 'unknown' ? `The bundle check couldn't run (${launch.detail}).` : `The bundle check found a risk: ${(launch.flags || [])[0]?.title || launch.detail}.` };
  return { passed: true, checks, reason: null };
}

/* ── Solana ── */

/**
 * One Solana trade proposed by the trade service: { side: 'buy'|'sell', target (the budget for a buy, the position for
 * a sale), coin, pool, amount, minOut, swap: { programId, accounts: [{ pubkey }], data (base64) } }. Signs the
 * program's check message, or throws CheckRefused. → { checker, signature (base64), message (base64), deadline, seq }.
 */
async function checkSolana(req, { now = () => Math.floor(Date.now() / 1000), orders = require('../trade/solanaOrders'), jupiter = require('../providers/jupiter'), coinCheck = coinChecks } = {}) {
  const checks = [];
  const side = req.side === 'sell' ? 'sell' : req.side === 'buy' ? 'buy' : null;
  const d = { chain: 'solana', side: req.side, target: String(req.target || ''), coin: String(req.coin || ''), venue: String(req.swap?.programId || ''), pool: String(req.pool || '') };
  try {
    if (!side) throw new CheckRefused('side must be buy or sell');
    const program = env.solanaOrdersProgramId;
    if (!program) throw new CheckRefused('the order program isn\'t set up here (SOLANA_ORDERS_PROGRAM_ID)');
    const amount = big(req.amount, 'amount'); const minOut = big(req.minOut, 'minOut');
    d.amount = amount.toString(); d.minOut = minOut.toString();
    if (amount <= 0n || minOut <= 0n) throw new CheckRefused('the amount and the least out must be above zero');
    if (amount >= 2n ** 64n || minOut >= 2n ** 64n) throw new CheckRefused('the amount and the least out are 64-bit on Solana');
    const data = Buffer.from(String(req.swap?.data || ''), 'base64');
    const s = dex.swapOf(d.venue, data);
    if (!s) throw new CheckRefused('it isn\'t one of the single-pool swaps of a venue budgets trade on');
    const swapAccounts = (req.swap.accounts || []).map(a => String(a.pubkey || a.address || ''));
    if (swapAccounts[s.poolIndex] !== d.pool) throw new CheckRefused('the swap isn\'t in the pool it names');
    const me = await keys.solanaChecker();

    const [targetAcct, poolAcct] = await orders.chain.accounts([d.target, d.pool]);
    let seq; let minLiquidity = 0n;
    if (side === 'buy') {
      const b = targetAcct && targetAcct.owner === program ? op.decodeBudget(orders.chain.dataOf(targetAcct)) : null;
      if (!b) throw new CheckRefused('the budget couldn\'t be read from the chain');
      if (b.checker !== me.address) throw new CheckRefused('the budget doesn\'t name this service as its checker');
      seq = b.totalUsed; minLiquidity = b.minLiquidity;
      checks.push({ check: 'budget', ok: true, detail: 'names this service as its checker', source: 'Solana RPC (the budget)' });
    } else {
      const p = targetAcct && targetAcct.owner === program ? op.decodePosition(orders.chain.dataOf(targetAcct)) : null;
      if (!p) throw new CheckRefused('the position couldn\'t be read from the chain');
      if (p.checker !== me.address) throw new CheckRefused('the position doesn\'t name this service as its checker');
      if (p.mint !== d.coin) throw new CheckRefused('the position holds another coin');
      if (amount > p.amount) throw new CheckRefused('it sells more than the position holds');
      seq = p.amount;
      checks.push({ check: 'position', ok: true, detail: 'names this service as its checker', source: 'Solana RPC (the position)' });
    }

    // The pool, as the program reads it, and its wrapped-SOL vault among the swap's accounts.
    const pool = poolAcct ? { owner: poolAcct.owner, data: orders.chain.dataOf(poolAcct) } : null;
    const sides = dex.poolSides(s.venue, pool, d.coin);
    if (sides.refused) throw new CheckRefused(`The pool: ${sides.refused}.`, checks);
    if (!swapAccounts.includes(sides.wsolVault)) throw new CheckRefused('The pool\'s wrapped-SOL vault isn\'t in the swap.', checks);
    const [vaultAcct] = await orders.chain.accounts([sides.wsolVault]);
    const vault = vaultAcct && op.TOKEN_PROGRAMS.has(vaultAcct.owner) ? orders.tokenAccount(vaultAcct) : null;
    if (!vault || vault.mint !== op.WSOL) throw new CheckRefused('The pool\'s quote vault isn\'t wrapped SOL.', checks);
    if (!s.venue.curve && side === 'buy' && vault.amount < minLiquidity) {
      throw new CheckRefused(`The pool holds ${Number(vault.amount) / 1e9} SOL, under the budget's depth of ${Number(minLiquidity) / 1e9} SOL.`, checks);
    }
    checks.push({ check: 'pool', ok: true, detail: `${s.venue.label}, ${Number(vault.amount) / 1e9} SOL deep`, source: 'Solana RPC (the pool and its vault)' });

    if (side === 'buy') {
      const r = await coinCheck('solana', d.coin);
      checks.push(...r.checks);
      if (!r.passed) throw new CheckRefused(r.reason, checks);
    }

    // The price: the least out against Jupiter's best price for the same trade, moments ago.
    const swapIn = side === 'buy' ? require('../trade/solanaBudgetTx').buySwapAmount(amount) : amount;
    const best = await jupiter.quote({ inputMint: side === 'buy' ? op.WSOL : d.coin, outputMint: side === 'buy' ? d.coin : op.WSOL, amount: swapIn }).catch(err => { throw new CheckRefused(`The price couldn't be checked: ${err.message}.`, checks); });
    if (!best) throw new CheckRefused('Jupiter has no price for this trade, so it can\'t be checked.', checks);
    // A sale's least out is what reaches the user, after RektBull's 1%.
    const fair = side === 'buy' ? best : best - op.feeOf(best);
    // Within CHECKS_POOL_PRICE_GAP_BPS (3%): Jupiter's is an executable price across the chain's pools, so a pool the
    // trade service chose, priced its own way, is held to the market (CK2-1).
    const floor = fair * BigInt(10_000 - env.checksPoolGapBps) / 10_000n;
    if (minOut < floor) throw new CheckRefused(`Its least out is more than ${env.checksPoolGapBps / 100}% under Jupiter's price for the same trade (${minOut} against ${fair}).`, checks);
    checks.push({ check: 'price', ok: true, detail: `least out ${minOut}, Jupiter's price ${fair}`, source: 'Jupiter (quote)' });

    const deadline = now() + env.checksTtlSeconds;
    const message = op.checkMessage({ program, target: d.target, coin: d.coin, venue: d.venue, pool: d.pool, sell: side === 'sell', amount, minOut, seq, deadline });
    const signature = await me.sign(message, `solana_check:${side}:${d.target}`);
    await record({ ...d, verdict: 'signed', checks, deadline });
    return { checker: me.address, signature: Buffer.from(signature).toString('base64'), message: message.toString('base64'), deadline, seq: seq.toString(), checks };
  } catch (err) {
    // Never a URL (an RPC provider's has its key in it) in what's returned or recorded (CK2-8).
    const why = err instanceof CheckRefused ? scrubUrls(err.message) : `The checks couldn't run: ${safeMessage(err)}`;
    await record({ ...d, verdict: 'refused', reason: why, checks: err.checks || checks });
    if (err instanceof CheckRefused) { err.message = why; throw err; }
    throw Object.assign(new CheckRefused(why, checks), { status: 503 });
  }
}

/* ── EVM (RektBullDexBudgets) ── */

const DEX_BUDGETS_ABI = [
  'function budgets(uint256) view returns (address owner, uint64 validUntil, uint16 maxLossBps, uint16 maxImpactBps, uint8 maxBuys, address executor, uint32 periodSecs, address checker, address quote, uint128 perTradeMax, uint128 periodMax, uint128 totalMax, uint128 totalUsed, uint128 minLiquidity, uint256 maxMcap)',
  'function positions(address, address) view returns (uint256 budgetId, address executor, address checker, uint64 openedAt, uint16 maxLossBps, address quote, uint64 sellUntil, uint32 trades, uint128 cost, uint128 amount)',
  'function poolOf(address token, address quote, (uint8 venue, uint24 fee, int24 tickSpacing, bool native) r) view returns (address)',
  'function holdOf(address owner) view returns (address)',
];
const ERC20_DECIMALS = ['function decimals() view returns (uint8)'];
const MAX_UINT = ethers.MaxUint256;

/**
 * Was this position opened by a buy through 0x this service signed? Its own record of what it signed (check_decisions):
 * a signed 0x buy, for this budget and coin, that could have opened it: signed no later than shortly after the position
 * opened (`openedAt`, the chain's; clocks differ), with a deadline, the one it was signed with, no earlier than shortly
 * before (so a change to the signatures' lifetime since doesn't move the window). Throws when the record can't be read.
 */
async function boughtThroughZeroEx({ chain, budgetId, coin, openedAt }) {
  if (!env.databaseUrl) throw new Error('this service keeps no record of what it signed here (DATABASE_URL)');
  const { rows } = await db.query(
    `SELECT 1 FROM check_decisions WHERE chain = $1 AND side = 'buy' AND target = $2 AND coin = $3 AND venue = '0x' AND verdict = 'signed' AND min_out IS NOT NULL
        AND created_at <= to_timestamp($4) + interval '5 minutes' AND deadline >= $4 - 300 LIMIT 1`,
    [chain, String(budgetId), coin, Number(openedAt)]);
  return rows.length > 0;
}

/**
 * What a trade should bring at the market's price, from the checks service's own sources: DexScreener's price of the
 * coin (its deepest pair) and the quote asset's (a stablecoin at $1, the wrapped native coin from RektBull's prices).
 * A buy: the coins `amount` of the quote buys after the 1% fee. A sale: the quote `amount` coins bring, less the 1%.
 */
async function evmFairOut({ chain, params, provider, side, coin, quote, amount }) {
  const q = String(quote).toLowerCase();
  const stable = params.stableQuotes.map(a => a.toLowerCase()).includes(q);
  const [coinDec, quoteDec, got, quoteUsd] = await Promise.all([
    new ethers.Contract(coin, ERC20_DECIMALS, provider).decimals().then(Number),
    new ethers.Contract(q, ERC20_DECIMALS, provider).decimals().then(Number),
    require('../lib/cache').cached(`checks:evm:price:${chain}:${coin}`, 30, () => require('../providers/dexscreener').pairs(chain, [coin])),
    stable ? 1 : require('../providers/prices').usdPrice(chain === 'bsc' ? 'coingecko:binancecoin' : 'coingecko:ethereum'),
  ]);
  const coinUsd = Number(got?.[coin]?.price_usd);
  if (!(coinUsd > 0)) throw new Error('DexScreener has no price for the coin');
  if (!(Number(quoteUsd) > 0)) throw new Error('the quote asset\'s price couldn\'t be read');
  // In whole numbers: each price to 15 significant digits, scaled by 10^18 (a coin's price can be far below a cent).
  const cu = scaled(coinUsd); const qu = scaled(Number(quoteUsd));
  if (cu === 0n || qu === 0n) throw new Error('a price is too small to price the trade');
  const [cd, qd] = [10n ** BigInt(coinDec), 10n ** BigInt(quoteDec)];
  if (side === 'buy') return BigInt(amount) * 9900n / 10_000n * qu * cd / (cu * qd);
  const out = BigInt(amount) * cu * qd / (qu * cd);
  return out - out / 100n;
}

/** A positive number as a whole number of 10^-18 units, from its 15 significant digits (exact for what's written). */
function scaled(x) {
  const [m, e] = Number(x).toExponential(14).split('e');
  const [i, f = ''] = m.split('.');
  const exp = Number(e) - f.length + 18;
  const digits = BigInt(i + f);
  return exp >= 0 ? digits * 10n ** BigInt(exp) : digits / 10n ** BigInt(-exp);
}
const { evmCheckDigest } = require('./evmCheck');

/**
 * A buy through 0x: is the coin's market deep enough for the budget? DexScreener's liquidity across its pairs on this
 * chain (both sides, in dollars; the quote side is half) against the budget's minLiquidity, in the quote asset's units,
 * at its price. -> { ok, haveUsd, wantUsd }.
 */
async function zeroExDepth({ chain, params, provider, coin, quote, minLiquidity }) {
  const q = String(quote).toLowerCase();
  const stable = params.stableQuotes.map(a => a.toLowerCase()).includes(q);
  const [quoteDec, got, quoteUsd] = await Promise.all([
    new ethers.Contract(q, ERC20_DECIMALS, provider).decimals().then(Number),
    require('../lib/cache').cached(`checks:evm:price:${chain}:${coin}`, 30, () => require('../providers/dexscreener').pairs(chain, [coin])),
    stable ? 1 : require('../providers/prices').usdPrice(chain === 'bsc' ? 'coingecko:binancecoin' : 'coingecko:ethereum'),
  ]);
  const liq = Number(got?.[coin]?.liquidity_usd);
  if (!Number.isFinite(liq) || liq < 0) throw new Error('DexScreener has no liquidity for the coin');
  if (!(Number(quoteUsd) > 0)) throw new Error('the quote asset\'s price couldn\'t be read');
  const wantUsd = Number(minLiquidity) / 10 ** quoteDec * Number(quoteUsd);
  const haveUsd = liq / 2;
  return { ok: haveUsd >= wantUsd, haveUsd, wantUsd };
}

/**
 * A pool trade's reference (CK2-1): what 0x's price, moments ago, gives for exactly this trade, across every pool it
 * routes through, less RektBull's 1% on a sale (a buy's fee is taken first) and any transfer tax 0x reports on the
 * coin. 0x is asked for a price only, no transaction (its /price, AllowanceHolder). Throws when 0x can't price it.
 */
const ZEROEX_REFERENCE_TIMEOUT_MS = 5000;
async function zeroExPrice({ params, side, coin, quote, amount, zeroex = require('../trade/zeroex') }) {
  const zx = require('../trade/dexBudgetZeroEx');
  const { FEE_BPS } = require('../trade/dexBudgetParams');
  const buy = side === 'buy';
  // At most ZEROEX_REFERENCE_TIMEOUT_MS an ask: 0x hanging leaves a sale's fallback (every pool simulated) the rest of
  // the trade service's 30 seconds, rather than a late answer each attempt (#238 review).
  const q = await zeroex.quote({ chainId: params.chainId, sellToken: buy ? quote : coin, buyToken: buy ? coin : quote, sellAmount: buy ? zx.buyToTrade(amount) : BigInt(amount), slippageBps: env.checksPoolGapBps, indicative: true, timeoutMs: ZEROEX_REFERENCE_TIMEOUT_MS });
  let out = BigInt(q.buyAmount);
  if (q.taxBps > 0) out -= out * BigInt(Math.min(10_000, q.taxBps)) / 10_000n;
  if (!buy) out -= out * BigInt(FEE_BPS) / 10_000n;
  if (out <= 0n) throw new Error('0x priced it at nothing');
  return out;
}

/**
 * A pool sale's reference when 0x can't price it (#238): the most the same sale would bring in any of the coin's pools
 * on the contract's venues, each pool's sale simulated by the contract itself, on this service's own connection, from
 * the position's executor, with this service's signature for a least out no trade can meet (it can never fill, as a
 * simulation's). The same rule as 0x's price then holds: the least out within CHECKS_POOL_PRICE_GAP_BPS of the best.
 * It sees only those venues' single pools (no split routes, no other DEX), so it can sit a little under 0x's price,
 * never above what the market pays there. Every pool found is simulated, the sale's own route among them, so a pool
 * someone adds can only raise the reference, never push a better one out (#238 review); and a pool that couldn't be
 * read, or a simulation the node didn't answer, refuses it, since the one left out could be the best. A pool whose
 * sale the contract or the pool refuses can't take the sale, so it isn't a reference. Only exits use it: a buy waits
 * for 0x. → { out, name, tried }
 */
const SIMULATE_AT_ONCE = 8; // simulations in flight at a time, so every pool fits in the trade service's 30 seconds
// A call the node answered with a revert (the contract's error, or the pool's), as against no answer at all.
const reverted = err => err?.code === 'CALL_EXCEPTION' || /^0x[0-9a-fA-F]*$/.test(String(err?.data ?? err?.info?.error?.data ?? err?.error?.data ?? ''));
async function onchainSaleBest({ chain, params, provider, contract, me, budgetId, coin, quote, owner, amount, seq, executor, deadline, route, poolsOf }) {
  const tx = require('../trade/dexBudgetTx');
  const listed = await poolsOf({ chain, provider, contract, token: coin, quote: String(quote).toLowerCase(), known: route ? [route] : [] });
  if (listed.unread.length) throw new Error(`not every pool of it could be read, and the one left out could be the best: ${listed.unread[0]}`);
  const pools = listed.pools.filter(x => BigInt(x.depth) > 0n);
  if (!pools.length) throw new Error('it has no pool on the contract\'s venues');
  const one = async x => {
    const r = { venue: Number(x.venue), fee: Number(x.fee || 0), tickSpacing: Number(x.tickSpacing || 0), native: !!x.native };
    const digest = evmCheckDigest({ chainId: params.chainId, contract, budgetId, token: coin, route: r, sell: true, amount, minOut: MAX_UINT, seq, deadline, swapData: '0x' });
    const sig = await me.signDigest(digest, `dex_check:${chain}:sell:${budgetId}:reference`);
    try {
      await provider.call({ from: executor, to: contract, data: tx.sellData(owner, coin, r, amount, MAX_UINT, deadline, sig, '0x') });
      return { why: `${x.name}'s simulation didn't stop at its impossible minimum` };
    } catch (err) {
      if (!reverted(err)) throw new Error(`${x.name}'s sale couldn't be simulated: ${err.shortMessage || err.message}`);
      const e = tx.budgetError(tx.revertData(err));
      if (e?.name === 'BelowMinimum' || e?.name === 'BelowFloor') return { got: BigInt(e.args[0]), name: x.name };
      return { why: `${x.name}: ${e?.name || 'the pool refused it'}` };
    }
  };
  const results = [];
  for (let i = 0; i < pools.length; i += SIMULATE_AT_ONCE) results.push(...await Promise.all(pools.slice(i, i + SIMULATE_AT_ONCE).map(one)));
  let best = null;
  for (const r of results) if (r.got !== undefined && (best === null || r.got > best.got)) best = r;
  if (!best || best.got <= 0n) throw new Error(`no pool's sale could be simulated (${results.find(r => r.why)?.why || 'each brought nothing'})`);
  return { out: best.got, name: best.name, tried: pools.length };
}

// The checks service's own connection to each chain (its own RPC reads, never the trade service's).
const evmProviders = new Map();
const rpcEvmProvider = (chain, chainId) => {
  if (!evmProviders.has(chain)) evmProviders.set(chain, new ethers.JsonRpcProvider(require('../providers/chains').rpcUrls(chain)[0], chainId, { staticNetwork: true }));
  return evmProviders.get(chain);
};
let evmProviderFor = rpcEvmProvider;
const evmProvider = (chain, chainId) => evmProviderFor(chain, chainId);

/**
 * One EVM trade: { chain, budgetId, token, route: { venue, fee, tickSpacing, native }, side, owner (a sale's: the
 * position's owner), amount (a buy's amountIn, a sale's coins), minOut, or simulate: true (the least out at the most
 * there is: a signature for pricing the trade by simulating it, which can never fill), and, through 0x (venue 255),
 * swapData: the Settler calldata, signed as part of the check }. → { checker, signature, deadline, seq }, or throws
 * CheckRefused.
 *
 * Through 0x the request carries no calldata: this service asks 0x for the trade itself (a buy's coins to the owner's
 * hold, a sale's proceeds to the contract), signs that calldata, and returns it (`swapData`), so the trade service can't
 * route any of it elsewhere (the 0x audit, ZX-1: calldata the trade service chose could pay part of a trade to anyone,
 * and only its recipient and token were read). The least out must be within CHECKS_ZEROEX_PRICE_GAP_BPS of that quote.
 * The contract checks neither the pool's depth nor the price impact there (it can't see where 0x routes), so they are
 * this service's: a buy needs DexScreener's liquidity for the coin at least the budget's depth (the quote side, so half
 * of it), and its least out within the budget's price impact of DexScreener's price as well as within the usual gap;
 * and a buy goes through 0x only while no pool on the contract's venues, at any fee tier or tick spacing, holds the
 * budget's depth (ZX-2, ZX-3). A sale goes through 0x only for a position this service signed a 0x buy for.
 */
async function checkEvm(req, { now = () => Math.floor(Date.now() / 1000), provider = null, coinCheck = coinChecks, fairOut = evmFairOut, depthOf = zeroExDepth,
  quoteZeroEx = q => require('../trade/dexBudgetZeroEx').quoteTrade(q), priceZeroEx = zeroExPrice, onchainBest = onchainSaleBest, poolsOf = q => require('../trade/dexBudgetPools').listedPools(q), boughtViaZeroEx = boughtThroughZeroEx, keep = recordOrRefuse } = {}) {
  const checks = [];
  const side = req.side === 'sell' ? 'sell' : req.side === 'buy' ? 'buy' : null;
  const chain = String(req.chain || '');
  const d = { chain, side: req.side, target: String(req.budgetId ?? ''), coin: String(req.token || '').toLowerCase(), venue: String(req.route?.venue ?? ''), pool: null };
  try {
    if (!side) throw new CheckRefused('side must be buy or sell');
    const params = require('../trade/dexBudgetParams').PARAMS[chain];
    const contract = (env.dexBudgets || {})[chain];
    if (!params || !ethers.isAddress(contract || '')) throw new CheckRefused(`DEX budgets aren't set up on ${chain} here (DEX_BUDGETS)`);
    if (!ethers.isAddress(d.coin)) throw new CheckRefused('the token isn\'t an address');
    const r = req.route || {};
    const zx = require('../trade/dexBudgetZeroEx');
    const viaZeroEx = zx.isZeroEx(r);
    const route = viaZeroEx ? { ...zx.ROUTE } : { venue: Number(r.venue), fee: Number(r.fee || 0), tickSpacing: Number(r.tickSpacing || 0), native: !!r.native };
    if (!viaZeroEx && (!Number.isInteger(route.venue) || route.venue < 1 || route.venue > params.venues.length)) throw new CheckRefused('the route names no venue the contract has');
    // Through 0x this service gets the calldata itself: a request carries none (ZX-1).
    if (req.swapData != null && req.swapData !== '0x') throw new CheckRefused(viaZeroEx ? 'a trade through 0x carries no calldata: this service asks 0x for it itself' : 'only a trade through 0x carries calldata, and this service makes it');
    let swapData = '0x'; let zeroExOut = null; let poolRef = null; let poolFrom = null;
    if (viaZeroEx) d.venue = '0x';
    const budgetId = big(req.budgetId, 'budgetId');
    const simulate = req.simulate === true;
    const amount = big(req.amount, 'amount');
    const minOut = simulate ? MAX_UINT : big(req.minOut, 'minOut');
    d.amount = amount.toString(); d.minOut = simulate ? null : minOut.toString();
    if (amount <= 0n || minOut <= 0n) throw new CheckRefused('the amount and the least out must be above zero');
    const me = await keys.evmChecker(params.chainId);
    const p = provider || evmProvider(chain, params.chainId);
    const c = new ethers.Contract(contract, DEX_BUDGETS_ABI, p);
    let quote; let seq; let budget = null; let position = null;
    if (side === 'buy') {
      const b = await c.budgets(budgetId);
      budget = b;
      if (b.owner === ethers.ZeroAddress) throw new CheckRefused('no such budget');
      if (b.checker.toLowerCase() !== me.address) throw new CheckRefused('the budget doesn\'t name this service as its checker');
      if (amount > BigInt(b.perTradeMax)) throw new CheckRefused('it spends more than the budget\'s per-buy limit');
      quote = b.quote; seq = BigInt(b.totalUsed);
    } else {
      // A sale needs only its position: it still sells after the budget is cancelled.
      if (!ethers.isAddress(String(req.owner || ''))) throw new CheckRefused('a sale names the position\'s owner');
      const pos = await c.positions(String(req.owner), d.coin);
      if (pos.amount === 0n) throw new CheckRefused('no position in this coin');
      if (pos.budgetId !== budgetId) throw new CheckRefused('the position is another budget\'s');
      if (pos.checker.toLowerCase() !== me.address) throw new CheckRefused('the position doesn\'t name this service as its checker');
      if (amount > BigInt(pos.amount)) throw new CheckRefused('it sells more than the position holds');
      // Its seq, as the contract computes it: the position's trades (they only grow, DB2-1), then its amount.
      quote = pos.quote; seq = (BigInt(pos.trades) << 128n) | BigInt(pos.amount); position = pos;
    }
    checks.push({ check: side === 'buy' ? 'budget' : 'position', ok: true, detail: 'names this service as its checker', source: `${chain} RPC (the contract)` });
    if (viaZeroEx) {
      const q = String(quote).toLowerCase();
      if (side === 'buy') {
        // A buy goes through 0x only for a coin no venue the contract has holds a pool of, at least the budget's depth, in
        // the quote asset: every pool found at any fee tier or tick spacing (the venues' usual settings, and each pair
        // DexScreener lists read onchain), measured as the contract measures it. A pool that can't be read refuses it.
        // (A sale isn't refused for a pool that appeared since the buy: anyone can open one, and a position must never
        // be kept from selling by it.)
        const listed = await poolsOf({ chain, provider: p, contract, token: d.coin, quote: q, minDepth: BigInt(budget.minLiquidity) })
          .catch(err => { throw new CheckRefused(`The venues' pools couldn't be read to allow 0x: ${err.shortMessage || err.message}.`, checks); });
        const min = BigInt(budget.minLiquidity);
        const deep = listed.pools.find(x => BigInt(x.depth) >= min);
        if (deep) throw new CheckRefused(`${deep.name} has a pool for this coin and the budget's quote, at least the budget's depth: it is bought there, not through 0x.`, checks);
        if (listed.unread.length) throw new CheckRefused(`Not every pool of it could be read, so it isn't bought through 0x: ${listed.unread[0]}.`, checks);
        checks.push({ check: 'venues', ok: true, detail: listed.pools.length ? `${listed.pools.length} pool${listed.pools.length > 1 ? 's' : ''} on the contract's venues, each under the budget's depth` : 'no pool on the contract\'s venues', source: `${chain} RPC (the contract's lookup and the pools) and DexScreener (the coin's pairs)` });
      } else {
        // A sale goes through 0x only for a position this service bought through 0x: a position bought in a pool sells
        // there, at no less than its floor and this signature's least out (held to 3% of 0x's price, above; the contract
        // checks no price impact on a sale).
        const ok = await boughtViaZeroEx({ chain, budgetId, coin: d.coin, openedAt: Number(position.openedAt) })
          .catch(err => { throw new CheckRefused(`Its buy through 0x couldn't be confirmed: ${err.message}.`, checks); });
        if (!ok) throw new CheckRefused('Only a position bought through 0x sells through 0x: this one wasn\'t (by this service\'s record of what it signed).', checks);
        checks.push({ check: 'bought_via_0x', ok: true, detail: 'opened by a buy through 0x this service signed', source: 'this service\'s record of what it signed' });
      }
      // Its own quote from 0x for exactly this trade (a buy: the amount less the fee, the coins to the owner's hold; a
      // sale: the coins, the proceeds to the contract), read back before it's signed. The calldata signed is 0x's.
      const hold = side === 'buy' ? String(await c.holdOf(budget.owner)).toLowerCase() : null;
      const zq = await quoteZeroEx({ chain, contract, side, coin: d.coin, quote: q, amount: side === 'buy' ? zx.buyToTrade(amount) : amount, hold, provider: p, slippageBps: env.checksZeroExGapBps })
        .catch(err => { throw new CheckRefused(`0x couldn't quote it: ${err.message}.`, checks); });
      try { zx.readSettlerCall(zq.swapData, side === 'buy' ? { buyToken: d.coin, recipient: hold } : { buyToken: q, recipient: String(contract).toLowerCase() }); } catch (err) { throw new CheckRefused(`0x's calldata was refused: ${err.message}.`, checks); }
      swapData = zq.swapData;
      const got = BigInt(zq.buyAmount);
      zeroExOut = side === 'buy' ? got : got - got * BigInt(require('../trade/dexBudgetParams').FEE_BPS) / 10_000n;
      d.pool = '0x';
      checks.push({ check: 'route', ok: true, detail: `through 0x, by this service's own quote (${side === 'buy' ? 'buying the coin for the owner\'s hold' : 'selling for the quote asset, to the contract'}); this service checks the depth and the price, the contract the limits and what arrived`, source: `0x (quote), ${chain} RPC (the contract's hold, the Settler 0x's registry names)` });
    } else {
      const pool = await c.poolOf(d.coin, quote, route);
      d.pool = pool.toLowerCase();
      if (pool === ethers.ZeroAddress) throw new CheckRefused(`${params.venues[route.venue - 1].name} has no pool for this coin and the budget's quote.`, checks);
      checks.push({ check: 'pool', ok: true, detail: `${params.venues[route.venue - 1].name}, found from its factory (the contract checks its depth and the price impact)`, source: `${chain} RPC (the contract)` });
    }
    if (simulate) {
      checks.push({ check: 'simulation', ok: true, detail: 'its least out is the most there is: it can only be simulated, never filled', source: 'the request' });
    } else {
      if (side === 'buy') {
        const cc = await coinCheck(chain, d.coin);
        checks.push(...cc.checks);
        if (!cc.passed) throw new CheckRefused(cc.reason, checks);
      }
      // The price: the least out against the service's own price for the same trade (the contract's impact check reads
      // the pool as it is, which a trade earlier in the block can move).
      const fair = await fairOut({ chain, params, provider: p, side, coin: d.coin, quote, amount })
        .catch(err => { throw new CheckRefused(`The price couldn't be checked: ${err.message}.`, checks); });
      // Through 0x a buy's price impact is this check's: within the budget's limit as well as the usual gap.
      const gap = viaZeroEx && side === 'buy' ? Math.min(env.checksMaxPriceGapBps, Number(budget.maxImpactBps)) : env.checksMaxPriceGapBps;
      const floor = fair * BigInt(10_000 - gap) / 10_000n;
      if (minOut < floor) throw new CheckRefused(`Its least out is more than ${gap / 100}% under DexScreener's price for the same trade (${minOut} against ${fair})${gap < env.checksMaxPriceGapBps ? ': over the budget\'s price impact through 0x' : ''}.`, checks);
      // In a pool, also within CHECKS_POOL_PRICE_GAP_BPS of this service's own 0x price for the same trade, moments ago:
      // the best price across the chain's pools, whichever pool the route names (CK2-1). DexScreener's price is the
      // market's before price impact, so 20% from it is all it rules out; a pool the trade service chose, priced its
      // own way, is held to the market by this.
      if (!viaZeroEx) {
        let against = '0x\'s price for the same trade, across the chain\'s pools';
        try {
          poolRef = await priceZeroEx({ chain, params, side, coin: d.coin, quote, amount });
        } catch (err) {
          const why0x = String(err.message).replace(/\.$/, '');
          if (side === 'buy') throw new CheckRefused(`The price couldn't be checked against 0x: ${why0x}.`, checks);
          // A sale (an exit) isn't held up by 0x alone (#238): its reference is then the best the same sale brings in the
          // coin's pools on the contract's venues, simulated by the contract on this service's own connection.
          const best = await onchainBest({ chain, params, provider: p, contract, me, budgetId, coin: d.coin, quote, owner: String(req.owner), amount, seq, executor: position.executor, deadline: now() + env.checksTtlSeconds, route, poolsOf })
            .catch(e => { throw new CheckRefused(`The price couldn't be checked against 0x (${why0x}) or in the coin's pools on the contract's venues (${String(e.shortMessage || e.message).replace(/\.$/, '')}).`, checks); });
          poolRef = best.out;
          against = `the best the same sale brings in the coin's pools on the contract's venues (${best.name})`;
          poolFrom = `${chain} RPC (the contract's simulation of this sale in each of the coin's ${best.tried} pools on its venues; 0x couldn't price it: ${why0x})`;
        }
        const near = poolRef * BigInt(10_000 - env.checksPoolGapBps) / 10_000n;
        if (minOut < near) throw new CheckRefused(`Its least out is more than ${env.checksPoolGapBps / 100}% under ${against} (${minOut} against ${poolRef}).`, checks);
      }
      // Through 0x, also within a narrow gap of this service's own quote for the same trade, moments ago (ZX-1).
      if (viaZeroEx) {
        const near = zeroExOut * BigInt(10_000 - env.checksZeroExGapBps) / 10_000n;
        if (minOut < near) throw new CheckRefused(`Its least out is more than ${env.checksZeroExGapBps / 100}% under 0x's quote for the same trade (${minOut} against ${zeroExOut}).`, checks);
      }
      if (viaZeroEx && side === 'buy') {
        const depth = await depthOf({ chain, params, provider: p, coin: d.coin, quote, minLiquidity: BigInt(budget.minLiquidity) })
          .catch(err => { throw new CheckRefused(`The coin's liquidity couldn't be checked: ${err.message}.`, checks); });
        if (!depth.ok) throw new CheckRefused(`Its markets hold about $${Math.round(depth.haveUsd)} on the quote side, under the budget's depth of $${Math.round(depth.wantUsd)}.`, checks);
        checks.push({ check: 'depth', ok: true, detail: `about $${Math.round(depth.haveUsd)} on the quote side across its pairs, at least the budget's $${Math.round(depth.wantUsd)}`, source: 'DexScreener (liquidity), RektBull\'s prices (the quote asset)' });
      }
      checks.push({ check: 'price', ok: true, detail: `least out ${minOut}, at DexScreener's price ${fair}${viaZeroEx ? `, 0x's quote ${zeroExOut}` : poolFrom ? `, the best in its pools ${poolRef}` : `, 0x's price ${poolRef}`}`, source: `DexScreener (the coin), RektBull's prices (the quote asset), ${poolFrom || `0x (${viaZeroEx ? 'quote' : 'price'})`}` });
    }
    const deadline = now() + env.checksTtlSeconds;
    const digest = evmCheckDigest({ chainId: params.chainId, contract, budgetId, token: d.coin, route, sell: side === 'sell', amount, minOut, seq, deadline, swapData });
    const signature = await me.signDigest(digest, `dex_check:${chain}:${side}:${budgetId}${simulate ? ':simulation' : ''}`);
    // A buy through 0x is recorded before its signature leaves: its position's sale through 0x needs the record.
    if (viaZeroEx && side === 'buy' && !simulate) await keep({ ...d, verdict: 'signed', checks, deadline }).catch(err => { throw new CheckRefused(`It wasn't recorded, which its sale through 0x needs: ${err.message}.`, checks); });
    else await record({ ...d, verdict: 'signed', checks, deadline });
    return { checker: me.address, signature, deadline, seq: seq.toString(), checks, ...(viaZeroEx ? { swapData } : {}) };
  } catch (err) {
    // Never a URL (an RPC provider's has its key in it) in what's returned or recorded (CK2-8).
    const why = err instanceof CheckRefused ? scrubUrls(err.message) : `The checks couldn't run: ${safeMessage(err)}`;
    await record({ ...d, verdict: 'refused', reason: why, checks: err.checks || checks });
    if (err instanceof CheckRefused) { err.message = why; throw err; }
    throw Object.assign(new CheckRefused(why, checks), { status: 503 });
  }
}

module.exports = {
  checkSolana, checkEvm, evmCheckDigest, evmFairOut, zeroExDepth, zeroExPrice, onchainSaleBest, coinChecks, boughtThroughZeroEx, CheckRefused, DEX_BUDGETS_ABI,
  _setEvmProvider: fn => { evmProviders.clear(); evmProviderFor = fn || rpcEvmProvider; },
};
