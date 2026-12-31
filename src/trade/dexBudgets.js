/**
 * Copy budgets in DEX pools on Ethereum, Arbitrum, Base, BNB Chain and Robinhood Chain (docs/BUDGET_ORDERS.md "DEX pools", docs/SNIPER.md
 * "Copy buys on any venue"): a followed wallet's buys copied within limits RektBull's DEX Budgets contract enforces,
 * and their exits. The DEX twin of trade/memeBudgets.js, which keeps the launchpads.
 *
 * The user opens a budget from their own wallet (wrap if needed, approve the quote asset, openBudget), naming
 * RektBull's executor and RektBull's checks key. Then, when a wallet they copy buys:
 *   1. the pool: the routes the contract can trade for the coin and the budget's quote asset, found from the venues'
 *      own factories through the contract (poolOf); the one the wallet itself swapped in, else the deepest;
 *   2. the checks: the coin's (the same as the checks service's own); then the checks service checks again on its
 *      own and signs this exact trade: budget, coin, pool, side, amount and the least out it priced itself (never this service: it has no permission to sign with that key);
 *   3. the price: the buy simulated by the contract, signed for a least out no trade meets (BelowMinimum says the coins
 *      it would deliver, after the pool's depth, price-impact and ceiling checks), then signed for its real least out, refused when that's over the budget's ceiling, or more than the budget's `max_slip_pct`
 *      over what the copied wallet paid;
 *   4. sent, with the least out that simulation less SNIPER_SLIPPAGE_BPS.
 * A coin no venue the contract has holds a pool of goes through 0x (src/trade/dexBudgetZeroEx.js): one quote for the exact
 * trade, the contract as taker, read back by this service and again by the checks service, which signs its calldata.
 * Exits: the copied wallet selling, take-profit, a stop-loss above the floor, a time limit; valued from DexScreener's
 * price, then each sale simulated by the contract with the checker's signature, never below the contract's floor,
 * never blocked by a pause.
 *
 * Which coins pass the checks, which wallets are copied and when to sell are this service's rules, not the contract's,
 * and the page says so, with the worst case: someone with both of RektBull's keys could spend the budget, within its
 * limits, in pools they set up.
 *
 * The executor is the meme budgets' own key (KMS_MEME_BUDGET_EXECUTOR_KEY_VERSION, MEME_BUDGETS_EXECUTOR); both
 * services send under the same lock and count each other's nonces.
 */
const { ethers } = require('ethers');
const env = require('../config/env');
const db = require('../config/db');
const logger = require('../config/logger');
const usage = require('../providers/usage');
const { cached } = require('../lib/cache');
const { rpcUrls } = require('../providers/chains');
const privateSend = require('./privateSend');
const { scrubUrls } = require('../lib/scrubUrls');
const tx = require('./dexBudgetTx');
const zx = require('./dexBudgetZeroEx');
const params = require('./dexBudgetParams');
const { TRADE_CHAINS } = require('./chains');
const { TradeBlocked } = require('./zeroex');
const { RISK_LINE } = require('../lib/risk'); // the line after every "most you can lose"

const COPY_CHANNEL = 'rektbull_dex_copy';
const EXIT_CHANNEL = 'rektbull_dex_exit';
const COPY_MAX_AGE_S = 300;
// A signal from the wallet tracker carries its buy's deadline (not_after: the buy's block time plus two minutes); past
// it, by the database's clock, it isn't taken; checked again once the checks are done, and before each buy is recorded
// and signed (the buys after it then stop).
const PAST_DEADLINE = 'The copied buy was over 2 minutes old: a late copy isn\'t a copy.';
// A send refused because the node already has the transaction, or its nonce is already used.
const ALREADY_OUT = /already known|known transaction|nonce too low|nonce has already been used/i;
// ethers wraps a reply it doesn't recognize ("already known" among them) as "could not coalesce error", keeping the
// node's own words in err.error, so those are read too.
const alreadyOut = err => [err?.shortMessage, err?.message, err?.error?.message, err?.info?.error?.message]
  .some(m => typeof m === 'string' && ALREADY_OUT.test(m));
const pastDeadline = async notAfter => notAfter != null && (await db.query('SELECT clock_timestamp() > $1::timestamptz AS late', [notAfter])).rows[0].late;
const SOLD_SINCE = 'The wallet it copied has sold the coin since.';
// Whether the followed wallet sold the coin in the copied buy's block or a later one (wallet_trades is written before any
// signal or sale reaches the budgets). By block, not by when each was recorded: a sale whose receipt was read late is
// recorded after later buys. A sale in the buy's own block counts: two trades in one block can't be ordered from what's
// recorded, and a buy its wallet may have sold already isn't worth copying. SQL, for a position's own writes too;
// $1 chain, $2 wallet, $3 token, $4 the copied buy's transaction.
const SOLD_AFTER_SQL = (c, w, tk, block) => `EXISTS (SELECT 1 FROM wallet_trades s WHERE s.chain = ${c} AND s.wallet = ${w} AND s.token = ${tk} AND s.side = 'sell' AND s.block >= ${block})`;
const BUY_BLOCK_SQL = (c, w, tk, tx) => `(SELECT max(block) FROM wallet_trades WHERE chain = ${c} AND tx_hash = ${tx} AND wallet = ${w} AND token = ${tk} AND side = 'buy')`;
const SOLD_SINCE_SQL = (c, w, tk, tx) => SOLD_AFTER_SQL(c, w, tk, BUY_BLOCK_SQL(c, w, tk, tx));
const soldSince = async (chain, wallet, token, tx) => (await db.query(`SELECT ${SOLD_SINCE_SQL('$1::text', '$2::text', '$3::text', '$4::text')} AS sold`, [chain, wallet, token, tx])).rows[0].sold;
// An open copy (alias p) whose wallet has sold since the copied buy, by the block kept with the position (wallet_trades
// rows go after 35 days; a copy can stay open longer), with no sale requested: checked on the row as it is when it's
// written, so a newer copy recorded on the position meanwhile is judged by its own buy.
const POSITION_SOLD_SQL = `p.state = 'open' AND p.sell_requested IS NULL AND p.copy_wallet IS NOT NULL AND p.copied_block IS NOT NULL
  AND ${SOLD_AFTER_SQL('p.chain', 'p.copy_wallet', 'p.token', 'p.copied_block')}`;
const SOLD_TEXT_SQL = `'the wallet it copied (' || left(p.copy_wallet, 6) || '…' || right(p.copy_wallet, 4) || ') sold'`;
const notifyExits = rows => Promise.all([...new Set(rows.map(r => r.token))].map(t => db.query('SELECT pg_notify($1, $2)', [EXIT_CHANNEL, t]).catch(() => {})));
// After a copy's buy and position are recorded: a sale the tracker recorded while that commit was under way (its
// copySellSignal found no position yet, and the position's own write didn't see the sale) is requested now, if the
// position still holds this copy.
async function soldWhileRecorded(positionId, copiedTx) {
  if (!positionId || !copiedTx) return;
  const { rows } = await db.query(
    `UPDATE dex_budget_positions p SET sell_requested = ${SOLD_TEXT_SQL}, next_attempt_at = NULL
      WHERE p.id = $1 AND p.copied_tx = $2 AND ${POSITION_SOLD_SQL} RETURNING p.token`, [positionId, copiedTx]);
  await notifyExits(rows);
}
// Every pass: the same, for every open copy. The tracker's signal and soldWhileRecorded request a sale as it's recorded;
// this finds one they missed (a restart between the buy's commit and its check, the check's query failing). One
// statement, so it's never written on the strength of a row read earlier.
async function missedSales() {
  const { rows } = await db.query(
    `UPDATE dex_budget_positions p SET sell_requested = ${SOLD_TEXT_SQL}, next_attempt_at = NULL
      WHERE p.id IN (SELECT p.id FROM dex_budget_positions p WHERE ${POSITION_SOLD_SQL} LIMIT 200) AND ${POSITION_SOLD_SQL} RETURNING p.token`);
  await notifyExits(rows);
  return rows.length;
}
const LOCK_ID = 727004; // the meme budgets' sender lock: one executor key, one nonce sequence
const BUYS_PER_SIGNAL = 200;
const EXITS_PER_TICK = 20;
const STOP_MARGIN_PCT = 5;
const NOT_SEEN_MS = 30 * 60_000;
const NOOP_GIVE_UP_MS = 2 * 60 * 60_000; // a privately sent trade not seen: a no-op at its nonce until then
const MIN_BUY_USD = 1;
const SOL_DEFAULTS = { buy_sol: 0.1, day_sol: 0.5, total_sol: 1 };
const DEFAULTS = { buys_per_day: 5, days: 7, max_loss_pct: 50, take_profit_x: 2, max_hold_hours: 24, max_impact_pct: 5, min_pool_usd: 20_000, max_slip_pct: 10 };
const ZERO = ethers.ZeroAddress;
const B = tx.BUDGETS;
const ERC20 = tx.ERC20;

const addr = a => /^0x[0-9a-f]{40}$/.test(String(a || '').toLowerCase());
const short = a => `${a.slice(0, 6)}…${a.slice(-4)}`;
const refuse = (message, status = 422) => Object.assign(new TradeBlocked(message), { status });
const units = (n, d) => ethers.parseUnits(Number(n).toFixed(Math.min(d, 12)), d);
const whole = (raw, d) => Number(ethers.formatUnits(BigInt(raw), d));
const fmt = n => n.toLocaleString('en-US', { maximumFractionDigits: n < 1 ? 6 : 2 });
const two = n => { if (!n) return 0; const p = 10 ** (1 - Math.floor(Math.log10(Math.abs(n)))); return Math.round(n * p) / p; };

/** The chains, with what the page and the explorer links need. */
const CHAINS = Object.fromEntries(['ethereum', 'arbitrum', 'base', 'bsc', 'robinhood'].map(c => [c, {
  chainId: params.PARAMS[c].chainId, label: TRADE_CHAINS[c].label, explorerTx: TRADE_CHAINS[c].explorerTx, native: c === 'bsc' ? 'BNB' : 'ETH',
}]));

// The stablecoins each contract takes, with their decimals (USDT and USDC on BNB Chain have 18; Robinhood Chain's
// dollar is Paxos's USDG).
const { STABLES } = params;
/** The quote assets per chain: the wrapped native coin, then the stablecoins, in the contract's order. */
function quotesOf(chain) {
  const p = params.PARAMS[chain];
  if (!p) return [];
  const native = CHAINS[chain].native;
  return [
    { address: p.wrapped.toLowerCase(), symbol: `W${native}`, native, wrapsNative: true, decimals: 18, priceId: native === 'BNB' ? 'coingecko:binancecoin' : 'coingecko:ethereum' },
    ...p.stableQuotes.map((a, i) => ({ address: a.toLowerCase(), symbol: STABLES[chain][i][0], native: null, wrapsNative: false, decimals: STABLES[chain][i][1], usd: 1 })),
  ];
}
const quoteBy = (chain, address) => quotesOf(chain).find(q => q.address === String(address || '').toLowerCase()) || null;
const quoteUsd = q => (q.usd ? Promise.resolve(q.usd) : require('../providers/prices').usdPrice(q.priceId).catch(() => null));

/* ── Configuration and the chain ── */

function config() {
  if (!env.dexBudgetsEnabled) return { off: 'Copy budgets in DEX pools open once RektBull\'s DEX Budgets contract has been audited and deployed.' };
  const contracts = {};
  for (const chain of Object.keys(CHAINS)) {
    const a = String(env.dexBudgets?.[chain] || '').toLowerCase();
    if (addr(a)) contracts[chain] = a;
  }
  if (!Object.keys(contracts).length) return { off: 'Copy budgets in DEX pools aren\'t set up here (DEX_BUDGETS).' };
  if (!addr(env.memeBudgetsExecutor)) return { off: 'Copy budgets in DEX pools aren\'t set up here (MEME_BUDGETS_EXECUTOR).' };
  if (!addr(env.dexBudgetsChecker) || env.dexBudgetsChecker === env.memeBudgetsExecutor) return { off: 'Copy budgets in DEX pools aren\'t set up here (DEX_BUDGETS_CHECKER, the checks service\'s key).' };
  return { contracts, executor: env.memeBudgetsExecutor.toLowerCase(), checker: env.dexBudgetsChecker };
}

const providers = new Map();
const rpcProvider = chain => {
  if (!providers.has(chain)) providers.set(chain, new ethers.JsonRpcProvider(rpcUrls(chain)[0], CHAINS[chain].chainId, { staticNetwork: true, cacheTimeout: -1 }));
  return providers.get(chain);
};
let providerFor = rpcProvider;
const provider = chain => providerFor(chain);

async function read(chain, to, iface, fn, args = []) {
  const raw = await provider(chain).call({ to, data: iface.encodeFunctionData(fn, args) });
  const r = iface.decodeFunctionResult(fn, raw);
  return r.length === 1 ? r[0] : r;
}

/**
 * The contract as deployed, kept 10 minutes: code there, a fee of at most 1%, and the wrapped coin, quote assets and
 * venues dexBudgetParams.js says (the contract can't be changed, so this only catches a wrong address).
 */
async function contractCheck(chain, contract) {
  return cached(`dex:budgets:${chain}:${contract}`, 600, async () => {
    const label = CHAINS[chain].label;
    const p = params.PARAMS[chain];
    const code = await provider(chain).getCode(contract);
    if (!code || code === '0x') return { ok: false, why: `RektBull's DEX Budgets contract isn't deployed at ${contract} on ${label}.` };
    const [feeBps, wrapped, count] = await Promise.all(['FEE_BPS', 'WRAPPED', 'venueCount'].map(fn => read(chain, contract, B, fn)));
    if (Number(feeBps) > 100) return { ok: false, why: `The DEX Budgets contract on ${label} charges ${Number(feeBps) / 100}%, more than RektBull's 1%: not used.` };
    const wrong = { ok: false, why: `The DEX Budgets contract on ${label} wasn't deployed with RektBull's settings (dexBudgetParams.js): not used.` };
    if (String(wrapped).toLowerCase() !== p.wrapped.toLowerCase() || Number(count) !== p.venues.length) return wrong;
    const venues = await Promise.all(p.venues.map((_, i) => read(chain, contract, B, 'venueOf', [i + 1])));
    for (const [i, v] of p.venues.entries()) {
      const o = venues[i];
      if (Number(o.lookup) !== v.lookup || Number(o.swapKind) !== v.swapKind || Number(o.feeBps) !== v.feeBps || String(o.factory).toLowerCase() !== v.factory.toLowerCase()) return wrong;
    }
    for (const q of p.stableQuotes) if (!(await read(chain, contract, B, 'isQuote', [q]))) return wrong;
    return { ok: true, feeBps: Number(feeBps) };
  });
}

async function ready(chain) {
  const cfg = config();
  if (cfg.off) throw refuse(cfg.off, 503);
  if (!CHAINS[chain]) throw refuse('chain must be ethereum, arbitrum, base, bsc or robinhood.', 400);
  if (!cfg.contracts[chain]) throw refuse(`Copy budgets in DEX pools on ${CHAINS[chain].label} aren't open yet.`, 503);
  const check = await contractCheck(chain, cfg.contracts[chain]);
  if (!check.ok) throw refuse(check.why, 503);
  return { ...cfg, contract: cfg.contracts[chain], check };
}

/* ── Pools ── */

/**
 * The pools the contract can trade `token` on in `quote`, kept a minute, each with its depth as the contract measures
 * it (src/trade/dexBudgetPools.js): at the venues' usual settings, and every pair DexScreener lists for the coin read
 * onchain, so a pool at any fee tier or tick spacing counts. { pools: [{ venue, fee, tickSpacing, native, name, pool,
 * v4Id?, depth }], unread: [why] }. Throws (and keeps nothing) when the contract's lookup can't be read: a lookup that
 * failed isn't a pool that isn't there.
 */
async function routesOf(chain, contract, token, quote) {
  return cached(`dex:budgets:pools:${chain}:${token}:${quote}`, 60, () => require('./dexBudgetPools').listedPools({ chain, provider: provider(chain), contract, token, quote }));
}

/**
 * The pools a copy could buy `token` in, in `quote`: routesOf's, each marked `matched` when the copied wallet itself
 * swapped there (its transaction's pools), with a hookless v4 pool at a fee and tick spacing the wallet's own swap named
 * found too. { pools, unread }. Each budget then picks its own (pick).
 */
const V4_SEARCHES = 4; // at most this many of the swap's v4 pools searched for an unusual tick spacing
async function poolsFor(chain, contract, token, quote, seen = null) {
  const found = await routesOf(chain, contract, token, quote);
  const addrs = new Set(seen?.addresses || []); const ids = new Set(seen?.v4 || []);
  const pools = found.pools.map(r => ({ ...r, matched: r.v4Id ? ids.has(r.v4Id) : addrs.has(r.pool) }));
  if (seen && !pools.some(r => r.matched)) {
    // A hookless v4 pool with a fee and tick spacing other than the usual ones: found from the id and fee the wallet's
    // own swap named, then read through the contract's lookup like every other route (it must be initialised).
    for (const id of [...ids].slice(0, V4_SEARCHES)) {
      const r = await tx.v4RouteOf(chain, token, quote, id, (seen.v4Fees || {})[id]);
      if (!r) continue;
      const pool = String(await read(chain, contract, B, 'poolOf', [token, quote, tx.tuple(r)])).toLowerCase(); // unreadable: thrown, never 0x
      if (pool === ZERO) continue;
      const depth = await require('./dexBudgetPools').depthOf({ chain, provider: provider(chain), route: r, pool, token: String(token).toLowerCase(), quote: String(quote).toLowerCase() });
      pools.push({ ...r, pool, v4Id: id, depth: String(depth ?? 0n), matched: true });
      break;
    }
  }
  return { pools, unread: found.unread };
}

/**
 * Where one budget's copy buys: among the pools at least its depth (`minLiquidity`, the contract's own floor), the one
 * the copied wallet swapped in, else the deepest. { route, matched } or { none: why }. The contract checks the depth and
 * the price impact on every buy. With no such pool, through 0x (docs/BUDGET_ORDERS.md "Through 0x") when a 0x API key
 * is set and every pool could be read: there the checks service checks the depth and the price impact, in the least
 * out it signs, and refuses it while a pool at least the budget's depth is there (the 0x audit, ZX-2 and ZX-3).
 */
function pick(chain, quote, found, minLiquidity) {
  if (found.none) return found;
  const min = BigInt(minLiquidity || 0);
  const deep = found.pools.filter(r => BigInt(r.depth) >= min);
  const hit = deep.find(r => r.matched) || deep[0];
  if (hit) return { route: hit, matched: !!hit.matched };
  if (found.unread.length) return { none: `not every pool of it could be read (${found.unread[0]}), so it isn't bought through 0x` };
  const symbol = quoteBy(chain, quote)?.symbol || 'the budget\'s quote';
  const where = found.pools.length ? `its pools with ${symbol} on the venues the contract has are thinner than the budget's depth` : `no pool of it with ${symbol} on the venues the contract has`;
  // Through 0x (its own route, quoted by the checks service at each trade), where 0x can be asked (an API key set).
  if (env.zeroExApiKey) return { route: { ...zx.ROUTE, pool: null }, matched: false, zeroEx: true, why: where };
  return { none: `${where} (and no 0x API key to route it through 0x)` };
}

/** Where a copy in `quote` buys for a budget with depth `minLiquidity`: pick(poolsFor(...)). */
async function routeFor(chain, contract, token, quote, seen = null, minLiquidity = 0n) {
  return pick(chain, quote, await poolsFor(chain, contract, token, quote, seen), minLiquidity);
}

/* ── The contract's own prices ── */

const ERROR_TEXT = {
  ThinPool: 'its pool is thinner than the budget allows', OverImpact: 'the buy would move the pool\'s price more than the budget allows',
  AboveMcap: 'its market cap is above the budget\'s ceiling', NotChecked: 'the checks service\'s signature wasn\'t accepted',
  VenueNotAllowed: 'the contract doesn\'t trade in that pool', CoinNotAllowed: 'the contract refuses the coin', PositionElsewhere: 'the user holds it under another budget',
  OverTrade: 'over the per-buy limit', OverPeriod: 'over the budget\'s limit for the period', TooManyBuys: 'no buys left this period', OverTotal: 'over the budget\'s total', Expired: 'the budget has ended',
};
const errorText = e => (e ? ERROR_TEXT[e.name] || e.name : null);

/** A buy simulated with an impossible minimum (a simulation's signature): { delivered } from BelowMinimum, or { error }. */
async function simulateBuy(chain, contract, from, data) {
  try {
    await provider(chain).call({ from, to: contract, data });
    return { error: 'the simulation didn\'t stop at its impossible minimum' };
  } catch (err) {
    const e = tx.budgetError(tx.revertData(err));
    if (e?.name === 'BelowMinimum') return { delivered: BigInt(e.args[0]) };
    return { error: errorText(e) || (err.shortMessage || err.message || String(err)).slice(0, 200) };
  }
}
/** A sale simulated with an impossible minimum: { delivered, floor? } from BelowMinimum or BelowFloor, or { error }. */
async function simulateSale(chain, contract, from, data) {
  try {
    await provider(chain).call({ from, to: contract, data });
    return { error: 'the simulation didn\'t stop at its impossible minimum' };
  } catch (err) {
    const e = tx.budgetError(tx.revertData(err));
    if (e?.name === 'BelowMinimum') return { delivered: BigInt(e.args[0]) };
    if (e?.name === 'BelowFloor') return { delivered: BigInt(e.args[0]), floor: BigInt(e.args[1]) };
    return { error: errorText(e) || (err.shortMessage || err.message || String(err)).slice(0, 200) };
  }
}

/**
 * The checks service's signature for one exact trade (its amount and least out, or `simulate: true` for pricing it by a
 * simulation that can never fill; Opus 5.5 audit, OP-1): { signature, deadline } or { refused }.
 */
async function checked(req) {
  try {
    const r = await require('../checks/client').evm(req);
    // Through 0x the checks service's own calldata, which is what it signed (the trade service sends none).
    return { signature: r.signature, deadline: BigInt(r.deadline), swapData: r.swapData || '0x' };
  } catch (err) {
    return { refused: err.refused ? `the checks service refused it: ${err.message}` : `the checks service couldn't check it: ${err.message}` };
  }
}

/* ── The executor ── */

let testExecutor = null;
async function executor(chain) {
  if (testExecutor) return testExecutor(chain, provider(chain));
  if (!env.kmsMemeBudgetExecutorKeyVersion) throw new Error('no executor key configured (KMS_MEME_BUDGET_EXECUTOR_KEY_VERSION)');
  const { KmsSigner } = require('./kmsSigner');
  const signer = new KmsSigner({ keyVersion: env.kmsMemeBudgetExecutorKeyVersion }, provider(chain));
  const address = (await signer.getAddress()).toLowerCase();
  if (address !== env.memeBudgetsExecutor) throw new Error(`the budget executor key is ${address}, but MEME_BUDGETS_EXECUTOR says ${env.memeBudgetsExecutor}: users' budgets name the latter`);
  return { address, signer };
}

async function withSender(fn) {
  const client = await db.getPool().connect();
  try {
    let got = false;
    for (let i = 0; i < 12 && !got; i++) {
      ({ rows: [{ ok: got }] } = await client.query('SELECT pg_try_advisory_lock($1) AS ok', [LOCK_ID]));
      if (!got) await new Promise(r => setTimeout(r, 250));
    }
    if (!got) return null;
    try { return await fn(); } finally { await client.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]); }
  } finally { client.release(); }
}

/** The next nonce: the chain's pending count, or past what either budget service has sent and not yet seen land. */
async function nextNonce(chain, address, p) {
  const pending = Number(await p.getTransactionCount(address, 'pending'));
  // Only this account's own (privateSend.signedBy): a previous executor's still followed would put this one's next
  // above a gap nothing fills.
  const { rows } = await db.query(
    `SELECT nonce, raw_tx FROM dex_budget_trades WHERE chain = $1 AND state = 'sent' AND (sent_via = 'private' OR public_at IS NOT NULL) AND nonce IS NOT NULL
       UNION ALL SELECT nonce, raw_tx FROM meme_budget_trades WHERE chain = $1 AND state = 'sent' AND (sent_via = 'private' OR public_at IS NOT NULL) AND nonce IS NOT NULL`, [chain]);
  // Those sent privately (and their no-ops) and those sent the usual way (public_at, set just before the send): the
  // node's pending count misses one held behind a gap (queued, not yet executable). One recorded but never broadcast
  // (its sender stopped first) leaves its nonce free for the next.
  return Math.max(pending, ...rows.filter(r => privateSend.signedBy(r.raw_tx, address)).map(r => Number(r.nonce) + 1));
}

/**
 * Signs and sends one call to the contract, recorded before it's broadcast (the caller holds the sender's lock). Returns
 * the hash, or null for a copy past its deadline once signed (record.notAfter), neither recorded nor sent (or, every
 * private relay refusing it, past it then: recorded as failed, not sent).
 */
async function send(chain, contract, exec, data, record) {
  const p = provider(chain);
  const relays = privateSend.relays(chain);
  // Counted from what's recorded too, whether or not this chain's trades go to the relays now: one sent privately
  // before (or its no-op) may still be out at a nonce the node's own pending count can't see.
  const nonce = await nextNonce(chain, exec.address, p);
  const t = await exec.signer.populateTransaction({ to: contract, data, value: 0n, nonce });
  t.gasLimit = (BigInt(t.gasLimit) * 13n) / 10n;
  const fee = await p.getFeeData();
  // Never above the chain's ceiling per gas, whatever the RPC suggests (trade service second audit, TS-5).
  await privateSend.capTradeFee(chain, t, fee, `a budget ${record.side}`);
  const gasCost = t.gasLimit * (t.maxFeePerGas ?? t.gasPrice ?? fee.maxFeePerGas ?? fee.gasPrice ?? 0n);
  if ((await p.getBalance(exec.address)) < gasCost) {
    logger.error('dex budgets: the executor is out of gas money', { chain, executor: exec.address });
    throw new Error(`RektBull's executor hasn't enough ${CHAINS[chain].native} for the network fee`);
  }
  const unsigned = ethers.Transaction.from({ ...t, from: undefined });
  await require('./signers').logSignature(exec.address, unsigned.unsignedHash, `dex_budget:${record.side}:${record.budget_id}`);
  const raw = await exec.signer.signTransaction(t);
  const hash = ethers.keccak256(raw);
  // Recorded with its position in one transaction, which commits only while a copy's deadline (record.notAfter) still
  // holds, checked last, once signed and written: past it, rolled back, so nothing is recorded (its position neither)
  // nor sent (its nonce is still free: nextNonce counts only what was recorded and the node's own pending count). The
  // check comes just before the commit, so a commit that ends after the deadline still stands, and its buy is sent a
  // moment late (within its least out).
  const late = new Error('past its deadline');
  let positionId = null;
  const recorded = await db.tx(async c => {
    positionId = record.openPosition ? await record.openPosition(c) : (record.position_id || null);
    await c.query(
      `INSERT INTO dex_budget_trades (budget_id, position_id, chain, side, token, route, amount_in, min_out, reason, tx_hash, nonce, raw_tx, sent_via, not_after)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::timestamptz)`,
      [record.budget_id, positionId, chain, record.side, record.token, JSON.stringify(record.route), record.amount_in.toString(), record.min_out.toString(), record.reason || null, hash, Number(t.nonce), raw, relays.length ? 'private' : 'public', record.notAfter ?? null]);
    if (record.notAfter != null && (await c.query('SELECT clock_timestamp() > $1::timestamptz AS late', [record.notAfter])).rows[0].late) throw late;
    return true;
  }).catch(err => { if (err === late) return false; throw err; });
  if (!recorded) return null;
  if (relays.length) {
    const sent = await privateSend.sendEvm(chain, raw);
    if (sent.accepted.length) { await db.query('UPDATE dex_budget_trades SET relays = $2 WHERE tx_hash = $1', [hash, JSON.stringify(sent.accepted)]); return hash; }
    // No relay took it, but one didn't answer plainly (a timeout, a lost connection, a 5xx): that relay may hold it, so
    // it isn't sent the usual way now, which would show it to the public mempool the relays are there to keep it from
    // (#238 review). It stays sent (its nonce kept), and confirmTrades sends it the usual way after the grace period
    // (PRIVATE_SEND_GRACE_MS_ETHEREUM on Ethereum), or puts a no-op at its nonce if it may no longer be sent.
    if (sent.unsure) return hash;
    // Every relay plainly refused it: sent publicly, its first send that can land, but not a buy under RektBull's
    // emergency stop (read again now, after the wait on the relays) or past a copy's deadline. Such a buy is marked
    // failed (its nonce is free again: nextNonce counts only trades still sent, and none was signed after it under the
    // lock) and its position read back from the chain; not if confirmTrades has already sent it publicly or put a no-op
    // at its nonce (that no-op may still land).
    const held = record.side === 'buy' && ((await pastDeadline(record.notAfter)) ? 'its deadline had passed' : (await require('../admin/stops').isStopped('auto_trading')) ? 'RektBull\'s emergency stop is on' : null);
    if (held) {
      const marked = await db.query(`UPDATE dex_budget_trades SET state = 'failed', error = $2 WHERE tx_hash = $1 AND state = 'sent' AND public_at IS NULL AND noop_tx IS NULL`, [hash, `not sent: every private relay refused it, and ${held}`]);
      if (!marked.rowCount) return hash;
      if (positionId) await syncPosition(positionId).catch(err => logger.warn('dex budgets: a position wasn\'t read back', { position: positionId, error: err.message }));
      return null;
    }
    // Marked due a retry until the outcome is recorded, as confirmTrades does, so one cut short is sent again. Not sent
    // at all if confirmTrades has meanwhile decided a no-op in its place (it may be out): that decision stands.
    if (!(await db.query(`UPDATE dex_budget_trades SET public_at = now(), public_retry = true WHERE tx_hash = $1 AND state = 'sent' AND noop_tx IS NULL AND NOT noop_due`, [hash])).rowCount) return hash;
  } else {
    // Marked as sent the usual way just before it is, so nextNonce keeps its nonce while the node holds it behind a gap,
    // and due a retry until the outcome is recorded, so one cut short (the worker stopped before the send) is sent by
    // confirmTrades rather than left a gap that later trades wait behind.
    await db.query(`UPDATE dex_budget_trades SET public_at = now(), public_retry = true WHERE tx_hash = $1`, [hash]);
  }
  const done = () => db.query('UPDATE dex_budget_trades SET public_retry = false WHERE tx_hash = $1', [hash]);
  // The send's own error only: what's recorded after it is written outside, so a failed write can't be taken for a refusal.
  let err = null;
  try { await p.broadcastTransaction(raw); } catch (e) { err = e; }
  if (!err) { await done(); return hash; }
  const m = err.shortMessage || err.message || String(err);
  // Not failed when it's already out: the node has it, or its nonce is used (most likely by this very transaction).
  // It stays sent, so the confirmation worker follows it and nextNonce keeps its nonce.
  if (alreadyOut(err)) { await done(); logger.warn('dex budgets: the public send erred, kept as sent', { tx: hash, error: m.slice(0, 200) }); return hash; }
  // The RPC couldn't be reached: a relay or the node may have it. Kept as sent (public_retry still set), and sent the
  // usual way again by confirmTrades while it's under 30 minutes old.
  if (privateSend.unreachable(err)) { logger.warn('dex budgets: the usual way couldn\'t be reached after the relays; trying again', { tx: hash, error: m.slice(0, 200) }); return hash; }
  // A refusal here fails it (only every relay's plain refusal, or no relay at all, comes this far: one a relay may hold
  // is left to confirmTrades, above): keeping it would hold its nonce, and every later trade and exit behind it,
  // for up to 30 minutes on a transaction nothing may hold. Never while a no-op is out at its nonce (confirmTrades may
  // have put one there meanwhile): it may still land.
  await db.query(`UPDATE dex_budget_trades SET state = 'failed', error = $2 WHERE tx_hash = $1 AND state = 'sent' AND noop_tx IS NULL`, [hash, `not sent: ${m}`.slice(0, 500)]);
  await done();
  return hash;
}

const routeOnly = r => ({ venue: Number(r.venue), fee: Number(r.fee || 0), tickSpacing: Number(r.tickSpacing || 0), native: !!r.native });

/* ── Buying ── */

/** One budget's copy of a buy. `m`: { token, symbol, route, usdPerCoin, copyWallet }. */
async function buyInto(b, m, contract, exec) {
  const id = BigInt(b.budget_id);
  const chain = b.chain;
  // One copy of a coin on its way at a time (#238 review): a copy records the wallet it copied, and the buy it copied, on
  // the position, which its exits follow. A later copy recorded while an earlier buy is still sent (not landed, or a
  // relay holding it) would take that over, and if only the earlier one landed, the position would follow the wrong
  // wallet. Read under the sender's lock (withSender), so no other copy is recorded meanwhile.
  if (await buyOnItsWay(chain, b.owner, m.token)) return { budget: b.id, skipped: 'a buy of this coin for this budget is still on its way: one copy of a coin at a time, so its exits follow the wallet that buy copied' };
  const q = quoteBy(chain, b.quote);
  const [ob, recent, pos, held, allowed, decimals, supply] = await Promise.all([
    read(chain, contract, B, 'budgets', [id]), read(chain, contract, B, 'recentOf', [id]), read(chain, contract, B, 'positions', [b.owner, m.token]),
    read(chain, b.quote, ERC20, 'balanceOf', [b.owner]).then(BigInt), read(chain, b.quote, ERC20, 'allowance', [b.owner, contract]).then(BigInt),
    read(chain, m.token, ERC20, 'decimals').then(Number).catch(() => 18), read(chain, m.token, ERC20, 'totalSupply').then(BigInt),
  ]);
  if (String(ob.owner).toLowerCase() !== b.owner) return { budget: b.id, skipped: 'the budget is gone (cancelled)' };
  if (BigInt(pos.budgetId) !== 0n && BigInt(pos.budgetId) !== id && BigInt(pos.amount) > 0n) return { budget: b.id, skipped: 'the user holds this coin under another budget' };
  const r = tx.room(ob, recent, Math.floor(Date.now() / 1000));
  let amount = r.amount;
  if (held < amount) amount = held;
  if (allowed < amount) amount = allowed;
  const usd = await quoteUsd(q);
  const minBuy = usd ? units(MIN_BUY_USD / usd, q.decimals) : 1n;
  if (amount < minBuy || amount === 0n) {
    if ((held < minBuy || allowed < minBuy) && r.amount >= minBuy) await alertBudget(b, 'no_funds', 'high', `it has no ${q.symbol} left to buy with`, `A coin passed its checks, but your budget couldn't buy it: the ${q.symbol} it spends is gone from your wallet or its approval was revoked. Cancel the budget on the Launches page, or open a new one.`);
    return { budget: b.id, skipped: r.amount < minBuy ? 'the budget has no room left now' : `no ${q.symbol} approved` };
  }
  // The contract's own price, simulated with the checks service's signature for a least out no trade can meet; then
  // the checks service checks the coin and prices the trade itself, and signs this exact buy at its least out.
  const route = routeOnly(m.route);
  // A position is added to only the way it was bought, since a buy sets the route its whole holding is sold by. One
  // bought in a listed pool isn't added to through 0x (its pools now thinner than this budget's depth): its sales would
  // then go through 0x, which sells only what was bought there (the checks service), so none could be made. One bought
  // through 0x isn't added to in a pool opened since: that pool's depth was checked for this buy, not for selling the
  // whole holding, and a buy that failed would still have moved the holding's route off 0x.
  {
    const { rows: [open] } = await db.query(`SELECT route FROM dex_budget_positions WHERE chain = $1 AND owner = $2 AND token = $3 AND state = 'open'`, [chain, b.owner, m.token]);
    if (open && zx.isZeroEx(route) && !zx.isZeroEx(open.route)) return { budget: b.id, skipped: 'the user holds this coin bought in a listed pool, now thinner than the budget\'s depth: more through 0x couldn\'t be sold through 0x' };
    if (open && !zx.isZeroEx(route) && zx.isZeroEx(open.route)) return { budget: b.id, skipped: 'the user holds this coin bought through 0x: it\'s added to only through 0x, so the whole holding is sold the way it was bought' };
  }
  // Through 0x the checks service asks 0x for the trade itself (the amount less the fee, the coins to the user's hold)
  // and returns the calldata it signed: the simulation uses that one, and the buy the one signed with its least out
  // (a fresh quote). Its least out is within the budget's price impact of DexScreener's price and within
  // CHECKS_ZEROEX_PRICE_GAP_BPS of the checks service's fresh quote, so it allows half of the smaller of those for the
  // price moving.
  // In a pool, the same within CHECKS_POOL_PRICE_GAP_BPS of the checks service's own 0x quote (CK2-1).
  const slippageBps = zx.isZeroEx(route) ? Math.min(env.sniperSlippageBps, Math.floor(Number(b.max_impact_bps) / 2), Math.floor(env.checksZeroExGapBps / 2))
    : Math.min(env.sniperSlippageBps, Math.floor(env.checksPoolGapBps / 2));
  const req = { chain, budgetId: id.toString(), token: m.token, route, side: 'buy', amount: amount.toString() };
  const s0 = await checked({ ...req, simulate: true });
  if (s0.refused) return { budget: b.id, skipped: s0.refused };
  const sim = await simulateBuy(chain, contract, exec.address, tx.buyData(id, m.token, route, amount, tx.MAX_UINT, s0.deadline, s0.signature, s0.swapData));
  if (sim.delivered === undefined) return { budget: b.id, skipped: `the contract refuses it: ${sim.error}` };
  if (sim.delivered === 0n || amount * supply > BigInt(ob.maxMcap) * sim.delivered) return { budget: b.id, skipped: 'its market cap is above the budget\'s ceiling' };
  // Not much over what the copied wallet paid (the budget's own setting): a copy that pays far more isn't a copy.
  if (m.usdPerCoin && usd) {
    const ours = whole(amount, q.decimals) * usd / whole(sim.delivered, decimals);
    const over = (ours / m.usdPerCoin - 1) * 100;
    if (over > Number(b.max_slip_pct)) return { budget: b.id, skipped: `it would pay ${over.toFixed(1)}% over the copied wallet's price (the budget allows ${Number(b.max_slip_pct)}%)` };
  }
  let minOut = sim.delivered * BigInt(10_000 - slippageBps) / 10_000n;
  if (minOut <= 0n) minOut = 1n;
  const c = await checked({ ...req, minOut: minOut.toString() });
  if (c.refused) return { budget: b.id, skipped: c.refused };
  const swapData = c.swapData;
  // A copy's deadline, once everything for this buy is ready: past it, this buy and the rest aren't made.
  if (await pastDeadline(m.notAfter)) return { budget: b.id, skipped: PAST_DEADLINE, late: true };
  // Its position, opened (or reopened) only once the buy is signed and still in time (send() calls this).
  // A sale by the wallet it copies, in the copied buy's block or later (while this one was prepared, say, before the
  // position was there to take it), is kept: the position opens, or stays, with it requested. An open position's request
  // from an earlier sale is dropped only if that same wallet bought again (another wallet's sale stays requested). One
  // recorded while this commits: soldWhileRecorded, and missedSales on every pass after.
  let positionId = null;
  const openPosition = async (q = db) => (positionId = (await q.query(
    `INSERT INTO dex_budget_positions (budget_id, account_id, chain, owner, token, symbol, decimals, route, pool, quote, copy_wallet, sell_requested, copied_tx, copied_block)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, CASE WHEN ${SOLD_SINCE_SQL('$3', '$11', '$5', '$13::text')} THEN $12::text END, $13::text, ${BUY_BLOCK_SQL('$3', '$11', '$5', '$13::text')})
     ON CONFLICT (chain, owner, token) DO UPDATE SET budget_id = EXCLUDED.budget_id, route = EXCLUDED.route, pool = EXCLUDED.pool, copy_wallet = EXCLUDED.copy_wallet, copied_tx = EXCLUDED.copied_tx, copied_block = EXCLUDED.copied_block, quote = EXCLUDED.quote,
       state = 'open', opened_at = CASE WHEN dex_budget_positions.state = 'open' THEN dex_budget_positions.opened_at ELSE now() END,
       cost = CASE WHEN dex_budget_positions.state = 'open' THEN dex_budget_positions.cost ELSE 0 END,
       amount = CASE WHEN dex_budget_positions.state = 'open' THEN dex_budget_positions.amount ELSE 0 END,
       exit_reason = NULL, last_error = NULL, closed_at = NULL,
       sell_requested = CASE WHEN EXCLUDED.sell_requested IS NOT NULL OR dex_budget_positions.state <> 'open'
         OR dex_budget_positions.copy_wallet IS NOT DISTINCT FROM EXCLUDED.copy_wallet THEN EXCLUDED.sell_requested ELSE dex_budget_positions.sell_requested END,
       next_attempt_at = CASE WHEN EXCLUDED.sell_requested IS NULL THEN dex_budget_positions.next_attempt_at END RETURNING id`,
    [b.id, b.account_id, chain, b.owner, m.token, m.symbol || null, decimals, JSON.stringify(route), m.route.pool || null, b.quote, m.copyWallet || null,
      `the wallet it copied (${short(m.copyWallet || '')}) sold`, m.copiedTx || null])).rows[0].id);
  const hash = await send(chain, contract, exec, tx.buyData(id, m.token, route, amount, minOut, c.deadline, c.signature, swapData),
    { budget_id: b.id, openPosition, side: 'buy', token: m.token, route, amount_in: amount, min_out: minOut, reason: 'copy', notAfter: m.notAfter });
  // Past the deadline once signed: neither its position nor the trade recorded, nor sent. (Or recorded, and past it once
  // every private relay refused it: marked failed, not sent.)
  if (hash === null) return { budget: b.id, skipped: PAST_DEADLINE, late: true };
  await soldWhileRecorded(positionId, m.copiedTx).catch(err => logger.warn('dex budgets: a sale during the copy wasn\'t checked', { chain, token: m.token, error: err.message }));
  return { budget: b.id, sent: true, hash, amount: amount.toString() };
}

/* ── Copy buys ── */

/** The Wallet Tracker: a followed wallet bought `token`. A signal when someone copies it with a DEX budget. Never throws. */
// notAfter (seconds since 1970): the buy's own deadline (its block's time plus the tracker's MAX_BEHIND_S). The signal
// is created only if the database's clock is still before it when the row is written, after every wait above.
async function onFollowedBuy(chain, d, { notAfter = null } = {}) {
  if (!env.dexBudgetsEnabled || !env.databaseUrl || !CHAINS[chain]) return null;
  try {
    const { rows: [any] } = await db.query(
      `SELECT 1 FROM followed_wallets f JOIN dex_budgets b ON b.account_id = f.account_id AND b.state = 'open' AND b.valid_until > now() AND b.chain = $2
        WHERE f.address = $1 AND f.auto_copy LIMIT 1`, [d.wallet, chain]);
    if (!any) return null;
    const receipt = await provider(chain).getTransactionReceipt(d.tx).catch(() => null);
    const pools = receipt ? tx.poolsIn(chain, receipt.logs) : null;
    const usdPerCoin = d.usd && d.amount_whole ? Number(d.usd) / Number(d.amount_whole) : null;
    const { rows: [sg] } = await db.query(
      `INSERT INTO dex_copy_signals (chain, wallet, token, tx_hash, pools, usd_per_coin, not_after)
       SELECT $1::text, $2::text, $3::text, $4::text, $5::jsonb, $6::numeric, to_timestamp($7::float8)
        WHERE $7::float8 IS NULL OR extract(epoch FROM clock_timestamp()) <= $7::float8
       ON CONFLICT (chain, tx_hash, token) DO NOTHING RETURNING id`,
      [chain, d.wallet, d.token, d.tx, pools ? JSON.stringify(pools) : null, Number.isFinite(usdPerCoin) && usdPerCoin > 0 ? usdPerCoin : null, notAfter]);
    if (sg) await db.query('SELECT pg_notify($1, $2)', [COPY_CHANNEL, String(sg.id)]);
    return sg ? Number(sg.id) : null;
  } catch (err) {
    logger.warn('dex budgets: a followed wallet\'s buy wasn\'t taken', { chain, wallet: d.wallet, token: d.token, error: err.message });
    return null;
  }
}

/** A followed wallet sold `token`: the positions that copied it sell now (by their floor, like every sale). */
async function copySellSignal(chain, wallet, token) {
  if (!env.databaseUrl) return 0;
  const { rowCount } = await db.query(
    `UPDATE dex_budget_positions SET sell_requested = $4, next_attempt_at = NULL WHERE chain = $1 AND copy_wallet = $2 AND token = $3 AND state = 'open' AND sell_requested IS NULL`,
    [chain, wallet, token, `the wallet it copied (${short(wallet)}) sold`]);
  if (rowCount) await db.query('SELECT pg_notify($1, $2)', [EXIT_CHANNEL, token]).catch(() => {});
  return rowCount;
}

const NOT_COPYING = 'Its owner stopped copying this wallet automatically, or the budget ended, before the buy.';
/**
 * Whether the budget's owner still copies `wallet` automatically and the budget is still open, read just before its
 * buy: the followers are read while the coin's checks run, and the user may switch copying off meanwhile (#205 review).
 */
async function stillCopying(budgetId, wallet) {
  const { rows } = await db.query(
    `SELECT 1 FROM dex_budgets b JOIN followed_wallets f ON f.account_id = b.account_id AND f.address = $2 AND f.auto_copy
      WHERE b.id = $1 AND b.state = 'open' AND b.valid_until > now()`, [budgetId, wallet]);
  return rows.length > 0;
}

/** One copy signal: the coin checked, the pool found per quote asset, then bought for every follower's budget. */
async function fireCopy(id) {
  const cfg = config();
  if (cfg.off) return { skipped: cfg.off };
  const { rows: [sg] } = await db.query(`UPDATE dex_copy_signals SET fired_at = now() WHERE id = $1 AND state = 'pending' AND fired_at IS NULL RETURNING *, clock_timestamp() > not_after AS late`, [id]);
  if (!sg) return { skipped: 'not a pending signal, or already taken' };
  const skip = async (reason, checks = null) => {
    await db.query(`UPDATE dex_copy_signals SET state = 'skipped', reason = $2, checks = $3 WHERE id = $1`, [id, reason, checks ? JSON.stringify(checks) : null]);
    return { skipped: reason };
  };
  const chain = sg.chain;
  if (!cfg.contracts[chain]) return skip(`Copy budgets in DEX pools aren't open on ${CHAINS[chain]?.label || chain}.`);
  if (Date.now() - new Date(sg.created_at).getTime() > COPY_MAX_AGE_S * 1000) return skip(`It was over ${COPY_MAX_AGE_S / 60} minutes old: a late copy isn't a copy.`);
  if (sg.late) return skip(PAST_DEADLINE);
  if (await require('../admin/stops').isStopped('auto_trading')) return skip('Automatic trading is stopped (RektBull\'s emergency stop).');
  if (await require('../admin/services').isPaused('sniper')) return skip('Automatic buys are paused by RektBull.');
  const contract = cfg.contracts[chain];
  const check = await contractCheck(chain, contract);
  if (!check.ok) return skip(check.why);
  // The checks service signs every buy: it starts its own checks of the coin now, while these run (checks/ahead.js).
  require('../checks/ahead').hint([{ chain, coin: sg.token }], { signal: true });
  const ccP = require('../checks/service').coinChecks(chain, sg.token).catch(err => ({ passed: false, checks: [], reason: `The checks couldn't run: ${err.message}` }));
  // Read while the checks run (nothing is bought before they pass): the followers' budgets, the coin's symbol, and its
  // pools for each quote asset those budgets spend (reading the routes, and finding a v4 pool with an unusual tick
  // spacing, take time; the contract checks each pool's depth and the price impact itself when it buys).
  const budgetsP = db.query(
    `SELECT b.* FROM followed_wallets f JOIN dex_budgets b ON b.account_id = f.account_id AND b.state = 'open' AND b.valid_until > now()
      WHERE f.address = $1 AND f.auto_copy AND b.chain = $2 AND b.contract = $3 ORDER BY b.confirmed_at LIMIT $4`, [sg.wallet, chain, contract, BUYS_PER_SIGNAL]).then(r => r.rows);
  const foundP = budgetsP.then(async bs => {
    const found = {};
    for (const q of new Set(bs.map(b => b.quote))) {
      found[q] = await poolsFor(chain, contract, sg.token, q, sg.pools).catch(err => ({ none: `its pools couldn't be read (${err.message})` }));
    }
    return found;
  });
  foundP.catch(() => {}); // awaited below when the checks pass
  const symbolP = require('../checks/ahead').symbolOf(chain, sg.token, () => read(chain, sg.token, ERC20, 'symbol'));
  const cc = await ccP;
  if (!cc.passed) return skip(cc.reason, cc.checks);
  let budgets = await budgetsP;
  if (!budgets.length) return skip('No copy budget in DEX pools follows this wallet.', cc.checks);
  // A launchpad coin a user's copy budget in the Meme Budgets contract buys (memeBudgets.js) isn't bought twice.
  const memeCfg = ['bsc', 'base'].includes(chain) ? require('./memeBudgets').config() : { off: true };
  if (!memeCfg.off && memeCfg.contracts[chain]) {
    const market = await require('./memeBudgets').marketOf(chain, sg.token).catch(() => ({ none: true }));
    if (!market.none) {
      const { rows: meme } = await db.query(`SELECT DISTINCT account_id FROM meme_budgets WHERE chain = $1 AND kind = 'copy' AND quote = $2 AND state = 'open' AND valid_until > now()`, [chain, market.quote.address]);
      const has = new Set(meme.map(r => String(r.account_id)));
      budgets = budgets.filter(b => !has.has(String(b.account_id)));
      if (!budgets.length) return skip('Every follower copying it buys it with their launchpad copy budget instead.', cc.checks);
    }
  }
  const symbol = await symbolP;
  const exec = await executor(chain);
  if (exec.address !== cfg.executor) throw new Error('the executor key isn\'t the one budgets name');
  // The pool for each quote asset, found before the sender's lock (every budget's buys and exits wait on it).
  const found = await foundP;
  // Each budget's own: the pools at least its depth (ZX-3: a thinner pool doesn't keep it from 0x).
  const routes = Object.fromEntries(budgets.map(b => [b.id, pick(chain, b.quote, found[b.quote], b.min_liquidity)]));
  if (await pastDeadline(sg.not_after)) return skip(PAST_DEADLINE, cc.checks);
  if (await soldSince(chain, sg.wallet, sg.token, sg.tx_hash)) return skip(SOLD_SINCE, cc.checks);
  const results = await withSender(async () => {
    const out = [];
    for (const b of budgets) {
      // Again before each budget's buy: the wallet may have sold while the sender's lock was awaited or earlier buys sent.
      if (await soldSince(chain, sg.wallet, sg.token, sg.tx_hash)) { out.push({ budget: b.id, skipped: SOLD_SINCE }); break; }
      if (!(await stillCopying(b.id, sg.wallet))) { out.push({ budget: b.id, skipped: NOT_COPYING }); continue; }
      const rt = routes[b.id];
      if (rt.none) { out.push({ budget: b.id, skipped: `No pool to buy in: ${rt.none}.` }); continue; }
      out.push(await buyInto(b, { token: sg.token, symbol, route: rt.route, usdPerCoin: sg.usd_per_coin ? Number(sg.usd_per_coin) : null, copyWallet: sg.wallet, copiedTx: sg.tx_hash, notAfter: sg.not_after }, contract, exec).catch(err => {
        logger.error('dex budgets: a buy failed', { budget: b.id, token: sg.token, error: err.message });
        return { budget: b.id, error: err.message };
      }));
      if (out.at(-1).late) break;
    }
    return out;
  }) || [{ skipped: 'another sender held the lock: the next pass buys' }];
  const sent = results.filter(x => x.sent).length;
  const used = Object.values(routes).find(x => x.route)?.route;
  const how = zx.isZeroEx(used || {}) ? `: ${Object.values(routes).find(x => x.zeroEx)?.why || 'no pool of it on the venues the contract has'}, so through 0x (AllowanceHolder and the Settler 0x's registry names, by the checks service's own quote)`
    : Object.values(routes).some(x => x.matched) ? ', the pool the wallet bought in' : ', the deepest (the wallet bought elsewhere)';
  const checks = [...cc.checks, ...(used ? [{ check: 'pool', ok: true, detail: `${tx.venueName(chain, used)}${how}`, source: `${CHAINS[chain].label} RPC (the venues' factories, through the contract)` }] : [])];
  await db.query(`UPDATE dex_copy_signals SET state = $2, checks = $3, reason = $4 WHERE id = $1`, [id, sent ? 'bought' : 'skipped', JSON.stringify(checks), sent ? null : (results[0]?.skipped || results[0]?.error || 'no budget could buy it')]);
  return { sent, results };
}

/* ── Exits ── */

async function exitReason(p, valueNet) {
  const cost = BigInt(p.cost);
  if (cost <= 0n) return null;
  if (p.sell_requested) return { reason: 'copy_sell', text: p.sell_requested };
  if (valueNet === null) return null;
  if (valueNet * 100n >= cost * BigInt(Math.round(Number(p.take_profit_x) * 100))) return { reason: 'take_profit', text: `its value reached ${Number(p.take_profit_x)}× what it cost` };
  const rulePct = p.max_loss_bps / 100;
  const stopPct = p.stop_loss_pct !== null && p.stop_loss_pct !== undefined ? Math.min(Number(p.stop_loss_pct), rulePct) : (rulePct >= 100 ? DEFAULTS.max_loss_pct : Math.max(1, rulePct - STOP_MARGIN_PCT));
  if (valueNet * 10000n <= cost * BigInt(Math.round((100 - stopPct) * 100))) return { reason: 'stop_loss', text: `its value fell ${stopPct}% below what it cost` };
  if (p.max_hold_hours && Date.now() - new Date(p.opened_at).getTime() > Number(p.max_hold_hours) * 3600_000) return { reason: 'time', text: `it was held ${Number(p.max_hold_hours)} hours` };
  return null;
}

/** What a position is worth now, in the quote asset less the 1% fee, from DexScreener's price (kept a minute); null when unknown. */
async function valueOf(p, amount) {
  const q = quoteBy(p.chain, p.quote);
  const got = await cached(`dex:budgets:price:${p.chain}:${p.token}`, 60, () => require('../providers/dexscreener').pairs(p.chain, [p.token])).catch(() => ({}));
  const price = got?.[p.token]?.price_usd;
  const usd = await quoteUsd(q);
  if (!(price > 0) || !(usd > 0)) return null;
  const v = whole(amount, p.decimals) * price / usd * 0.99;
  return units(v, q.decimals);
}

/** Open positions valued, and sold when their exit settings say so: the checker's signature, the contract's own price, the floor. Never blocked by a pause. */
async function exits(cfg) {
  const { rows } = await db.query(
    `SELECT p.*, b.take_profit_x, b.max_hold_hours, b.stop_loss_pct, b.max_loss_bps, b.contract, b.budget_id AS onchain_budget FROM dex_budget_positions p JOIN dex_budgets b ON b.id = p.budget_id
      WHERE p.state = 'open' AND CAST(p.amount AS NUMERIC) > 0 AND (p.next_attempt_at IS NULL OR p.next_attempt_at <= now())
        AND NOT EXISTS (SELECT 1 FROM dex_budget_trades t WHERE t.position_id = p.id AND t.state = 'sent')
        AND b.contract = ($2::jsonb ->> p.chain)
      ORDER BY p.opened_at LIMIT $1`, [EXITS_PER_TICK, JSON.stringify(cfg.contracts)]); // only this deployment's: others can't fill the batch
  let sold = 0;
  // Shown on the user's budget screen: never a URL (an RPC provider's carries its key, CK2-8).
  const later = (p, why, wait = '1 minute') => db.query(`UPDATE dex_budget_positions SET last_error = $2, next_attempt_at = now() + $3::interval WHERE id = $1`, [p.id, scrubUrls(why).slice(0, 500), wait]);
  for (const p of rows) {
    try {
      if (cfg.contracts[p.chain] !== p.contract) continue;
      const onchain = await read(p.chain, p.contract, B, 'positions', [p.owner, p.token]);
      const amount = BigInt(onchain.amount);
      if (amount === 0n) continue;
      if (Number(onchain.sellUntil) * 1000 < Date.now()) { await later(p, 'its selling time has ended (30 days after its budget): RektBull can\'t sell it any more; withdraw the coins on the Launches page', '1 day'); continue; }
      const estimate = await valueOf(p, amount);
      if (estimate !== null) await db.query('UPDATE dex_budget_positions SET last_value = $2 WHERE id = $1', [p.id, estimate.toString()]);
      const why = await exitReason({ ...p, cost: onchain.cost.toString() }, estimate);
      if (!why) { if (estimate === null) await later(p, 'its price couldn\'t be read (DexScreener) to value it'); continue; }
      const exec = await executor(p.chain);
      if (exec.address !== cfg.executor) throw new Error('the executor key isn\'t the one budgets name');
      const route = routeOnly(p.route);
      // Through 0x the checks service quotes exactly these coins itself (the proceeds to the contract, which pays the owner
      // after the fee) and returns the calldata it signed.
      const req = { chain: p.chain, budgetId: onchain.budgetId.toString(), token: p.token, route, side: 'sell', owner: p.owner, amount: amount.toString() };
      const s0 = await checked({ ...req, simulate: true });
      if (s0.refused) { await later(p, `a sale wasn't signed: ${s0.refused}`); continue; }
      const sim = await simulateSale(p.chain, p.contract, exec.address, tx.sellData(p.owner, p.token, route, amount, tx.MAX_UINT, s0.deadline, s0.signature, s0.swapData));
      if (sim.delivered === undefined) { await later(p, `a sale is refused by the contract: ${sim.error}`); continue; }
      const floor = tx.floorOf({ cost: onchain.cost, amount: onchain.amount, maxLossBps: onchain.maxLossBps }, amount);
      const q = quoteBy(p.chain, p.quote);
      if (sim.floor !== undefined || sim.delivered < floor) {
        await later(p, `below the exit rule's floor: ${fmt(whole(sim.delivered, q.decimals))} ${q.symbol} now, ${fmt(whole(floor, q.decimals))} ${q.symbol} needed`);
        await alertPosition(p, 'below_floor', `it can't sell below your exit rule (${p.max_loss_bps / 100}%)`, `RektBull would sell ${p.symbol || short(p.token)} (${why.text}), but it would bring ${fmt(whole(sim.delivered, q.decimals))} ${q.symbol}, under your budget's floor of ${fmt(whole(floor, q.decimals))} ${q.symbol}, which no sale can go below. RektBull keeps trying while it can't; you can also withdraw the coins to your wallet on the Launches page.`);
        continue;
      }
      // Within half the checks service's gap from its own fresh quote: 0x's calldata through 0x, 0x's price in a pool.
      const slip = Math.min(env.sniperSlippageBps, Math.floor((zx.isZeroEx(route) ? env.checksZeroExGapBps : env.checksPoolGapBps) / 2));
      const slipped = sim.delivered * BigInt(10_000 - slip) / 10_000n;
      let minOut = slipped > floor ? slipped : floor;
      if (minOut <= 0n) minOut = 1n;
      const c = await checked({ ...req, minOut: minOut.toString() });
      if (c.refused) { await later(p, `a sale wasn't signed: ${c.refused}`); continue; }
      // Claimed for this pass, or left: another pass (the tick's and the listener's run at once) that claimed it first
      // sends its sale, so one position sends one sale (trade service second audit, TS-3).
      const claimed = await db.query(`UPDATE dex_budget_positions SET exit_reason = $2, last_error = NULL, last_value = $3, next_attempt_at = now() + interval '30 seconds' WHERE id = $1 AND state = 'open' AND (next_attempt_at IS NULL OR next_attempt_at <= now())`, [p.id, why.reason, sim.delivered.toString()]);
      if (!claimed.rowCount) continue;
      const hash = await withSender(() => send(p.chain, p.contract, exec, tx.sellData(p.owner, p.token, route, amount, minOut, c.deadline, c.signature, c.swapData),
        { budget_id: p.budget_id, position_id: p.id, side: 'sell', token: p.token, route, amount_in: amount, min_out: minOut, reason: why.reason }));
      if (hash) sold++;
    } catch (err) {
      logger.error('dex budgets: an exit failed', { position: p.id, error: err.message });
      await later(p, `RektBull's budget service: ${err.message}`);
    }
  }
  return sold;
}

/* ── Confirming and reconciling ── */

/**
 * A privately sent trade that mustn't be sent again (a buy under the stop or past its deadline), or that wasn't seen in
 * 30 minutes, but that a relay may still hold: a no-op at its nonce (privateSend.noOpFor), signed once and recorded
 * before it's sent, then sent the usual way at each pass (the RPC may be down). Whichever of the two lands uses the
 * nonce, so the executor's later trades aren't held behind it. It moves nothing. False if there can never be one (the
 * trade was signed by another executor account); null if it couldn't be signed this time (KMS or the signature log
 * didn't answer), so the caller keeps the trade and it's tried again at each pass (noop_due).
 */
async function noOp(t) {
  const p = provider(t.chain);
  let raw = t.noop_raw;
  if (!raw) {
    let n;
    try { n = await privateSend.noOpFor(t.raw_tx, await executor(t.chain), p, `dex_budget:noop:${t.id}`); } catch (err) {
      if (err.noNoOp) { logger.warn('budgets: no no-op for a held trade', { tx: t.tx_hash, error: err.message }); return false; }
      // KMS, the executor's address or the signature log didn't answer this time: tried again at the next pass.
      // The decision is kept (noop_due), so the next pass tries again whatever else has changed.
      logger.warn('budgets: a no-op for a held trade couldn\'t be signed; trying again', { tx: t.tx_hash, error: err.message });
      await db.query(`UPDATE dex_budget_trades SET noop_due = true WHERE id = $1 AND state = 'sent'`, [t.id]);
      return null;
    }
    if (!(await db.query(`UPDATE dex_budget_trades SET noop_tx = $2, noop_raw = $3, noop_at = now() WHERE id = $1 AND state = 'sent' AND noop_tx IS NULL`, [t.id, n.hash, n.raw])).rowCount) return true;
    raw = n.raw;
  } else if (!t.noop_at || Date.now() - new Date(t.noop_at).getTime() > privateSend.NOOP_REPRICE_MS) raw = (await reprice(t, p)) || raw;
  await p.broadcastTransaction(raw).catch(err => {
    if (!alreadyOut(err)) logger.warn('budgets: a no-op in a held trade\'s place wasn\'t sent; trying again', { tx: t.tx_hash, error: (err.shortMessage || err.message || String(err)).slice(0, 200) });
  });
  return true;
}

/**
 * A no-op that hasn't been mined in NOOP_REPRICE_MS (the caller read neither it nor the trade landed): re-signed at the
 * same nonce with a higher fee (OPEN_ITEMS 13), never above the chain's ceiling (privateSend.noOpCeiling), and recorded
 * before it's sent, the one it replaces kept in noop_prev (either can still land, and either uses the nonce). Its raw,
 * or null to send the current one again: it can't be raised under the ceiling (the owners are told: noOpStuck), or
 * couldn't be signed this time. Either way tried again NOOP_REPRICE_MS on, not every pass.
 */
async function reprice(t, p) {
  const later = () => db.query(`UPDATE dex_budget_trades SET noop_at = now() WHERE id = $1 AND noop_tx = $2`, [t.id, t.noop_tx]);
  const ceiling = privateSend.noOpCeiling(t.chain);
  let n;
  try {
    n = await privateSend.noOpFor(t.raw_tx, await executor(t.chain), p, `dex_budget:noop:${t.id}:${(t.noop_prev || []).length + 1}`, { over: t.noop_raw, ceiling });
  } catch (err) {
    await later();
    if (err.atCeiling) {
      await privateSend.noOpStuck({ chain: t.chain, label: `dex_budget ${t.id}`, signer: privateSend.signerOf(t.raw_tx), nonce: t.nonce, ceiling, error: err.message })
        .catch(e => logger.warn('dex budgets: the owners weren\'t told of a stuck no-op', { tx: t.noop_tx, error: e.message }));
    } else logger.warn('dex budgets: a no-op couldn\'t be re-signed at a higher fee; sending it again as it is', { tx: t.noop_tx, error: err.message });
    return null;
  }
  const { rowCount } = await db.query(
    `UPDATE dex_budget_trades SET noop_prev = array_append(noop_prev, noop_tx), noop_tx = $3, noop_raw = $4, noop_at = now()
      WHERE id = $1 AND state = 'sent' AND noop_tx = $2`, [t.id, t.noop_tx, n.hash, n.raw]);
  if (!rowCount) return null;
  logger.warn('dex budgets: a no-op wasn\'t mined; re-signed at a higher fee', { tx: t.tx_hash, was: t.noop_tx, now: n.hash });
  return n.raw;
}

async function confirmTrades() {
  // Up to 100 per chain, so a chain whose RPC can't be reached (its trades kept as sent) never holds up another's.
  const { rows } = await db.query(
    `SELECT * FROM (SELECT t.*, b.contract, b.owner, b.account_id, b.quote, row_number() OVER (PARTITION BY t.chain ORDER BY t.id) AS chain_rank
       FROM dex_budget_trades t JOIN dex_budgets b ON b.id = t.budget_id WHERE t.state = 'sent') s WHERE chain_rank <= 100 ORDER BY id`);
  // A retry the usual way is a new send: no buy is sent again under RektBull's emergency stop, nor a copy past its own
  // deadline (not_after, as its sender keeps to); sales, like every exit, are. Such a buy gets a no-op at its nonce
  // instead (noOp below), so it doesn't hold up the executor's later trades, exits included.
  // Read at each send, not once per pass: the stop may come on while a pass waits on the chain's receipts. The first
  // send the usual way is a new send too (the relays may never have taken it), so it keeps to the same rule.
  const maySend = async t => t.side !== 'buy' || !((t.not_after && Date.now() > new Date(t.not_after).getTime()) || await require('../admin/stops').isStopped('auto_trading'));
  const down = new Set();
  for (const t of rows) {
    if (down.has(t.chain)) continue;
    const failed = error => db.query(`UPDATE dex_budget_trades SET state = 'failed', error = $2 WHERE id = $1`, [t.id, String(error).slice(0, 500)]);
    // A receipt that couldn't be read (the RPC unreachable, or any error in its place) decides nothing this pass: not
    // landed, not unseen; nor do the chain's other trades, which wait for the next pass.
    const receipt = await provider(t.chain).getTransactionReceipt(t.tx_hash).catch(() => undefined);
    if (receipt === undefined) { down.add(t.chain); continue; }
    if (!receipt) {
      // The no-op sent at its nonce in its place has landed: it can't.
      // Any of its no-ops: one re-signed at a higher fee replaces the last, but the last may still be the one mined.
      if (t.noop_tx) {
        let nr = null;
        for (const h of [t.noop_tx, ...(t.noop_prev || [])]) {
          nr = await provider(t.chain).getTransactionReceipt(h).catch(() => undefined);
          if (nr !== null) break;
        }
        if (nr === undefined) { down.add(t.chain); continue; }
        if (nr) {
          await failed('it didn\'t land: a no-op used its place, so the executor\'s later trades aren\'t held behind it');
          if (t.position_id) await syncPosition(t.position_id).catch(err => logger.warn('dex budgets: a position wasn\'t read back', { position: t.position_id, error: err.message }));
          continue;
        }
      }
      const age = Date.now() - new Date(t.created_at).getTime();
      // Sent the usual way once after the grace period (however late the pass), and again only after an attempt that
      // couldn't reach the RPC, while it's under 30 minutes old. public_at is never cleared: it records that it may
      // have been sent the usual way, which its sender reads before marking a buy not sent.
      // Followed this way: sent privately, or sent the usual way (public_at, marked before that send).
      const tracked = t.raw_tx && (t.sent_via === 'private' || !!t.public_at);
      const due = tracked && age > privateSend.graceMs(t.chain, t.sent_via) && (!t.public_at || (t.public_retry && age < NOT_SEEN_MS));
      if (tracked && (t.noop_tx || t.noop_due)) {
        // A no-op is decided in its place: signed (if it couldn't be yet) and sent again each pass until it or the
        // trade lands (above). After 2 hours, it's failed only once the account's mined count is past its nonce; until
        // then the no-op is kept, and signed if it still couldn't be (KMS down all that time), so its nonce is never
        // left a gap that later trades, exits included, wait behind. Failed at once only if there can never be a no-op
        // (another executor signed it: not this account's nonce).
        if (age < NOOP_GIVE_UP_MS) { if (await noOp(t) === false) await failed('it wasn\'t seen onchain within 30 minutes'); }
        else {
          const used = await provider(t.chain).getTransactionCount(privateSend.signerOf(t.raw_tx), 'latest')
            .then(n => Number(n) > Number(t.nonce), () => undefined); // any error: decides nothing this pass
          if (used === undefined) { down.add(t.chain); continue; }
          if (!used) { if (await noOp(t) === false) await failed('it wasn\'t seen onchain within 30 minutes'); }
          else {
            // The trade may have landed between the two reads: read again, and leave it to the next pass if it did.
            const again = await provider(t.chain).getTransactionReceipt(t.tx_hash).catch(() => undefined);
            if (again === null) await failed('it wasn\'t seen onchain within 30 minutes');
          }
        }
      } else if (due && !(await maySend(t))) {
        // Held (the stop, its deadline): a no-op in its place; if there can never be one (another executor signed it), failed.
        if (await noOp(t) === false) await failed('it wasn\'t sent the usual way (RektBull\'s emergency stop, or its deadline), and no no-op can be signed in its place');
      }
      else if (due) {
        // Claimed only while still sent and not yet broadcast (or due a retry): a buy its sender has just marked not sent
        // isn't, nor one with a no-op decided in its place since this pass read it (its sender, refused after a relay
        // that didn't answer plainly). public_retry stays set until the attempt's outcome is recorded, so one cut short
        // (the worker stopped mid-send) is tried again at the next pass rather than taken as sent.
        if (!(await db.query(`UPDATE dex_budget_trades SET public_at = now(), public_retry = true WHERE id = $1 AND state = 'sent' AND (public_at IS NULL OR public_retry) AND noop_tx IS NULL AND NOT noop_due`, [t.id])).rowCount) continue;
        const done = () => db.query(`UPDATE dex_budget_trades SET public_retry = false WHERE id = $1`, [t.id]);
        await provider(t.chain).broadcastTransaction(t.raw_tx).then(done, async err => {
          const m = err.shortMessage || err.message || String(err);
          if (alreadyOut(err)) return done();
          // The RPC couldn't be reached: that says nothing about the trade (the relay may have landed it). Kept as sent,
          // and sent the usual way again at the next pass while it's under 30 minutes old; after that, the 30-minute check
          // settles it as before.
          if (privateSend.unreachable(err)) {
            if (age >= NOT_SEEN_MS) await done();
            return logger.warn('budgets: the usual way couldn\'t be reached for a privately sent trade; trying again', { tx: t.tx_hash, error: m });
          }
          // Refused: it can't land from here, but a relay may still hold it, and the executor's later trades (exits
          // included) may already be signed above its nonce. A no-op at its nonce in its place, failed once that lands;
          // failed now only if there can never be one.
          // The outcome is recorded before the retry mark is cleared, so an interruption in between leaves it to be tried
          // again, not taken as sent.
          if (await noOp(t) === false) await failed(`it didn't land privately and the usual way refused it: ${m}`);
          await done();
        });
      } else if (age > NOT_SEEN_MS) {
        // Not seen in 30 minutes. One sent privately may still be held by a relay, and the executor may have signed later
        // trades since, at later nonces: a no-op at its nonce (each pass) rather than a gap they'd wait behind, failed
        // once that lands (above); if there can never be one, failed as it is. One that couldn't be signed this time
        // (KMS down) keeps the trade for the next pass: failing it would leave its nonce a gap. One not followed this
        // way (recorded, never marked as sent) is failed: nextNonce doesn't count it.
        const n = tracked ? await noOp(t) : false;
        if (n === false) await failed('it wasn\'t seen onchain within 30 minutes');
      }
      continue;
    }
    if (receipt.status !== 1) { await failed('it reverted onchain'); if (t.position_id) await syncPosition(t.position_id); continue; }
    const ev = tx.events(receipt.logs, t.contract).find(e => e.name === (t.side === 'buy' ? 'BudgetBought' : 'BudgetSold') && String(e.args.owner).toLowerCase() === t.owner && String(e.args.token).toLowerCase() === t.token);
    await db.query(`UPDATE dex_budget_trades SET state = 'landed', result = $2 WHERE id = $1`, [t.id, ev ? JSON.stringify(tx.plain(Object.fromEntries(Object.entries(ev.args.toObject())))) : null]);
    if (t.position_id) await syncPosition(t.position_id, t.side === 'sell' ? t.reason : null);
    if (ev && ev.args.fee > 0n) {
      const q = quoteBy(t.chain, t.quote);
      const usd = await quoteUsd(q);
      if (usd > 0) await require('../rewards/points').safeCredit({ accountId: t.account_id, source: 'budget_trade', ref: t.tx_hash, feeUsd: whole(ev.args.fee, q.decimals) * usd }).catch(err => logger.warn('dex budgets: a trade\'s Points rebate was not credited', { tx: t.tx_hash, error: err.message }));
    }
  }
}

/**
 * Whether a budget's buy of this coin is still on its way (#238 review): sent and not settled, and one that may be out,
 * as confirmTrades follows it (sent privately, which a relay may hold and confirmTrades sends the usual way after the
 * grace period, or marked as sent the usual way before that send). One recorded but never sent (no relay, and the
 * worker stopped before the usual send) holds no nonce and is never sent, so it doesn't keep a later copy out.
 */
async function buyOnItsWay(chain, owner, token) {
  const { rows } = await db.query(
    `SELECT 1 FROM dex_budget_trades t JOIN dex_budget_positions p ON p.id = t.position_id
     WHERE p.chain = $1 AND p.owner = $2 AND p.token = $3 AND t.side = 'buy' AND t.state = 'sent'
       AND t.raw_tx IS NOT NULL AND (t.sent_via = 'private' OR t.public_at IS NOT NULL) LIMIT 1`, [chain, owner, token]);
  return rows.length > 0;
}

async function syncPosition(id, soldFor = null) {
  const { rows: [p] } = await db.query('SELECT p.*, b.contract, b.budget_id AS onchain_budget FROM dex_budget_positions p JOIN dex_budgets b ON b.id = p.budget_id WHERE p.id = $1', [id]);
  if (!p) return;
  const pos = await read(p.chain, p.contract, B, 'positions', [p.owner, p.token]);
  if (BigInt(pos.budgetId) !== 0n && p.onchain_budget != null && BigInt(pos.budgetId) !== BigInt(p.onchain_budget)) {
    if (p.state === 'open') await db.query(`UPDATE dex_budget_positions SET state = 'withdrawn', exit_reason = COALESCE(exit_reason, 'ended'), closed_at = now() WHERE id = $1`, [id]);
    return;
  }
  if (BigInt(pos.budgetId) !== 0n && BigInt(pos.amount) > 0n) {
    await db.query(`UPDATE dex_budget_positions SET amount = $2, cost = $3, state = 'open' WHERE id = $1`, [id, pos.amount.toString(), pos.cost.toString()]);
  } else if (p.state === 'open' && BigInt(p.amount) === 0n) {
    // Never while a buy of it is still on its way (one recorded after the trade this read follows, under the sender's
    // lock): deleting it would unlink that buy's record, and its exits wouldn't follow the copied wallet once it landed
    // (#238 review). It's read back again once that buy is settled.
    await db.query(`DELETE FROM dex_budget_positions p WHERE p.id = $1 AND NOT EXISTS (SELECT 1 FROM dex_budget_trades t WHERE t.position_id = p.id AND t.state = 'sent')`, [id]);
  } else if (p.state === 'open') {
    await db.query(`UPDATE dex_budget_positions SET state = $2, exit_reason = COALESCE($3, exit_reason), closed_at = now() WHERE id = $1`, [id, soldFor ? 'closed' : 'withdrawn', soldFor]);
  }
}

async function reconcile() {
  await db.query(`DELETE FROM dex_budgets WHERE state = 'prepared' AND created_at < now() - interval '30 minutes'`);
  const { rows } = await db.query(`SELECT * FROM dex_budgets WHERE state = 'open' LIMIT 500`);
  for (const b of rows) {
    if (new Date(b.valid_until) < new Date()) { await db.query(`UPDATE dex_budgets SET state = 'expired', closed_at = now() WHERE id = $1`, [b.id]); continue; }
    const ob = await read(b.chain, b.contract, B, 'budgets', [BigInt(b.budget_id)]).catch(() => null);
    if (ob && String(ob.owner).toLowerCase() !== b.owner) await db.query(`UPDATE dex_budgets SET state = 'cancelled', closed_at = now() WHERE id = $1`, [b.id]);
  }
  const { rows: open } = await db.query(`SELECT id FROM dex_budget_positions p WHERE state = 'open' AND NOT EXISTS (SELECT 1 FROM dex_budget_trades t WHERE t.position_id = p.id AND t.state = 'sent') LIMIT 200`);
  for (const p of open) await syncPosition(p.id).catch(err => logger.warn('dex budgets: a position wasn\'t read back', { position: p.id, error: err.message }));
}

async function alertBudget(b, id, severity, title, text) {
  await require('../services/myAgents').raise(b.account_id, [{
    kind: 'meme_order', severity, wallet: b.owner, dedupe: `dex-budget:${b.id}:${id}:${new Date().toISOString().slice(0, 10)}`, title: `Copy budget in DEX pools on ${CHAINS[b.chain].label}: ${title}`.slice(0, 200),
    detail: { reasons: [{ text, source: 'RektBull\'s budget service' }], link: '/launches#dex-budgets' },
  }]).catch(err => logger.warn('dex budgets: alert not raised', { budget: b.id, error: err.message }));
}
async function alertPosition(p, id, title, text) {
  await require('../services/myAgents').raise(p.account_id, [{
    kind: 'meme_order', severity: 'high', wallet: p.owner, dedupe: `dex-budget:pos:${p.id}:${id}`, title: `Budget's ${p.symbol || short(p.token)}: ${title}`.slice(0, 200),
    detail: { reasons: [{ text, source: 'RektBull\'s budget service' }], token: { chain: p.chain, token: p.token }, link: '/launches#dex-budgets' },
  }]).catch(err => logger.warn('dex budgets: alert not raised', { position: p.id, error: err.message }));
}

/** The trade service's pass: budgets and positions read back, trades confirmed, exits (never stopped); then missed copies. */
async function tick() {
  const cfg = config();
  if (cfg.off || !env.databaseUrl) return { skipped: cfg.off || 'no database' };
  await reconcile();
  await confirmTrades();
  await missedSales().catch(err => logger.warn('dex budgets: missed sales not checked', { error: err.message }));
  const sold = await usage.protective(() => exits(cfg));
  if (await require('../admin/stops').isStopped('auto_trading')) return { sold, stopped: true };
  const { rows: copies } = await db.query(`SELECT id FROM dex_copy_signals WHERE state = 'pending' AND fired_at IS NULL ORDER BY id LIMIT 10`);
  for (const { id } of copies) await fireCopy(id).catch(err => logger.error('dex budgets: a copy failed', { signal: id, error: err.message }));
  return { sold, copies: copies.length };
}

let listener = null;
let exiting = null;
async function listen() {
  if (listener || config().off || !env.databaseUrl) return;
  const client = await db.getPool().connect();
  listener = client;
  client.on('notification', msg => {
    if (msg.channel === COPY_CHANNEL && /^\d+$/.test(msg.payload)) {
      fireCopy(Number(msg.payload)).catch(err => logger.error('dex budgets: a copy failed', { signal: msg.payload, error: err.message }));
    } else if (msg.channel === EXIT_CHANNEL && !exiting) {
      // Protective, as the tick's exits are: a sale's reads are never refused by a day's limit (CK2-9).
      exiting = usage.protective(() => exits(config())).catch(err => logger.error('dex budgets: exits failed', { error: err.message })).finally(() => { exiting = null; });
    }
  });
  client.on('error', err => { logger.warn('dex budgets: the listener\'s connection failed; the trade tick does what it missed', { error: err.message }); listener = null; client.release(err); setTimeout(() => listen().catch(() => {}), 5000).unref(); });
  await client.query(`LISTEN ${COPY_CHANNEL}; LISTEN ${EXIT_CHANNEL}`);
}
async function unlisten() {
  if (!listener) return;
  const c = listener;
  listener = null;
  await c.query('UNLISTEN *').catch(() => {});
  c.release();
}

/* ── The user's side (routes/dexBudgets.js) ── */

const num = (v, lo, hi, dflt, name) => {
  const n = v === undefined || v === null || v === '' ? dflt : Number(v);
  if (!Number.isFinite(n) || n < lo || n > hi) throw refuse(`${name} must be between ${lo} and ${hi}.`, 400);
  return n;
};

/** What the budget screen starts from, per chain and quote asset: Solana's defaults in dollars, in the quote asset. */
async function defaults(chain, quoteAddress = null) {
  if (!CHAINS[chain]) throw refuse('chain must be ethereum, arbitrum, base, bsc or robinhood.', 400);
  const q = quoteAddress ? quoteBy(chain, quoteAddress) : quotesOf(chain)[0];
  if (!q) throw refuse(`quote must be one of ${quotesOf(chain).map(x => x.symbol).join(', ')} on ${CHAINS[chain].label}.`, 400);
  const [solUsd, qUsd] = await Promise.all([require('../providers/prices').usdPrice('coingecko:solana').catch(() => null), quoteUsd(q)]);
  const inQ = sol => (solUsd && qUsd ? two(sol * solUsd / qUsd) : null);
  return {
    ...DEFAULTS, chain, quote: q.address, quote_symbol: q.symbol, quote_usd: qUsd,
    buy: inQ(SOL_DEFAULTS.buy_sol), day: inQ(SOL_DEFAULTS.day_sol), total: inQ(SOL_DEFAULTS.total_sol),
    min_pool: qUsd ? two(DEFAULTS.min_pool_usd / qUsd) : null, ceiling: null,
    note: 'The highest market cap a copied buy may pay: copies come at any stage of a coin, so set your own.',
    amounts_note: solUsd && qUsd ? `The same as Solana's defaults (${SOL_DEFAULTS.buy_sol} SOL a buy, ${SOL_DEFAULTS.day_sol} a day, ${SOL_DEFAULTS.total_sol} in all), in ${q.symbol} at today's prices.` : 'Prices couldn\'t be read just now: enter the amounts.',
  };
}

/** The worst case and what enforces what, in plain words (CLAUDE.md, the exception on DEX pools). */
function disclosure({ chain, symbol, total, day, buy, maxLossPct, minPool, maxImpactPct, maxSlipPct, usd }) {
  const d = n => (usd ? ` (about $${Math.round(n * usd).toLocaleString('en-US')})` : '');
  const venues = params.PARAMS[chain].venues.map(v => v.name).filter((n, i, a) => a.indexOf(n) === i).join(', ');
  return {
    worst_case: `The most you can lose is your budget: ${total} ${symbol}${d(total)} in all, at most ${day} ${symbol}${d(day)} in any 24 hours, ${buy} ${symbol} a buy. ${RISK_LINE}`,
    dex: 'Anyone can open a pool for any coin at any price on a DEX. Someone with both of RektBull\'s keys (the executor\'s and the checks service\'s) could spend your budget, within its limits, in pools they set up, and sell your coins at your floor. The most you can lose is still your budget.' +
      ` With only one of those keys, a trade in a pool can't be more than ${env.checksPoolGapBps / 100}% off the market: the checks service signs a pool trade only within ${env.checksPoolGapBps / 100}% of the best price 0x finds for it across the chain's pools.`,
    checks_rule: `Automatic copies only buy coins that passed RektBull's checks (the token check, and the bundle and insider check), run the moment the wallet you follow buys, and only at most ${maxSlipPct}% over what that wallet paid. Which coins pass, which wallets are copied and when to sell are RektBull's service, not the contract. A copy also sells when that wallet sells.`,
    contract: `The contract (RektBull's DEX Budgets) enforces your limits even if RektBull were hacked: the amounts, the market-cap ceiling, only pools the venues' own factories record for the coin (${venues}) with at least ${minPool} ${symbol} on your side, at most ${maxImpactPct}% price impact, a second key's signature (RektBull's checks service) on every buy and sale, the coins only to your own hold, and no sale for less than what the coins cost less ${maxLossPct}%.`,
    zero_ex: `A coin none of those venues has a pool of in ${symbol} at least your pool depth is bought and sold through 0x instead: only through 0x's AllowanceHolder, to the Settler 0x's own registry names, with the exact trade RektBull's checks service got from 0x itself and signed; the coins still go only to your hold, and a sale's proceeds to the contract, which pays you. There the contract doesn't check pool depth or price impact: before a buy, RektBull's checks service checks them from DexScreener, the depth (${minPool} ${symbol}) as the coin's liquidity summed across all its pairs, not only the pool 0x uses, and the price impact (${maxImpactPct}%) against DexScreener's price. A buy's or a sale's price is checked by the checks service, not the contract: within ${env.checksZeroExGapBps / 100}% of its own 0x quote, moments before, and within ${env.checksMaxPriceGapBps / 100}% of DexScreener's price. Only coins bought through 0x are sold through 0x. Your limits, the ceiling and the floor are still the contract's.`,
    exits: 'When to sell (the take-profit, the stop-loss, the time limit) is RektBull\'s service, never below that floor. You can change them at any time without signing. You can withdraw any coin to your own wallet at any time, and cancel the budget at any time; nothing RektBull does can stop either (a coin\'s own code can still block its own transfers, if it can pause or blacklist them).',
    ...(maxLossPct >= 100 ? { any_price: 'Your exit rule allows a sale at any price: exits never get stuck in a crash, but if RektBull were hacked it could sell your coins for almost nothing. The most at stake is still your budget.' } : {}),
  };
}

/** A copy budget in DEX pools: the calls for the user's wallet (wrap, approve, open), simulated first. */
async function prepare(account, body = {}) {
  const chain = String(body.chain || '').toLowerCase();
  const cfg = await ready(chain);
  const owner = String(account.wallet || '').toLowerCase();
  if (!addr(owner)) throw refuse('Link an EVM wallet to your RektBull account first: the budget is opened from it.', 400);
  const d = await defaults(chain, body.quote ? String(body.quote).toLowerCase() : (body.quote_symbol ? quotesOf(chain).find(x => x.symbol === String(body.quote_symbol).toUpperCase())?.address : null));
  const q = quoteBy(chain, d.quote);
  const { rows: openOnes } = await db.query(`SELECT id FROM dex_budgets WHERE account_id = $1 AND chain = $2 AND quote = $3 AND state = 'open' AND valid_until > now()`, [account.id, chain, q.address]);
  if (openOnes.length) throw refuse(`You already have a copy budget in ${q.symbol} on ${CHAINS[chain].label}. Cancel it first to open a new one (its coins stay yours).`, 409);
  const buy = num(body.buy, 1e-9, 1e9, d.buy, 'buy');
  const day = num(body.day, buy, 1e10, Math.max(d.day || 0, buy), 'day');
  const total = num(body.total, day, 1e11, Math.max(d.total || 0, day), 'total');
  const buysPerDay = Math.round(num(body.buys_per_day, 1, tx.MAX_BUYS, d.buys_per_day, 'buys_per_day'));
  const days = Math.round(num(body.days, 1, 30, d.days, 'days'));
  if (body.ceiling === undefined || body.ceiling === null || body.ceiling === '') throw refuse(`Enter a market-cap ceiling (in ${q.symbol}): the highest market cap a copied buy may pay.`, 400);
  const ceiling = num(body.ceiling, 1e-6, 1e15, null, 'ceiling');
  if ((body.min_pool === undefined || body.min_pool === null || body.min_pool === '') && !d.min_pool) throw refuse(`Enter a pool depth (in ${q.symbol}): ${q.symbol}'s price couldn't be read to suggest one.`, 400);
  const minPool = num(body.min_pool, 1e-6, 1e12, d.min_pool, 'min_pool');
  const maxImpactPct = num(body.max_impact_pct, 0.01, tx.MAX_IMPACT_BPS / 100, d.max_impact_pct, 'max_impact_pct');
  const maxSlipPct = num(body.max_slip_pct, 0, 100, d.max_slip_pct, 'max_slip_pct');
  const maxLossPct = num(body.max_loss_pct, 0, 100, d.max_loss_pct, 'max_loss_pct');
  const takeProfitX = num(body.take_profit_x, 1.01, 1000, d.take_profit_x, 'take_profit_x');
  const holdHours = body.max_hold_hours === null || body.max_hold_hours === 0 || body.max_hold_hours === 'off' ? null : num(body.max_hold_hours, 0.1, 720, d.max_hold_hours, 'max_hold_hours');
  const stopPct = body.stop_loss_pct === undefined || body.stop_loss_pct === null ? null : num(body.stop_loss_pct, 1, Math.max(1, maxLossPct), maxLossPct, 'stop_loss_pct');
  const p = {
    executor: cfg.executor, checker: cfg.checker, quote: q.address, perTradeMax: units(buy, q.decimals), periodMax: units(day, q.decimals), periodSecs: 86400, maxBuys: buysPerDay,
    totalMax: units(total, q.decimals), maxMcap: units(ceiling, q.decimals), minLiquidity: units(minPool, q.decimals), maxImpactBps: Math.round(maxImpactPct * 100),
    validUntil: Math.floor(Date.now() / 1000) + days * 86400, maxLossBps: Math.round(maxLossPct * 100),
  };
  if (p.perTradeMax > p.periodMax) p.periodMax = p.perTradeMax;
  if (p.periodMax > p.totalMax) p.totalMax = p.periodMax;
  const open = tx.openCall(cfg.contract, p);
  try { await provider(chain).call({ from: owner, to: cfg.contract, data: open.data }); } catch (err) {
    const e = tx.budgetError(tx.revertData(err));
    throw refuse(`In a simulation the contract refuses this budget${e ? ` (${e.name})` : `: ${err.shortMessage || err.message}`}. Nothing was sent.`);
  }
  const { rows: others } = await db.query(`SELECT total_max::text AS t FROM dex_budgets WHERE account_id = $1 AND chain = $2 AND quote = $3 AND state = 'open'`, [account.id, chain, q.address]);
  const approveFor = p.totalMax + others.reduce((s, r) => s + BigInt(r.t), 0n);
  const [held, allowed, native] = await Promise.all([
    read(chain, q.address, ERC20, 'balanceOf', [owner]).then(BigInt), read(chain, q.address, ERC20, 'allowance', [owner, cfg.contract]).then(BigInt), provider(chain).getBalance(owner).then(BigInt),
  ]);
  const calls = [];
  if (held < p.totalMax) {
    const need = p.totalMax - held;
    if (!q.wrapsNative) throw refuse(`Your wallet holds ${fmt(whole(held, q.decimals))} of the ${fmt(whole(p.totalMax, q.decimals))} ${q.symbol} this budget can spend. Add ${q.symbol} to your wallet first, or lower the total.`);
    if (native < need) throw refuse(`Your wallet holds ${fmt(whole(native, 18))} ${q.native} and ${fmt(whole(held, 18))} ${q.symbol}: not the ${fmt(whole(p.totalMax, 18))} ${q.symbol} this budget can spend, plus the network fees.`);
    calls.push(tx.wrapCall(q.address, need, q.symbol));
  }
  if (allowed < approveFor) calls.push(tx.approveCall(q.address, cfg.contract, approveFor, q.symbol));
  calls.push(open);
  const { rows: [row] } = await db.query(
    `INSERT INTO dex_budgets (account_id, chain, contract, owner, executor, checker, quote, quote_symbol, quote_decimals, per_trade, period_max, period_secs, max_buys, total_max, max_mcap, min_liquidity, max_impact_bps, max_loss_bps, valid_until, max_slip_pct, take_profit_x, max_hold_hours, stop_loss_pct)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, to_timestamp($19), $20, $21, $22, $23) RETURNING *`,
    [account.id, chain, cfg.contract, owner, cfg.executor, cfg.checker, q.address, q.symbol, q.decimals, p.perTradeMax.toString(), p.periodMax.toString(), p.periodSecs, p.maxBuys, p.totalMax.toString(),
      p.maxMcap.toString(), p.minLiquidity.toString(), p.maxImpactBps, p.maxLossBps, p.validUntil, maxSlipPct, takeProfitX, holdHours, stopPct]);
  return {
    budget: view(row),
    disclosure: disclosure({ chain, symbol: q.symbol, total, day, buy, maxLossPct, minPool, maxImpactPct, maxSlipPct, usd: d.quote_usd }),
    hold: await read(chain, cfg.contract, B, 'holdOf', [owner]).then(a => String(a).toLowerCase()).catch(() => null),
    costs: { fee: `RektBull's 1% of the ${q.symbol} each buy spends and of the ${q.symbol} each sale brings, taken by the contract. RektBull pays the network fees of buys and sales; you pay those of opening, cancelling and withdrawing.` },
    calls: { chain_id: '0x' + CHAINS[chain].chainId.toString(16), calls },
  };
}

async function own(account, id) {
  if (!/^[0-9a-f-]{36}$/i.test(String(id))) throw refuse('No such budget.', 404);
  const { rows: [b] } = await db.query('SELECT * FROM dex_budgets WHERE id = $1 AND account_id = $2', [id, account.id]);
  if (!b) throw refuse('No such budget.', 404);
  return b;
}

/** The budget opened: read from the receipt of the transaction that sent openBudget (its BudgetOpened event). */
async function confirm(account, id, body = {}) {
  const b = await own(account, id);
  if (b.state === 'open') return { state: 'open', budget: view(b) };
  const hash = String(body.tx_hash || '').toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(hash)) throw refuse('tx_hash must be the transaction that opened the budget.', 400);
  const receipt = await provider(b.chain).getTransactionReceipt(hash).catch(() => null);
  if (!receipt) return { waiting: true, message: 'Not on the chain yet: try again in a few seconds.' };
  if (receipt.status !== 1) throw refuse('That transaction failed onchain: the budget wasn\'t opened.', 409);
  const ev = tx.events(receipt.logs, b.contract).find(e => e.name === 'BudgetOpened' && String(e.args.owner).toLowerCase() === b.owner);
  if (!ev) throw refuse('That transaction didn\'t open a budget for your wallet.', 409);
  const a = ev.args;
  if (String(a.executor).toLowerCase() !== b.executor || String(a.checker).toLowerCase() !== b.checker || String(a.quote).toLowerCase() !== b.quote
    || BigInt(a.totalMax) !== BigInt(b.total_max) || BigInt(a.perTradeMax) !== BigInt(b.per_trade) || BigInt(a.maxMcap) !== BigInt(b.max_mcap)
    || BigInt(a.minLiquidity) !== BigInt(b.min_liquidity) || Number(a.maxImpactBps) !== b.max_impact_bps || Number(a.maxLossBps) !== b.max_loss_bps) {
    throw refuse('The budget opened onchain isn\'t the one prepared.', 409);
  }
  const { rows: [row] } = await db.query(`UPDATE dex_budgets SET state = 'open', budget_id = $2, open_tx = $3, confirmed_at = now() WHERE id = $1 AND state = 'prepared' RETURNING *`, [b.id, a.id.toString(), hash]);
  return { state: 'open', budget: view(row || b) };
}

async function cancel(account, id) {
  const b = await own(account, id);
  if (b.budget_id === null) { await db.query(`DELETE FROM dex_budgets WHERE id = $1 AND state = 'prepared'`, [b.id]); return { cancelled: true, calls: { chain_id: '0x' + CHAINS[b.chain].chainId.toString(16), calls: [] } }; }
  const { rows: others } = await db.query(`SELECT total_max::text AS t FROM dex_budgets WHERE account_id = $1 AND chain = $2 AND quote = $3 AND state = 'open' AND id <> $4`, [account.id, b.chain, b.quote, b.id]);
  const keep = others.reduce((s, r) => s + BigInt(r.t), 0n);
  return {
    note: keep ? `Your ${b.quote_symbol} stays approved for your other open budgets.` : `Your ${b.quote_symbol} approval is revoked.`,
    positions: 'Coins your budget bought stay in your hold and keep their exits until you withdraw them.',
    calls: { chain_id: '0x' + CHAINS[b.chain].chainId.toString(16), calls: [tx.cancelCall(b.contract, BigInt(b.budget_id)), tx.approveCall(b.quote, b.contract, keep, b.quote_symbol)] },
  };
}

async function withdraw(account, positionId) {
  if (!/^\d+$/.test(String(positionId))) throw refuse('No such position.', 404);
  const { rows: [p] } = await db.query(`SELECT p.*, b.contract FROM dex_budget_positions p JOIN dex_budgets b ON b.id = p.budget_id WHERE p.id = $1 AND p.account_id = $2`, [positionId, account.id]);
  if (!p) throw refuse('No such position.', 404);
  return { calls: { chain_id: '0x' + CHAINS[p.chain].chainId.toString(16), calls: [tx.withdrawCall(p.contract, p.token)] } };
}

/** The service's own settings: the copy's price limit and the exits, changed at any time without a signature. */
async function setSettings(account, id, body = {}) {
  const b = await own(account, id);
  const takeProfitX = num(body.take_profit_x, 1.01, 1000, Number(b.take_profit_x), 'take_profit_x');
  const hold = body.max_hold_hours === null || body.max_hold_hours === 0 || body.max_hold_hours === 'off' ? null : num(body.max_hold_hours, 0.1, 720, b.max_hold_hours ? Number(b.max_hold_hours) : DEFAULTS.max_hold_hours, 'max_hold_hours');
  const stop = body.stop_loss_pct === undefined ? b.stop_loss_pct : body.stop_loss_pct === null ? null : num(body.stop_loss_pct, 1, Math.max(1, b.max_loss_bps / 100), b.max_loss_bps / 100, 'stop_loss_pct');
  const slip = num(body.max_slip_pct, 0, 100, Number(b.max_slip_pct), 'max_slip_pct');
  const { rows: [row] } = await db.query(`UPDATE dex_budgets SET take_profit_x = $2, max_hold_hours = $3, stop_loss_pct = $4, max_slip_pct = $5 WHERE id = $1 RETURNING *`, [b.id, takeProfitX, hold, stop, slip]);
  return { budget: view(row) };
}

function view(b) {
  const d = b.quote_decimals;
  return {
    id: b.id, chain: b.chain, chain_name: CHAINS[b.chain].label, state: b.state, budget_id: b.budget_id === null ? null : String(b.budget_id), contract: b.contract, owner: b.owner, checker: b.checker,
    quote: b.quote, quote_symbol: b.quote_symbol,
    buy: whole(b.per_trade, d), day: whole(b.period_max, d), buys_per_day: Number(b.max_buys), total: whole(b.total_max, d), ceiling: whole(b.max_mcap, d),
    min_pool: whole(b.min_liquidity, d), max_impact_pct: b.max_impact_bps / 100, max_slip_pct: Number(b.max_slip_pct),
    max_loss_pct: b.max_loss_bps / 100, valid_until: b.valid_until, take_profit_x: Number(b.take_profit_x),
    max_hold_hours: b.max_hold_hours === null ? null : Number(b.max_hold_hours), stop_loss_pct: b.stop_loss_pct === null ? null : Number(b.stop_loss_pct),
    created_at: b.created_at, confirmed_at: b.confirmed_at,
  };
}

async function list(account) {
  const cfg = config();
  const { rows: budgets } = await db.query(`SELECT * FROM dex_budgets WHERE account_id = $1 AND state <> 'prepared' ORDER BY created_at DESC LIMIT 20`, [account.id]);
  const { rows: positions } = await db.query(`SELECT * FROM dex_budget_positions WHERE account_id = $1 ORDER BY opened_at DESC LIMIT 50`, [account.id]);
  const { rows: trades } = await db.query(`SELECT t.* FROM dex_budget_trades t JOIN dex_budgets b ON b.id = t.budget_id WHERE b.account_id = $1 ORDER BY t.id DESC LIMIT 30`, [account.id]);
  const out = [];
  for (const row of budgets) {
    const b = view(row);
    const q = quoteBy(row.chain, row.quote);
    if (b.state === 'open' && !cfg.off) {
      const [ob, recent] = await Promise.all([read(row.chain, row.contract, B, 'budgets', [BigInt(row.budget_id)]), read(row.chain, row.contract, B, 'recentOf', [BigInt(row.budget_id)])]).catch(() => [null, null]);
      if (ob) { const r = tx.room(ob, recent, Math.floor(Date.now() / 1000)); b.room = { now: whole(r.amount, q.decimals), buys_left_today: r.buysLeft, used_today: whole(r.periodUsed, q.decimals), used_in_all: whole(ob.totalUsed, q.decimals), source: `the budget in RektBull's DEX Budgets contract on ${CHAINS[row.chain].label}, as the contract counts it` }; }
    }
    const usd = await quoteUsd(q);
    out.push({ ...b, disclosure: disclosure({ chain: row.chain, symbol: row.quote_symbol, total: b.total, day: b.day, buy: b.buy, maxLossPct: b.max_loss_pct, minPool: b.min_pool, maxImpactPct: b.max_impact_pct, maxSlipPct: b.max_slip_pct, usd }) });
  }
  return {
    off: cfg.off || null,
    chains: cfg.off ? [] : Object.keys(cfg.contracts).map(c => ({ chain: c, name: CHAINS[c].label, quotes: quotesOf(c).map(q => ({ address: q.address, symbol: q.symbol })) })),
    budgets: out,
    positions: positions.map(p => {
      const q = quoteBy(p.chain, p.quote);
      return {
        id: Number(p.id), budget_id: p.budget_id, chain: p.chain, token: p.token, symbol: p.symbol, state: p.state, venue: tx.venueName(p.chain, p.route), pool: p.pool,
        quote_symbol: q?.symbol, cost: whole(p.cost, q.decimals), value: p.last_value === null ? null : whole(p.last_value, q.decimals), amount: p.amount, decimals: p.decimals,
        opened_at: p.opened_at, exit_reason: p.exit_reason, last_error: p.last_error, closed_at: p.closed_at, copy_wallet: p.copy_wallet,
      };
    }),
    trades: trades.map(t => ({ chain: t.chain, side: t.side, token: t.token, venue: tx.venueName(t.chain, t.route), state: t.state, reason: t.reason, tx_hash: t.tx_hash, explorer: CHAINS[t.chain].explorerTx(t.tx_hash), error: t.error, at: t.created_at })),
  };
}

module.exports = {
  DEFAULTS, COPY_CHANNEL, EXIT_CHANNEL, COPY_MAX_AGE_S, LOCK_ID, CHAINS,
  config, ready, contractCheck, _buyOnItsWay: buyOnItsWay, quotesOf, routesOf, routeFor, simulateBuy, simulateSale, onFollowedBuy, copySellSignal, missedSales, fireCopy,
  exitReason, valueOf, exits, confirmTrades, syncPosition, reconcile, tick, listen, unlisten,
  prepare, confirm, cancel, withdraw, setSettings, list, defaults, disclosure, nextNonce,
  _setProvider: fn => { providerFor = fn || rpcProvider; providers.clear(); },
  _setExecutor: fn => { testExecutor = fn; },
};
