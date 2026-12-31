/**
 * The graduation sniper (docs/SNIPER.md): automatic buys of pump.fun coins at the moment they graduate to
 * PumpSwap, with a budget the user placed in RektBull's order program (docs/BUDGET_ORDERS.md), and automatic exits.
 * Copy budgets work the same way for the buys of wallets the user follows (docs/SNIPER.md, "Copy buys"): each buy
 * is checked the same way the moment the wallet makes it, bought on pump.fun's curve or PumpSwap, and sold by the
 * same exits, or when that wallet sells.
 *
 * It buys only coins that passed RektBull's checks. That is this service's rule, not the program's, and the page says
 * so. A coin is checked while still on its curve, once it is SNIPER_CHECK_AT_PCT sold (85% by default):
 *   - the token check (dueDiligence.quickCheck): no critical or high risk, and it must have run;
 *   - the bundle and insider check (launches.forTrade, Launch Safety): no risk at all, and it must have run;
 *   - the mint: no mint or freeze authority (Solana RPC; the program refuses those too).
 * At migration, the moment matters, so only what can change since is checked again:
 *   - the launch-bundle groups found at the check: none holds SNIPER_INSIDER_DROP_PCT less than it did, and no sale
 *     of theirs was streamed (Meme Watch's solana_insider_sells);
 *   - the pool: a PumpSwap pool quoted in wrapped SOL, with at least SNIPER_MIN_POOL_SOL in it, that takes v2 trades.
 * Then each open budget buys, within what the program allows it now and under its market-cap ceiling.
 *
 * Who does what:
 *   - The pump.fun stream's worker (pumpStream.js) calls onEvent: a curve far enough sold becomes a candidate; a
 *     candidate's migration is recorded and announced (Postgres NOTIFY rektbull_snipe).
 *   - The trade service (SERVICE_ROLE=trade), the only one with the executor key, runs the checks (tick), listens
 *     for migrations (listen) and buys at once, and sells by each budget's exit settings. A sale is never blocked
 *     by a pause or the emergency stop; buys are.
 *
 * Exits are the service's: take-profit (2× by default), stop-loss (the service's, never below the budget's onchain
 * rule, which no sale can go below), a time limit (24 hours by default), or Meme Watch seeing the coin's launch-bundle
 * wallets sell. The user changes them at any time without signing; the onchain limits need a new budget.
 */
const crypto = require('crypto');
const env = require('../config/env');
const db = require('../config/db');
const logger = require('../config/logger');
const usage = require('../providers/usage');
const { cached } = require('../lib/cache');
const { isSolanaAddress, encode: b58encode } = require('../lib/base58');
const rpc = require('../providers/rpc');
const op = require('./solanaOrderProgram');
const btx = require('./solanaBudgetTx');
const ps = require('./pumpSwap');
const otx = require('./solanaOrderTx');
const orders = require('./solanaOrders');
const privateSend = require('./privateSend');
const pc = require('./pumpCurve');
const dex = require('./solanaDex');
const { TradeBlocked } = require('./zeroex');
const { RISK_LINE } = require('../lib/risk'); // the line after every "most you can lose"

const SOL = 1_000_000_000n;
const CHANNEL = 'rektbull_snipe'; // a checked candidate migrated (payload: its mint)
const COPY_CHANNEL = 'rektbull_copy'; // a followed wallet bought, and someone copies it (payload: the signal's id)
const EXIT_CHANNEL = 'rektbull_exit'; // a followed wallet sold: its copies' positions sell now (payload: the mint)
const COPY_MAX_AGE_S = 90; // a copy is a copy only while it's fresh: an older signal is skipped
const BUDGET_RENT = () => orders.chain.rentOf(op.BUDGET_SPACE);
/** The defaults on the budget screen (agreed with the owner, 28 November 2026). Every one is the user's to change. */
const DEFAULTS = { buy_sol: 0.1, day_sol: 0.5, buys_per_day: 5, total_sol: 1, days: 7, ceiling_multiple: 1.5, max_loss_pct: 50, take_profit_x: 2, max_hold_hours: 24, min_pool_sol: 20 };
const STOP_MARGIN_PCT = 5; // the service's stop-loss fires this many points before the rule's floor, so the sale can clear it
const MIN_BUY = SOL / 100n; // a buy under 0.01 SOL isn't worth its network fee
const BUYS_PER_SNIPE = 200; // budgets one migration buys for, at most
const EXITS_PER_TICK = 20;
const UNITS = { buy: 300_000, sell: 300_000 };

const sol = l => (Number(l) / 1e9).toFixed(9).replace(/\.?0+$/, '') || '0';
const short = a => `${a.slice(0, 4)}…${a.slice(-4)}`;
const refuse = (message, status = 422) => Object.assign(new TradeBlocked(message), { status });
const lamportsOf = s => BigInt(Math.round(Number(s) * 1e9));
const bigMin = (...xs) => xs.reduce((a, x) => (x < a ? x : a));

/** { program, executor, feeWallet, lookupTable } when the sniper is on; else { off: why }. */
function config() {
  if (!env.sniperEnabled) return { off: 'The graduation sniper opens once RektBull\'s order program, with budgets, has been audited and deployed.' };
  return orders.config();
}
const KIND_NAMES = { snipe: 'graduation sniper', copy: 'copy' };

/* ── The stream's side (the worker that holds the pump.fun stream) ── */

const seen = new Set(); // candidates this worker already wrote (the table's key stops duplicates anyway)

/** Whether any snipe budget is open: candidates are only worth checking then (kept a minute). */
const anyBudget = () => cached('sniper:any-budget', 60, async () => (await db.query(`SELECT 1 FROM sol_budgets WHERE kind = 'snipe' AND state = 'open' AND valid_until > now() LIMIT 1`)).rows.length > 0);

/**
 * One decoded pump.fun event (pumpStream.js). A trade that leaves a curve SNIPER_CHECK_AT_PCT sold makes the coin a
 * candidate; a candidate's migration (PumpSwap's pool made) is recorded and announced to the trade service.
 * Never throws: the stream mustn't stop for the sniper.
 */
async function onEvent(e) {
  if (!env.sniperEnabled || !env.databaseUrl) return;
  try {
    if (e.type === 'trade' && !seen.has(e.mint)) {
      const g = await require('../services/solanaLaunches').pumpGlobal();
      const initial = BigInt(g.initial_real_token_reserves);
      if (initial === 0n || BigInt(e.real_token_reserves) >= initial) return;
      const pct = Number((initial - BigInt(e.real_token_reserves)) * 1000n / initial) / 10;
      if (pct < env.sniperCheckAtPct || !(await anyBudget())) return;
      seen.add(e.mint);
      if (seen.size > 20_000) seen.clear();
      await db.query(`INSERT INTO snipe_candidates (mint, progress_pct) VALUES ($1, $2) ON CONFLICT (mint) DO NOTHING`, [e.mint, pct]);
    } else if (e.type === 'migrate' && e.pool) {
      const { rows } = await db.query(`UPDATE snipe_candidates SET pool = $2, migrated_at = now() WHERE mint = $1 AND migrated_at IS NULL RETURNING state`, [e.mint, e.pool]);
      if (rows.length) await db.query('SELECT pg_notify($1, $2)', [CHANNEL, e.mint]);
    }
  } catch (err) {
    logger.warn('sniper: a stream event wasn\'t taken', { mint: e.mint, type: e.type, error: err.message });
  }
}

/* ── The checks, before graduation (the trade service) ── */

/**
 * One candidate's checks: { passed, checks, reason, groups, symbol }. Each check names its source; one that couldn't run
 * fails. `ttl`: the oldest token scan that counts, in seconds (the checks service's CHECKS_COIN_SCAN_TTL_SECONDS; the
 * sniper's own runs keep the scan's usual six hours).
 */
async function checkCoin(mint, { ttl } = {}) {
  const checks = [];
  const fail = reason => ({ passed: false, checks, reason });
  // Every read starts at once (docs/SNIPER.md, "Checked ahead of time"); they're judged in the same order as ever, and
  // the first that fails is the reason.
  const riskP = require('../services/dueDiligence').quickCheck({ chain: 'solana', token: mint, ...(ttl != null ? { ttl } : {}) }).catch(err => ({ incomplete: err.message }));
  const launchP = require('../services/launches').forTrade({ chain: 'solana', token: mint })
    .catch(err => ({ risk: 'unknown', detail: `the bundle check couldn't run: ${err.message}`, flags: [] }));
  const flagsP = require('../services/solanaLaunches').mintFlags([mint]).catch(err => ({ [mint]: { not_checked: err.message } }));
  const symbolP = require('../checks/ahead').symbolOf('solana', mint);
  // Refused unless the mint, the largest holders and Jupiter's probe were all read (trade service second audit, TS-4):
  // a coin whose concentration couldn't be read isn't passed as "low".
  const tc = require('../services/dueDiligence').buyCheck('solana', await riskP);
  checks.push(tc.row);
  if (!tc.ok) return fail(tc.reason);

  const launch = await launchP;
  checks.push({ check: 'bundle', ok: launch.risk === 'ok', detail: launch.detail, source: 'Launch Safety (bundles and insiders)' });
  if (launch.risk !== 'ok') {
    return fail(launch.risk === 'unknown' ? `The bundle check couldn't run (${launch.detail}).` : `The bundle check found a risk: ${(launch.flags || [])[0]?.title || launch.detail}.`);
  }
  // The launch-bundle groups it found (even harmless ones), with what they hold now: compared again at migration.
  let groups = [];
  if (launch.young) {
    const r = await require('../services/launchSafety').check({ chain: 'solana', token: mint }).catch(() => null);
    groups = (r?.groups || []).map(g => ({ funder: g.funder, wallets: g.wallets.map(w => ({ address: w.address })), holds_pct: g.holds_pct }));
  }
  const flags = (await flagsP)[mint];
  const mintBad = flags?.not_checked ? `couldn't be read (${flags.not_checked})` : (flags?.flags || []).filter(f => f.level !== 'ok').map(f => f.text).join('; ');
  checks.push({ check: 'mint', ok: !mintBad, detail: mintBad || 'no mint or freeze authority left', source: 'Solana RPC (the mint)' });
  if (mintBad) return fail(`Its mint ${mintBad.startsWith('couldn') ? mintBad : `has an authority: ${mintBad}`}.`);
  return { passed: true, checks, reason: null, groups, symbol: await symbolP };
}

/** Pending candidates checked, at most SNIPER_MAX_CHECKS_PER_HOUR (the checks use free data plans). */
async function runChecks() {
  const { rows: [{ n }] } = await db.query(`SELECT count(*)::int AS n FROM snipe_candidates WHERE checked_at > now() - interval '1 hour'`);
  const room = Math.max(0, env.sniperMaxChecksPerHour - n);
  if (!room) return 0;
  // Newest first: a coin nearer to graduating now is worth more than one that stalled. Older than a day: dropped.
  await db.query(`DELETE FROM snipe_candidates WHERE state = 'pending' AND created_at < now() - interval '1 day'`);
  const { rows } = await db.query(`SELECT mint FROM snipe_candidates WHERE state = 'pending' AND migrated_at IS NULL ORDER BY created_at DESC LIMIT $1`, [Math.min(room, 5)]);
  for (const { mint } of rows) {
    let r;
    try { r = await checkCoin(mint); } catch (err) { r = { passed: false, checks: [], reason: `The checks failed: ${err.message}` }; }
    await db.query(`UPDATE snipe_candidates SET state = $2, checks = $3, reason = $4, groups = $5, symbol = COALESCE($6, symbol), checked_at = now() WHERE mint = $1`,
      [mint, r.passed ? 'passed' : 'failed', JSON.stringify(r.checks), r.reason, JSON.stringify(r.groups || []), r.symbol || null]);
  }
  return rows.length;
}

/* ── At migration (the trade service) ── */

/** The checks run again at migration: { ok, recheck, pool, mint: { tokenProgram, decimals, supply }, mcap }. */
async function recheck(c) {
  const out = { checks: [] };
  const no = reason => ({ ok: false, reason, recheck: out });
  const [pool, mintAcct, insiders] = await Promise.all([
    ps.readPool(c.pool).catch(err => ({ error: err.message })),
    orders.chain.accounts([c.mint]).then(([a]) => a),
    // What the launch-bundle groups hold now, against what they held at the check (Launch Safety's own reading).
    (c.groups && c.groups.length ? require('../services/launchSafety').holdingsNow('solana', c.mint, c.groups) : Promise.resolve({})).catch(err => ({ error: err.message })),
  ]);
  if (!pool || pool.error) return no(`Its PumpSwap pool couldn't be read${pool?.error ? ` (${pool.error})` : ': not a pool quoted in wrapped SOL'}.`);
  if (!ps.supportsV2(pool.state)) return no('Its pool is a cashback coin\'s, which PumpSwap\'s v2 trades don\'t take.');
  const poolSol = Number(pool.quoteReserve) / 1e9;
  out.checks.push({ check: 'liquidity', ok: poolSol >= env.sniperMinPoolSol, detail: `${poolSol.toFixed(2)} SOL in the pool (at least ${env.sniperMinPoolSol})`, source: 'Solana RPC (the PumpSwap pool)' });
  if (poolSol < env.sniperMinPoolSol) return no(`Its pool holds ${poolSol.toFixed(2)} SOL, under ${env.sniperMinPoolSol}.`);
  if (insiders.error) {
    out.checks.push({ check: 'insiders', ok: false, detail: `couldn't be read: ${insiders.error}`, source: 'Launch Safety (the groups\' holdings, Solana RPC)' });
    return no(`The launch-bundle groups' holdings couldn't be read (${insiders.error}).`);
  }
  const dropped = (c.groups || []).filter(g => g.holds_pct !== null && g.holds_pct > 0 && insiders[g.funder] !== null && insiders[g.funder] !== undefined && insiders[g.funder] < g.holds_pct * (1 - env.sniperInsiderDropPct / 100));
  const { rows: sells } = await db.query(`SELECT count(*)::int AS n FROM solana_insider_sells WHERE mint = $1 AND at > $2`, [c.mint, c.checked_at]);
  out.checks.push({ check: 'insiders', ok: !dropped.length && !sells[0].n, detail: dropped.length ? `${dropped.length} launch-bundle group${dropped.length > 1 ? 's hold' : ' holds'} at least ${env.sniperInsiderDropPct}% less than at the check` : sells[0].n ? `${sells[0].n} sale${sells[0].n > 1 ? 's' : ''} by launch-bundle wallets streamed since the check` : `${(c.groups || []).length} launch-bundle group${(c.groups || []).length === 1 ? '' : 's'}, none selling`, source: 'Launch Safety and Meme Watch (the stream)' });
  if (dropped.length || sells[0].n) return no('Launch-bundle wallets sold since the coin was checked.');
  if (!mintAcct || !op.TOKEN_PROGRAMS.has(mintAcct.owner)) return no('Its mint couldn\'t be read.');
  const m = orders.chain.dataOf(mintAcct);
  const supply = m.readBigUInt64LE(36);
  const mcap = ps.marketCap(pool, supply);
  out.mcap_sol = Number(mcap) / 1e9;
  return { ok: true, recheck: out, pool, mint: { tokenProgram: mintAcct.owner, decimals: m[44], supply }, mcap };
}

/** A migrated candidate that passed its checks: re-checked, then bought for each open budget. Each candidate fires once. */
async function fire(mint) {
  const cfg = config();
  if (cfg.off) return { skipped: cfg.off };
  // Taken by one trade service only, once.
  const { rows: [c] } = await db.query(
    `UPDATE snipe_candidates SET fired_at = now() WHERE mint = $1 AND state = 'passed' AND migrated_at IS NOT NULL AND fired_at IS NULL RETURNING *`, [mint]);
  if (!c) return { skipped: 'not a passed candidate that migrated, or already taken' };
  const skip = async (reason, recheckOut = null) => {
    await db.query(`UPDATE snipe_candidates SET state = 'skipped', reason = $2, recheck = $3 WHERE mint = $1`, [mint, reason, recheckOut ? JSON.stringify(recheckOut) : null]);
    return { skipped: reason };
  };
  if (Date.now() - new Date(c.checked_at).getTime() > env.sniperFreshMinutes * 60_000) return skip(`Its checks are older than ${env.sniperFreshMinutes} minutes.`);
  if (await require('../admin/stops').isStopped('auto_trading')) return skip('Automatic trading is stopped (RektBull\'s emergency stop).');
  if (await require('../admin/services').isPaused('sniper')) return skip('The sniper is paused by RektBull.');
  const r = await recheck(c);
  if (!r.ok) return skip(r.reason, r.recheck);
  await db.query(`UPDATE snipe_candidates SET recheck = $2, mcap_at_migration = $3 WHERE mint = $1`, [mint, JSON.stringify(r.recheck), r.mcap.toString()]);

  const exec = await require('./solanaExecutor').executor();
  if (exec.address !== cfg.executor) throw new Error('the executor key isn\'t the one budgets name');
  const { rows: budgets } = await db.query(`SELECT * FROM sol_budgets WHERE kind = 'snipe' AND state = 'open' AND valid_until > now() ORDER BY confirmed_at LIMIT $1`, [BUYS_PER_SNIPE]);
  const market = { mint, symbol: c.symbol, venue: 'pumpswap', pool: c.pool, poolRead: r.pool, tokenProgram: r.mint.tokenProgram, decimals: r.mint.decimals, mcap: r.mcap, reason: 'graduation' };
  const results = await Promise.all(budgets.map(b => buyInto(b, market, cfg, exec).catch(err => {
    logger.error('sniper: a buy failed', { budget: b.id, mint, error: err.message });
    return { budget: b.id, error: err.message };
  })));
  await db.query(`UPDATE snipe_candidates SET state = 'sniped' WHERE mint = $1`, [mint]);
  return { sent: results.filter(x => x.sent).length, results };
}

/**
 * Sends one transaction the executor signs, recorded (with the signed transaction) before it's sent: through Jito and
 * Helius Sender while they're on (privateSend.js), with their tips in it, else the usual way. Copies, snipes and exits
 * are races, so Jito's tip is its 75th percentile; a take-profit's is the median.
 */
async function send({ instructions, cfg, exec, record, urgent = true, tables = [] }) {
  // RektBull's own lookup table, and on a DEX pool the copied swap's (its venue's accounts wouldn't fit otherwise).
  const own = {};
  for (const t of [cfg.lookupTable, ...tables].filter(Boolean)) Object.assign(own, await orders.chain.ownTable(t));
  const tips = await privateSend.solanaTips(urgent);
  const make = async withThese => {
    const bh = await orders.chain.latestBlockhash();
    const t = orders.chain.addTips(instructions, own, withThese, exec.address);
    return { ...bh, ...otx.compile({ payer: exec.address, instructions: t.instructions, ...bh, tables: t.tables }), tips: withThese };
  };
  const ready = await orders.chain.withTips(make, tips);
  if (ready.bytes > otx.MAX_TX_BYTES) throw new Error(`the transaction is ${ready.bytes} bytes, over Solana's ${otx.MAX_TX_BYTES} (set SOLANA_ORDERS_LOOKUP_TABLE)`);
  const signature = await exec.sign(ready.messageBytes, `solana_budget:${record.side}:${record.budget_id}`);
  const sigText = b58encode(signature);
  const wire = otx.withSignature(ready.tx, exec.address, signature);
  await db.query(`INSERT INTO sol_budget_trades (budget_id, position_id, side, mint, amount_in, min_out, reason, signature, last_valid_block_height, sent_via, check_record, check_deadline, raw_tx, tip)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, to_timestamp($12), $13, $14)`,
    [record.budget_id, record.position_id || null, record.side, record.mint, record.amount_in.toString(), record.min_out.toString(), record.reason || null, sigText, ready.lastValidBlockHeight, privateSend.viaOf(ready.tips),
      record.check_record || null, record.check_deadline ?? null, wire, ready.tips.length ? ready.tips.reduce((a, t) => a + t.lamports, 0) : null]);
  try {
    // A buy is held by the emergency stop and the sniper's pause, read again just before the usual way; a sale never is
    // (exits run under them). Held after a relay may have had it: left to be confirmed, never sent the usual way.
    await orders.chain.sendSigned(wire, ready.tips, () => db.query(`UPDATE sol_budget_trades SET public_at = now() WHERE signature = $1`, [sigText]),
      record.side === 'buy' ? buyHeld : null, orders.chain.forfeitOf('sol_budget_trades', sigText));
  } catch (err) {
    await db.query(`UPDATE sol_budget_trades SET state = 'failed', error = $2 WHERE signature = $1`, [sigText, `not sent: ${err.message}`.slice(0, 500)]);
  }
  return sigText;
}

/**
 * One budget's buy of a coin, within what the program allows it now. `m` is the market: { mint, symbol, venue:
 * 'pumpswap' (pool, poolRead) | 'curve' (curve: pump.fun's, still live), tokenProgram, decimals, mcap, reason,
 * copyWallet? }.
 */
/**
 * A position row whose buy can't be in flight: none sent and not read back, and not opened in the last two
 * minutes (a buy between its row being written and its trade recorded). Only such a row is replaced by a new buy or
 * deleted as never bought (#206 review).
 */
const notInFlight = row => `(${row}.opened_at < now() - interval '2 minutes'
  AND NOT EXISTS (SELECT 1 FROM sol_budget_trades t WHERE t.position_id = ${row}.id AND t.side = 'buy' AND t.state = 'sent'))`;

async function buyInto(b, m, cfg, exec) {
  const [transit, source] = await Promise.all([op.transitOf(b.program, b.owner), op.ataOf(b.owner, op.P.token, op.WSOL)]);
  const [budgetAcct, srcAcct, posAcct] = await orders.chain.accounts([b.address, source, await op.positionOf(b.program, b.owner, m.mint)]);
  const bud = budgetAcct ? op.decodeBudget(orders.chain.dataOf(budgetAcct)) : null;
  if (!bud) return { budget: b.id, skipped: 'the budget is gone (cancelled)' };
  if (posAcct) return { budget: b.id, skipped: 'the user already holds this coin under a budget' };
  const room = op.budgetRoom(bud, Math.floor(Date.now() / 1000));
  const src = orders.tokenAccount(srcAcct);
  const delegate = await op.delegateOf(b.program);
  const approved = src && src.delegate === delegate ? bigMin(src.amount, src.delegatedAmount) : 0n;
  const amount = bigMin(bud.perTradeMax, room.amount, approved);
  if (amount < MIN_BUY) {
    if (approved < MIN_BUY && room.amount >= MIN_BUY) await alertBudget(b, 'no_sol', 'high', 'it has no wrapped SOL left to buy with', 'A coin passed its checks, but your budget couldn\'t buy it: the wrapped SOL it spends is gone or the approval was revoked. Cancel the budget on the Launches page, or place a new one.');
    return { budget: b.id, skipped: room.amount < MIN_BUY ? 'the budget has no room left now' : 'no wrapped SOL approved' };
  }
  if (m.venue === 'dex') {
    // A DEX pool or launchpad needs the budget's checker, and its price from Jupiter (the checks service asks too).
    if (!bud.checker) return { budget: b.id, skipped: 'this budget trades only on pump.fun and PumpSwap (it has no checker): place a new copy budget to copy buys on DEX pools' };
    const out = await require('../providers/jupiter').quote({ inputMint: op.WSOL, outputMint: m.mint, amount: btx.buySwapAmount(amount) });
    if (!out) return { budget: b.id, skipped: 'Jupiter has no price for it' };
    m = { ...m, quoteOut: out, mcap: btx.buySwapAmount(amount) * m.supply / out };
  }
  // The ceiling, before anything is sent (the program checks it again, on what was paid): the price now, with
  // RektBull's 1% and the exchange's fees on top.
  if (m.mcap * 103n / 100n > bud.maxMcapLamports) return { budget: b.id, skipped: `its market cap (${sol(m.mcap)} SOL) is above the budget's ceiling (${sol(bud.maxMcapLamports)} SOL)` };
  const slip = BigInt(10_000 - env.sniperSlippageBps);
  let swap; let minOut; let unwrapIn = false; let check = null;
  if (m.venue === 'dex') {
    // The wallet's own swap, with the budget's accounts, and the checks service's signature of exactly this trade.
    const spend = btx.buySwapAmount(amount);
    // Within half the checks service's gap from Jupiter's price (CK2-1).
    minOut = m.quoteOut * BigInt(10_000 - Math.min(env.sniperSlippageBps, Math.floor(env.checksPoolGapBps / 2))) / 10_000n;
    if (minOut <= 0n) return { budget: b.id, skipped: 'too small to buy any' };
    const [transitWsol, transitCoin] = await Promise.all([op.ataOf(transit, op.P.token, op.WSOL), op.ataOf(transit, m.tokenProgram, m.mint)]);
    swap = dex.rebuild(m.template, { side: 'buy', transit, transitCoin, transitWsol, amount: spend, minOut });
    try {
      check = await require('../checks/client').solana({ side: 'buy', target: b.address, coin: m.mint, pool: m.pool, amount: amount.toString(), minOut: minOut.toString(), swap: wireSwap(swap) });
    } catch (err) {
      if (err.refused) return { budget: b.id, skipped: `RektBull's checks service refused it: ${err.message}` };
      throw err;
    }
  } else if (m.venue === 'curve') {
    // pump.fun's curve is bought with native SOL (the program unwraps the user's wrapped SOL for it).
    const spend = pc.buySpend(amount);
    if (spend <= 0n) return { budget: b.id, skipped: 'too small for pump.fun\'s curve' };
    minOut = m.curve.virtualToken * spend / (m.curve.virtualQuote + spend) * slip / 10_000n;
    swap = await pc.buySwap({ mint: m.mint, tokenProgram: m.tokenProgram, trader: transit, spend, minTokens: minOut > 0n ? minOut : 1n });
    unwrapIn = true;
  } else {
    const spend = btx.buySwapAmount(amount);
    minOut = ps.quoteBuy(m.poolRead, spend) * slip / 10_000n;
    swap = await ps.buySwap({ pool: m.pool, state: m.poolRead.state, trader: transit, baseProgram: m.tokenProgram, spend, minBase: minOut > 0n ? minOut : 1n });
  }
  const price = await orders.chain.priority(swap, UNITS.buy).catch(() => privateSend.leastPriorityPrice());
  const args = { program: b.program, executor: exec.address, owner: b.owner, budget: b.address, token: m.mint, tokenProgram: m.tokenProgram, feeWallet: cfg.feeWallet, swap, amountIn: amount, minOut: minOut > 0n ? minOut : 1n, unwrapIn, units: UNITS.buy, microLamports: price };
  const built = check ? await btx.dexBuyInstructions({ ...args, check }) : await btx.buyInstructions(args);
  // Read again just before its lifetime is replaced (two copy signals for the same coin at once; #206 review): a buy
  // that landed while this one was being checked is that position, not a withdrawn one.
  const [posNow] = await orders.chain.accounts([built.position]);
  if (posNow) return { budget: b.id, skipped: 'the user already holds this coin under a budget' };
  const { rows: [pos] } = await db.query(
    `INSERT INTO sol_budget_positions (budget_id, account_id, owner, mint, symbol, address, token_program, decimals, pool, venue, copy_wallet, dex_venue, dex_template) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     ON CONFLICT (owner, mint) DO UPDATE SET pool = EXCLUDED.pool, venue = EXCLUDED.venue, copy_wallet = EXCLUDED.copy_wallet, budget_id = EXCLUDED.budget_id,
       dex_venue = EXCLUDED.dex_venue, dex_template = EXCLUDED.dex_template,
       -- Only ever a fresh position: a buy is made only while the program has no account for it (above), so even a row
       -- still open here (its withdrawal not read back yet) is a new lifetime, and a sale decided for the old one never
       -- matches it (solanaTracker's pending sales; #206 review). Its cost and amount are read back from the chain.
       state = 'open', opened_at = now(), cost = 0, amount = 0,
       exit_reason = NULL, last_error = NULL, closed_at = NULL, sell_requested = NULL
     -- Never over a buy still in flight for it (#206 review): one sent and not read back, or a row opened in the last two
     -- minutes (a buy between this and its record being sent). That position stays as it is, and so does any sale
     -- decided for it.
     WHERE sol_budget_positions.state <> 'open' OR ${notInFlight('sol_budget_positions')}
     RETURNING id`,
    [b.id, b.account_id, b.owner, m.mint, m.symbol, built.position, m.tokenProgram, m.decimals, m.venue === 'curve' ? null : m.pool, m.venue, m.copyWallet || null,
      m.venue === 'dex' ? m.dexVenue : null, m.venue === 'dex' ? JSON.stringify(m.template) : null]);
  if (!pos) return { budget: b.id, skipped: 'another buy of this coin for the same wallet is still in flight' };
  const signature = await send({ instructions: built.instructions, cfg, exec, tables: m.template?.tables || [], record: { budget_id: b.id, position_id: pos.id, side: 'buy', mint: m.mint, amount_in: amount, min_out: minOut, reason: m.reason, check_record: built.used, check_deadline: check?.deadline } });
  return { budget: b.id, sent: true, signature, amount: sol(amount) };
}

/* ── Exits (the trade service) ── */

/** A swap as the checks service reads it: its program, its accounts and its data (base64). */
const wireSwap = swap => ({ programId: swap.programId, accounts: swap.accounts.map(a => ({ pubkey: a.pubkey, isWritable: !!a.isWritable })), data: Buffer.from(swap.data).toString('base64') });

/** Why to sell a position now, or null: the copied wallet sold, take-profit, stop-loss, time limit, or Meme Watch seeing insiders sell. */
async function exitReason(p, b, valueNet) {
  const cost = BigInt(p.cost);
  if (cost <= 0n) return null;
  if (p.sell_requested) return { reason: 'copy_sell', text: p.sell_requested };
  if (valueNet * 100n >= cost * BigInt(Math.round(Number(b.take_profit_x) * 100))) return { reason: 'take_profit', text: `its value reached ${Number(b.take_profit_x)}× what it cost` };
  const rulePct = b.max_loss_bps / 100;
  const stopPct = b.stop_loss_pct !== null && b.stop_loss_pct !== undefined ? Math.min(Number(b.stop_loss_pct), rulePct) : (rulePct >= 100 ? DEFAULTS.max_loss_pct : Math.max(1, rulePct - STOP_MARGIN_PCT));
  if (valueNet * 10000n <= cost * BigInt(Math.round((100 - stopPct) * 100))) return { reason: 'stop_loss', text: `its value fell ${stopPct}% below what it cost` };
  if (b.max_hold_hours && Date.now() - new Date(p.opened_at).getTime() > Number(b.max_hold_hours) * 3600_000) return { reason: 'time', text: `it was held ${Number(b.max_hold_hours)} hours` };
  const { rows: [{ n }] } = await db.query(`SELECT count(*)::int AS n FROM solana_insider_sells WHERE mint = $1 AND at > $2`, [p.mint, p.opened_at]);
  if (n) return { reason: 'meme_watch', text: 'Meme Watch saw its launch-bundle wallets sell' };
  return null;
}

/**
 * Open positions valued where they trade (their PumpSwap pool, or pump.fun's curve until they graduate), and sold when
 * their budget's exit settings say so. Never blocked by a pause.
 */
async function exits(cfg, execOf) {
  const { rows } = await db.query(
    `SELECT p.*, b.take_profit_x, b.max_hold_hours, b.stop_loss_pct, b.max_loss_bps, b.program FROM sol_budget_positions p JOIN sol_budgets b ON b.id = p.budget_id
      WHERE p.state = 'open' AND (p.pool IS NOT NULL OR p.venue = 'curve') AND CAST(p.amount AS NUMERIC) > 0 AND (p.next_attempt_at IS NULL OR p.next_attempt_at <= now())
        AND NOT EXISTS (SELECT 1 FROM sol_budget_trades t WHERE t.position_id = p.id AND t.state = 'sent')
      ORDER BY p.opened_at LIMIT $1`, [EXITS_PER_TICK]);
  let sold = 0;
  const pools = new Map();
  for (const p of rows) {
    try {
      const market = await marketOf(p, pools);
      if (!market) continue;
      const amount = BigInt(p.amount);
      // What selling it all would bring the user now: the price before the exchange's own fees, less RektBull's 1%.
      // On a DEX pool or launchpad, Jupiter's price for selling it all (the checks service asks it too).
      const gross = market.venue === 'curve' ? market.curve.virtualQuote * amount / (market.curve.virtualToken + amount)
        : market.venue === 'dex' ? await require('../providers/jupiter').quote({ inputMint: p.mint, outputMint: op.WSOL, amount })
          : ps.quoteSell(market.poolRead, amount);
      if (gross === null) {
        await db.query(`UPDATE sol_budget_positions SET last_error = $2, next_attempt_at = now() + interval '1 minute' WHERE id = $1`, [p.id, 'Jupiter has no price for it now, so it can\'t be valued or sold']);
        continue;
      }
      const valueNet = gross - op.feeOf(gross);
      await db.query('UPDATE sol_budget_positions SET last_value = $2 WHERE id = $1', [p.id, valueNet.toString()]);
      const why = await exitReason(p, p, valueNet);
      if (!why) continue;
      const floor = op.sellFloor({ cost: BigInt(p.cost), amount, maxLossBps: p.max_loss_bps }, amount);
      // The least to take: the price now less the slippage, and never under the rule's floor (the program checks it too).
      // On a DEX pool or launchpad, within half the checks service's gap from Jupiter's price (CK2-1).
      const slipBps = market.venue === 'dex' ? Math.min(env.sniperSlippageBps, Math.floor(env.checksPoolGapBps / 2)) : env.sniperSlippageBps;
      const slipped = valueNet * BigInt(10_000 - slipBps) / 10_000n;
      const minOut = slipped > floor ? slipped : floor;
      if (valueNet < floor) {
        await db.query(`UPDATE sol_budget_positions SET last_error = $2, next_attempt_at = now() + interval '1 minute' WHERE id = $1`, [p.id, `below the exit rule's floor: ${sol(valueNet)} SOL now, ${sol(floor)} SOL needed`]);
        await alertPosition(p, 'below_floor', `it can't sell below your exit rule (${p.max_loss_bps / 100}%)`, `RektBull would sell ${p.symbol || short(p.mint)} (${why.text}), but it would bring ${sol(valueNet)} SOL, under your budget's floor of ${sol(floor)} SOL, which no sale can go below. RektBull keeps trying while it can't; you can also withdraw the coins to your wallet on the Launches page and sell them yourself.`);
        continue;
      }
      const exec = await execOf();
      const transit = await op.transitOf(p.program, p.owner);
      const minQuote = (minOut * 10_000n + 9_899n) / 9_900n; // the exchange's own minimum: what leaves the user minOut after RektBull's 1%
      if (market.venue === 'dex') {
        if (await sellOnDex({ p, cfg, exec, transit, amount, minOut, minQuote, why })) sold++;
        continue;
      }
      const swap = market.venue === 'curve'
        ? await pc.sellSwap({ mint: p.mint, tokenProgram: p.token_program, trader: transit, amount, minSol: minQuote })
        : await ps.sellSwap({ pool: market.pool, state: market.poolRead.state, trader: transit, baseProgram: p.token_program, amount, minQuote });
      const price = await orders.chain.priority(swap, UNITS.sell).catch(() => privateSend.leastPriorityPrice());
      const posAcct = await orders.chain.accounts([p.address]).then(([a]) => (a ? op.decodePosition(orders.chain.dataOf(a)) : null));
      if (!posAcct) continue; // withdrawn or sold: reconcile settles it
      const built = await btx.sellInstructions({ program: p.program, executor: exec.address, owner: p.owner, token: p.mint, tokenProgram: p.token_program, feeWallet: cfg.feeWallet, payer: posAcct.payer, swap, amount: posAcct.amount < amount ? posAcct.amount : amount, minOut, wrappedOut: market.venue !== 'curve', units: UNITS.sell, microLamports: price });
      // Claimed for this pass, or left to the pass that claimed it first (trade service second audit, TS-3).
      if (!(await claim(p, why))) continue;
      await send({ instructions: built.instructions, cfg, exec, urgent: why.reason !== 'take_profit', record: { budget_id: p.budget_id, position_id: p.id, side: 'sell', mint: p.mint, amount_in: amount, min_out: minOut, reason: why.reason } });
      sold++;
    } catch (err) {
      logger.error('sniper: an exit failed', { position: p.id, error: err.message });
      await db.query(`UPDATE sol_budget_positions SET last_error = $2, next_attempt_at = now() + interval '1 minute' WHERE id = $1`, [p.id, `RektBull's sniper: ${err.message}`.slice(0, 500)]);
    }
  }
  return sold;
}

/**
 * A position's sale on its DEX pool or launchpad: a sale in that pool to copy the route from (its own buy turned
 * around where the venue allows it, else the pool's newest sale), the checks service's signature of exactly this sale,
 * then dex_sell. False when it couldn't be sent now (the reason is kept on the position, and it's tried again).
 */
/**
 * A position claimed for one exit pass's sale, atomically: false when another pass claimed it first (its sale is on its
 * way), so two passes at once never send two sales of it (trade service second audit, TS-3).
 */
async function claim(p, why) {
  const { rowCount } = await db.query(`UPDATE sol_budget_positions SET exit_reason = $2, last_error = NULL, next_attempt_at = now() + interval '30 seconds' WHERE id = $1 AND state = 'open' AND (next_attempt_at IS NULL OR next_attempt_at <= now())`, [p.id, why.reason]);
  return rowCount > 0;
}

async function sellOnDex({ p, cfg, exec, transit, amount, minOut, minQuote, why }) {
  const later = async text => {
    await db.query(`UPDATE sol_budget_positions SET last_error = $2, next_attempt_at = now() + interval '1 minute' WHERE id = $1`, [p.id, text.slice(0, 500)]);
    return false;
  };
  const own = p.dex_template && p.dex_template.side === 'buy' ? dex.turned(p.dex_template) : null;
  const template = own || await dex.recentSwap({ pool: p.pool, coin: p.mint, side: 'sell' });
  if (!template) return later('No recent sale in its pool to take the route from: RektBull tries again in a minute. You can also withdraw the coins to your wallet.');
  const posAcct = await orders.chain.accounts([p.address]).then(([a]) => (a ? op.decodePosition(orders.chain.dataOf(a)) : null));
  if (!posAcct) return false; // withdrawn or sold: reconcile settles it
  const sellAmount = posAcct.amount < amount ? posAcct.amount : amount;
  const [transitWsol, transitCoin] = await Promise.all([op.ataOf(transit, op.P.token, op.WSOL), op.ataOf(transit, p.token_program, p.mint)]);
  const swap = dex.rebuild(template, { side: 'sell', transit, transitCoin, transitWsol, amount: sellAmount, minOut: minQuote });
  let check;
  try {
    check = await require('../checks/client').solana({ side: 'sell', target: p.address, coin: p.mint, pool: p.pool, amount: sellAmount.toString(), minOut: minOut.toString(), swap: wireSwap(swap) });
  } catch (err) {
    return later(err.refused ? `RektBull's checks service refused the sale: ${err.message}` : `RektBull's checks service: ${err.message}`);
  }
  const price = await orders.chain.priority(swap, UNITS.sell).catch(() => privateSend.leastPriorityPrice());
  const built = await btx.dexSellInstructions({ program: p.program, executor: exec.address, owner: p.owner, token: p.mint, tokenProgram: p.token_program, feeWallet: cfg.feeWallet, payer: posAcct.payer, swap, amount: sellAmount, minOut, units: UNITS.sell, microLamports: price, check });
  if (!(await claim(p, why))) return false;
  await send({ instructions: built.instructions, cfg, exec, urgent: why.reason !== 'take_profit', tables: template.tables || [], record: { budget_id: p.budget_id, position_id: p.id, side: 'sell', mint: p.mint, amount_in: sellAmount, min_out: minOut, reason: why.reason, check_record: built.used, check_deadline: check.deadline } });
  return true;
}

/**
 * Where a position trades now: { venue: 'pumpswap', pool, poolRead } or { venue: 'curve', curve }. A curve position
 * whose coin graduated moves to its PumpSwap pool. Null when neither can be read.
 */
async function marketOf(p, pools = new Map()) {
  if (p.venue === 'dex') return { venue: 'dex', pool: p.pool };
  if (p.venue === 'curve') {
    const curve = await pc.liveCurve(p.mint).catch(() => null);
    if (curve) return { venue: 'curve', curve };
    const pool = await ps.canonicalPool(p.mint);
    const read = await ps.readPool(pool).catch(() => null);
    if (!read || !ps.supportsV2(read.state)) return null;
    await db.query(`UPDATE sol_budget_positions SET venue = 'pumpswap', pool = $2 WHERE id = $1`, [p.id, pool]);
    return { venue: 'pumpswap', pool, poolRead: read };
  }
  if (!pools.has(p.pool)) pools.set(p.pool, await ps.readPool(p.pool).catch(() => null));
  const read = pools.get(p.pool);
  return read ? { venue: 'pumpswap', pool: p.pool, poolRead: read } : null;
}

/* ── Copy buys (docs/SNIPER.md, "Copy buys") ── */

/**
 * The stream's worker (solanaTracker.js): a followed wallet bought `mint`. When someone copies it automatically and has
 * an open copy budget, the buy becomes a signal and the trade service is told at once. Never throws.
 */
async function onFollowedBuy(wallet, mint, signature, tx = null) {
  if (!env.sniperEnabled || !env.databaseUrl) return null;
  try {
    const { rows: [any] } = await db.query(
      `SELECT 1 FROM followed_wallets f JOIN sol_budgets b ON b.account_id = f.account_id AND b.kind = 'copy' AND b.state = 'open' AND b.valid_until > now()
        WHERE f.address = $1 AND f.auto_copy LIMIT 1`, [wallet]);
    if (!any) return null;
    // Where the wallet bought, when it was a DEX pool or launchpad budgets trade on: its own swap, which a copy reuses.
    const swap = tx ? dex.swapsIn(tx, mint, { trader: wallet }).find(x => x.side === 'buy') : null;
    const { rows: [sig] } = await db.query(
      `INSERT INTO copy_signals (wallet, mint, signature, venue, pool, template) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (signature, mint) DO NOTHING RETURNING id`,
      [wallet, mint, signature, swap?.venue || null, swap?.pool || null, swap ? JSON.stringify(swap.template) : null]);
    if (sig) await db.query('SELECT pg_notify($1, $2)', [COPY_CHANNEL, String(sig.id)]);
    return sig ? Number(sig.id) : null;
  } catch (err) {
    logger.warn('sniper: a followed wallet\'s buy wasn\'t taken', { wallet, mint, error: err.message });
    return null;
  }
}

/** A followed wallet sold `mint`: the positions that copied its buy sell now (by their exit rule's floor, like every sale). */
/**
 * `only` (a sale that waited for its confirmation, services/solanaTracker.js): the positions open when it was seen, as
 * [{ id, opened_at }]; a position reopened since under the same row (buyInto) has a later opened_at and isn't sold for
 * it (#206 review). `q`: the transaction it's part of.
 */
async function copySellSignal(wallet, mint, only = null, q = db) {
  if (!env.databaseUrl) return 0;
  if (only && !only.length) return 0; // none was open when the sale was seen
  const { rowCount } = await q.query(
    `UPDATE sol_budget_positions SET sell_requested = $3, next_attempt_at = NULL
      WHERE copy_wallet = $1 AND mint = $2 AND state = 'open' AND sell_requested IS NULL
        AND ($4::jsonb IS NULL OR EXISTS (SELECT 1 FROM jsonb_array_elements($4::jsonb) b
                                           WHERE (b->>'id')::bigint = sol_budget_positions.id AND (b->>'opened_at')::timestamptz = sol_budget_positions.opened_at))`,
    [wallet, mint, `the wallet it copied (${short(wallet)}) sold`, only ? JSON.stringify(only) : null]);
  if (rowCount) await q.query('SELECT pg_notify($1, $2)', [EXIT_CHANNEL, mint]);
  return rowCount;
}

/**
 * One copy signal, at once: the coin checked (the same checks as the sniper's, each naming its source), then bought
 * for every follower who copies this wallet automatically and has an open copy budget, on pump.fun's curve while the
 * coin is on it, else its PumpSwap pool. Each signal fires once.
 */
async function fireCopy(id) {
  const cfg = config();
  if (cfg.off) return { skipped: cfg.off };
  const { rows: [sg] } = await db.query(`UPDATE copy_signals SET fired_at = now() WHERE id = $1 AND state = 'pending' AND fired_at IS NULL RETURNING *`, [id]);
  if (!sg) return { skipped: 'not a pending signal, or already taken' };
  const skip = async (reason, checks = null) => {
    await db.query(`UPDATE copy_signals SET state = 'skipped', reason = $2, checks = $3 WHERE id = $1`, [id, reason, checks ? JSON.stringify(checks) : null]);
    return { skipped: reason };
  };
  if (Date.now() - new Date(sg.created_at).getTime() > COPY_MAX_AGE_S * 1000) return skip(`It was over ${COPY_MAX_AGE_S} seconds old: a late copy isn't a copy.`);
  if (await require('../admin/stops').isStopped('auto_trading')) return skip('Automatic trading is stopped (RektBull\'s emergency stop).');
  if (await require('../admin/services').isPaused('sniper')) return skip('Automatic buys are paused by RektBull.');
  // A copy in a DEX pool or launchpad is signed by the checks service too: it starts its own checks of the coin now,
  // while these run (checks/ahead.js).
  if (sg.template) require('../checks/ahead').hint([{ chain: 'solana', coin: sg.mint }], { signal: true });
  const checked = checkCoin(sg.mint);
  const mintP = orders.chain.accounts([sg.mint]).catch(() => [null]); // read meanwhile: the mint (nothing priced)
  const r = await checked;
  if (!r.passed) return skip(r.reason, r.checks);
  // Where it trades now: pump.fun's curve, else the pool it graduated to.
  const [mintAcct] = await mintP;
  if (!mintAcct || !op.TOKEN_PROGRAMS.has(mintAcct.owner)) return skip('Its mint couldn\'t be read.', r.checks);
  const md = orders.chain.dataOf(mintAcct);
  const supply = md.readBigUInt64LE(36);
  const base = { mint: sg.mint, symbol: r.symbol, tokenProgram: mintAcct.owner, decimals: md[44], reason: 'copy', copyWallet: sg.wallet };
  let market = null;
  const curve = await pc.liveCurve(sg.mint).catch(() => null);
  if (curve && curve.virtualToken > 0n) {
    market = { ...base, venue: 'curve', curve, mcap: curve.virtualQuote * supply / curve.virtualToken };
  } else {
    const pool = await ps.canonicalPool(sg.mint);
    const read = await ps.readPool(pool).catch(() => null);
    if (read && ps.supportsV2(read.state)) market = { ...base, venue: 'pumpswap', pool, poolRead: read, mcap: ps.marketCap(read, supply) };
  }
  // Else the DEX pool or launchpad the wallet bought in (Raydium, Orca, Meteora), with its own swap.
  if (!market && sg.template && sg.template.side === 'buy') market = { ...base, venue: 'dex', dexVenue: sg.venue, pool: sg.pool, template: sg.template, supply };
  if (!market) return skip('It isn\'t on pump.fun\'s curve, a PumpSwap pool, or a pool of wrapped SOL on a DEX or launchpad budgets trade on (Raydium, Orca, Meteora).', r.checks);
  const exec = await require('./solanaExecutor').executor();
  if (exec.address !== cfg.executor) throw new Error('the executor key isn\'t the one budgets name');
  const { rows: budgets } = await db.query(
    `SELECT b.* FROM followed_wallets f JOIN sol_budgets b ON b.account_id = f.account_id AND b.kind = 'copy' AND b.state = 'open' AND b.valid_until > now()
      WHERE f.address = $1 AND f.auto_copy ORDER BY b.confirmed_at LIMIT $2`, [sg.wallet, BUYS_PER_SNIPE]);
  const results = await Promise.all(budgets.map(b => buyInto(b, market, cfg, exec).catch(err => {
    logger.error('sniper: a copy buy failed', { budget: b.id, mint: sg.mint, error: err.message });
    return { budget: b.id, error: err.message };
  })));
  const sent = results.filter(x => x.sent).length;
  await db.query(`UPDATE copy_signals SET state = $2, checks = $3, reason = $4 WHERE id = $1`, [id, sent ? 'bought' : 'skipped', JSON.stringify(r.checks), sent ? null : (results[0]?.skipped || 'no budget could buy it')]);
  return { sent, results };
}

/* ── Confirming and reconciling (the trade service) ── */

/** What holds a buy not yet sent the usual way: the emergency stop for automatic trading, or the sniper's pause. */
async function buyHeld() {
  if (await orders.chain.autoStopped()) return 'the emergency stop for automatic trading';
  if (await require('../admin/services').isPaused('sniper')) return 'the sniper\'s pause';
  return false;
}

/**
 * Whether a sale's position has closed, or been opened again (buyInto reopens the same row with a new opened_at), since
 * the sale was decided: its exit was decided for that position, so it's never sent the usual way for another.
 */
async function saleStale(t) {
  if (!t.position_id) return false;
  const { rows: [p] } = await db.query('SELECT state, opened_at FROM sol_budget_positions WHERE id = $1', [t.position_id]);
  if (!p || p.state !== 'open') return 'its position has closed';
  return new Date(p.opened_at) > new Date(t.created_at) ? 'its position was opened again since' : false;
}

/** Sent buys and sales confirmed from the chain; the positions read back from the program's own accounts. */
async function confirmTrades() {
  const { rows } = await db.query(`SELECT t.*, b.program, b.address AS budget_address, b.owner FROM sol_budget_trades t JOIN sol_budgets b ON b.id = t.budget_id WHERE t.state = 'sent' ORDER BY t.id LIMIT 100`);
  if (!rows.length) return;
  const st = await rpc.solanaRpc('getSignatureStatuses', [rows.map(t => t.signature), { searchTransactionHistory: false }]);
  const height = await rpc.solanaRpc('getBlockHeight', [{ commitment: 'confirmed' }]).catch(() => null);
  const resends = [];
  for (const [i, t] of rows.entries()) {
    const s = st?.value?.[i];
    if (!s) {
      if (height !== null && t.last_valid_block_height && height > Number(t.last_valid_block_height)) await db.query(`UPDATE sol_budget_trades SET state = 'failed', error = 'expired: it never landed' WHERE id = $1`, [t.id]);
      // Not landed through Jito or Sender: the same signed transaction (same signature, so it lands once) the usual way.
      // A buy never while the emergency stop or the sniper's pause is on (read just before each); a sale under them too (exits
      // run under them), but only for the position it was decided for. All at once, after the pass (resendAll).
      else resends.push(() => orders.chain.resendPublic(t, 'sol_budget_trades', t.side === 'buy' ? buyHeld : () => saleStale(t), 'sniper: a budget trade'));
      continue;
    }
    if (s.confirmationStatus !== 'confirmed' && s.confirmationStatus !== 'finalized') continue;
    if (s.err) { await db.query(`UPDATE sol_budget_trades SET state = 'failed', error = $2 WHERE id = $1`, [t.id, JSON.stringify(s.err).slice(0, 500)]); continue; }
    const tx = await rpc.solanaRpc('getTransaction', [t.signature, { encoding: 'json', maxSupportedTransactionVersion: 0, commitment: 'confirmed' }]);
    // Only the order program's own event, for this budget's owner and coin (final review, FR-A5).
    const ev = op.budgetEvents(tx?.meta?.logMessages || [], t.program).find(e => e.type === (t.side === 'buy' ? 'bought' : 'sold') && e.owner === t.owner && e.mint === t.mint && (e.type !== 'bought' || e.budget === t.budget_address));
    await db.query(`UPDATE sol_budget_trades SET state = 'landed', result = $2 WHERE id = $1`, [t.id, ev ? JSON.stringify(ev, (_, v) => (typeof v === 'bigint' ? v.toString() : v)) : null]);
    if (t.position_id) await syncPosition(t.position_id, t.side === 'sell' ? t.reason : null);
  }
  await orders.chain.resendAll(resends);
}

/** How many used-signature records one transaction closes (close_check: two accounts each, the executor paying). */
const CLOSES_PER_TX = 8;

/**
 * The once-only records of checker signatures (dex_buy, dex_sell; Opus 5.5 audit OS-2, OS-3) closed once their
 * deadline has passed, the rent (about 0.0012 SOL each) back to the executor that paid it. A trade that never landed
 * made none: marked done. Only records this executor paid for are closed; the program refuses any other.
 */
async function closeChecks(cfg, execOf) {
  const { rows } = await db.query(`SELECT id, check_record FROM sol_budget_trades WHERE check_record IS NOT NULL AND check_closed_at IS NULL AND state <> 'sent'
    AND check_deadline < now() - interval '30 seconds' ORDER BY id LIMIT $1`, [CLOSES_PER_TX * 3]);
  if (!rows.length) return 0;
  const accts = await orders.chain.accounts(rows.map(t => t.check_record));
  const done = []; const open = [];
  for (const [i, t] of rows.entries()) {
    const rec = accts[i] ? op.decodeCheckUsed(orders.chain.dataOf(accts[i])) : null;
    if (!rec) done.push(t.id); // never made (the trade failed) or already closed
    else if (rec.payer === cfg.executor) open.push(t);
    else done.push(t.id); // not ours to close
  }
  if (done.length) await db.query('UPDATE sol_budget_trades SET check_closed_at = now() WHERE id = ANY($1)', [done]);
  let closed = 0;
  for (let i = 0; i < open.length; i += CLOSES_PER_TX) {
    const batch = open.slice(i, i + CLOSES_PER_TX);
    try {
      const exec = await execOf();
      const instructions = batch.map(t => op.closeCheck({ program: cfg.program, used: t.check_record, payer: exec.address }));
      const bh = await orders.chain.latestBlockhash();
      const ready = otx.compile({ payer: exec.address, instructions, ...bh, tables: {} });
      const signature = await exec.sign(ready.messageBytes, 'solana_budget:close_check');
      await rpc.solanaRpc('sendTransaction', [otx.withSignature(ready.tx, exec.address, signature), { encoding: 'base64', maxRetries: 3 }]);
      // Marked done once the chain shows the records gone (the next pass reads them back).
      closed += batch.length;
    } catch (err) {
      logger.warn('sniper: used-signature records not closed', { error: err.message });
    }
  }
  return closed;
}

/** A position's row from the program's Position account: its coins and cost, or closed (sold out) when it's gone. */
async function syncPosition(id, soldFor = null) {
  // Its lifetime as the database has it (to the microsecond: a JS date would round it).
  const { rows: [p] } = await db.query('SELECT *, opened_at::text AS lifetime FROM sol_budget_positions WHERE id = $1', [id]);
  if (!p) return;
  const [acct] = await orders.chain.accounts([p.address]);
  const pos = acct ? op.decodePosition(orders.chain.dataOf(acct)) : null;
  if (pos) {
    await db.query(`UPDATE sol_budget_positions SET amount = $2, cost = $3, state = 'open' WHERE id = $1`, [id, pos.amount.toString(), pos.cost.toString()]);
  } else if (p.state === 'open' && BigInt(p.amount) === 0n) {
    // Never held anything: its buy didn't land. Only the lifetime read here, and never while a buy of it may be in
    // flight (buyInto's own rule: one sent, or a row opened in the last two minutes, before its buy is recorded), so a
    // buy that lands later always has its row (#206 review).
    await db.query(`DELETE FROM sol_budget_positions p WHERE id = $1 AND opened_at = $2::timestamptz AND ${notInFlight('p')}`, [id, p.lifetime]);
  } else if (p.state === 'open') {
    // Gone: sold out by an exit, else the user withdrew it. Only the lifetime read here: one a new buy opened since
    // stays open.
    await db.query(`UPDATE sol_budget_positions SET state = $2, exit_reason = COALESCE($3, exit_reason), closed_at = now() WHERE id = $1 AND opened_at = $4::timestamptz`,
      [id, soldFor ? 'closed' : 'withdrawn', soldFor, p.lifetime]);
  }
}

/** Budgets read back from the chain: placed, cancelled, expired; positions withdrawn. */
async function reconcile() {
  await db.query(`DELETE FROM sol_budgets WHERE state = 'prepared' AND created_at < now() - interval '10 minutes'`);
  const { rows } = await db.query(`SELECT * FROM sol_budgets WHERE state IN ('prepared', 'open') AND (state <> 'prepared' OR created_at < now() - interval '20 seconds') LIMIT 500`);
  if (rows.length) {
    const accts = await orders.chain.accounts(rows.map(b => b.address));
    for (const [i, b] of rows.entries()) {
      const bud = accts[i] ? op.decodeBudget(orders.chain.dataOf(accts[i])) : null;
      if (b.state === 'prepared' && bud && bud.owner === b.owner && bud.executor === b.executor) await db.query(`UPDATE sol_budgets SET state = 'open', confirmed_at = now() WHERE id = $1`, [b.id]);
      else if (b.state === 'open' && !bud) await db.query(`UPDATE sol_budgets SET state = 'cancelled', closed_at = now() WHERE id = $1`, [b.id]);
      else if (b.state === 'open' && new Date(b.valid_until) < new Date()) await db.query(`UPDATE sol_budgets SET state = 'expired', closed_at = now() WHERE id = $1`, [b.id]);
    }
  }
  const { rows: open } = await db.query(`SELECT id FROM sol_budget_positions p WHERE state = 'open' AND NOT EXISTS (SELECT 1 FROM sol_budget_trades t WHERE t.position_id = p.id AND t.state = 'sent') LIMIT 200`);
  for (const p of open) await syncPosition(p.id);
}

async function alertBudget(b, id, severity, title, text) {
  await require('../services/myAgents').raise(b.account_id, [{
    kind: 'solana_order', severity, wallet: b.owner, dedupe: `snipe:${b.id}:${id}:${new Date().toISOString().slice(0, 10)}`, title: `Graduation sniper: ${title}`.slice(0, 200),
    detail: { reasons: [{ text, source: 'RektBull\'s graduation sniper' }], link: '/launches#sniper' },
  }]).catch(err => logger.warn('sniper: alert not raised', { budget: b.id, error: err.message }));
}
async function alertPosition(p, id, title, text) {
  await require('../services/myAgents').raise(p.account_id, [{
    kind: 'solana_order', severity: 'high', wallet: p.owner, dedupe: `snipe:pos:${p.id}:${id}`, title: `Sniped ${p.symbol || short(p.mint)}: ${title}`.slice(0, 200),
    detail: { reasons: [{ text, source: 'RektBull\'s graduation sniper' }], token: { chain: 'solana', token: p.mint }, link: '/launches#sniper' },
  }]).catch(err => logger.warn('sniper: alert not raised', { position: p.id, error: err.message }));
}

/**
 * The trade service's pass, every TRADE_TICK_MS: budgets and positions read back, sent trades confirmed, exits sold
 * (never stopped), candidates checked, and any migration the listener missed fired (both stopped by the emergency stop).
 */
async function tick() {
  const cfg = config();
  if (cfg.off || !env.databaseUrl) return { skipped: cfg.off || 'no database' };
  const p = await orders.programCheck(cfg.program);
  if (!p.ok) return { skipped: p.why };
  await reconcile();
  await confirmTrades();
  let exec = null;
  const execOf = async () => {
    if (!exec) exec = await require('./solanaExecutor').executor();
    if (exec.address !== cfg.executor) throw new Error('the executor key isn\'t the one budgets name');
    return exec;
  };
  const sold = await usage.protective(() => exits(cfg, execOf));
  // Bookkeeping, not trading: the executor's rent back from used signatures' records.
  await closeChecks(cfg, execOf).catch(err => logger.warn('sniper: closing used-signature records failed', { error: err.message }));
  if (await require('../admin/stops').isStopped('auto_trading')) return { sold, stopped: true };
  const checked = await runChecks();
  const { rows: missed } = await db.query(`SELECT mint FROM snipe_candidates WHERE state = 'passed' AND migrated_at IS NOT NULL AND fired_at IS NULL LIMIT 5`);
  for (const { mint } of missed) await fire(mint).catch(err => logger.error('sniper: a snipe failed', { mint, error: err.message }));
  const { rows: copies } = await db.query(`SELECT id FROM copy_signals WHERE state = 'pending' AND fired_at IS NULL ORDER BY id LIMIT 10`);
  for (const { id } of copies) await fireCopy(id).catch(err => logger.error('sniper: a copy failed', { signal: id, error: err.message }));
  return { sold, checked, fired: missed.length, copies: copies.length };
}

/**
 * The trade service listens (NOTIFY from the stream's worker) for a checked candidate's migration, a followed wallet's
 * buy someone copies, and a followed wallet's sale, and acts on each at once. The tick catches anything missed.
 */
let listener = null;
let exiting = null;
async function listen() {
  if (listener || config().off || !env.databaseUrl) return;
  const client = await db.getPool().connect();
  listener = client;
  client.on('notification', msg => {
    if (msg.channel === CHANNEL && isSolanaAddress(msg.payload)) {
      fire(msg.payload).catch(err => logger.error('sniper: a snipe failed', { mint: msg.payload, error: err.message }));
    } else if (msg.channel === COPY_CHANNEL && /^\d+$/.test(msg.payload)) {
      fireCopy(Number(msg.payload)).catch(err => logger.error('sniper: a copy failed', { signal: msg.payload, error: err.message }));
    } else if (msg.channel === EXIT_CHANNEL && !exiting) {
      const cfg = config();
      let exec = null;
      exiting = usage.protective(() => exits(cfg, async () => { exec = exec || await require('./solanaExecutor').executor(); return exec; }))
        .catch(err => logger.error('sniper: exits failed', { error: err.message })).finally(() => { exiting = null; });
    }
  });
  client.on('error', err => { logger.warn('sniper: the listener\'s connection failed; the trade tick does what it missed', { error: err.message }); listener = null; client.release(err); setTimeout(() => listen().catch(() => {}), 5000).unref(); });
  await client.query(`LISTEN ${CHANNEL}; LISTEN ${COPY_CHANNEL}; LISTEN ${EXIT_CHANNEL}`);
  logger.info('sniper: listening for graduations and copied wallets');
}
async function unlisten() {
  if (!listener) return;
  const c = listener;
  listener = null;
  await c.query('UNLISTEN *').catch(() => {});
  c.release();
}

/* ── The user's side (routes/sniper.js) ── */

const num = (v, lo, hi, dflt, name) => {
  const n = v === undefined || v === null || v === '' ? dflt : Number(v);
  if (!Number.isFinite(n) || n < lo || n > hi) throw refuse(`${name} must be between ${lo} and ${hi}.`, 400);
  return n;
};

/** The typical market cap at migration, measured from the snipes' own readings over 3 days: { median_sol, count }. */
async function migrationMcap() {
  return cached('sniper:migration-mcap', 600, async () => {
    const { rows } = await db.query(`SELECT mcap_at_migration::text AS m FROM snipe_candidates WHERE mcap_at_migration IS NOT NULL AND migrated_at > now() - interval '3 days' ORDER BY mcap_at_migration`);
    if (!rows.length) return { median_sol: null, count: 0 };
    const v = rows.map(r => Number(BigInt(r.m)) / 1e9);
    const mid = Math.floor(v.length / 2);
    return { median_sol: v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2, count: v.length };
  });
}

/** What the budget screen shows and starts from: the defaults, the measured migration market cap and the ceiling it suggests. */
async function defaults() {
  const m = await migrationMcap().catch(() => ({ median_sol: null, count: 0 }));
  return {
    ...DEFAULTS,
    ceiling_sol: m.median_sol ? Math.round(m.median_sol * DEFAULTS.ceiling_multiple * 10) / 10 : null,
    migration_mcap: m.median_sol ? { median_sol: Math.round(m.median_sol * 10) / 10, graduations: m.count, source: 'the market caps RektBull\'s sniper read at migration over the last 3 days (Solana RPC: the pool\'s price times the supply)' } : null,
    note: m.median_sol ? `${DEFAULTS.ceiling_multiple}× the typical market cap at migration (${Math.round(m.median_sol)} SOL over the last 3 days).` : 'There are no graduations measured yet to suggest a ceiling from: enter one.',
  };
}

/** The worst case and what enforces what, in plain words for the screen (CLAUDE.md, the third exception). */
function disclosure({ totalSol, daySol, buySol, maxLossPct, solUsd, kind = 'snipe', dex: onDex = false, minPoolSol = DEFAULTS.min_pool_sol }) {
  const usd = s => (solUsd ? ` (about $${Math.round(s * solUsd).toLocaleString('en-US')})` : '');
  return {
    worst_case: `The most you can lose is your budget: ${totalSol} SOL${usd(totalSol)} in all, at most ${daySol} SOL${usd(daySol)} in any 24 hours, ${buySol} SOL a buy. ${RISK_LINE}`,
    checks_rule: kind === 'copy'
      ? 'Automatic copies only buy coins that passed RektBull\'s checks (the token check, the bundle and insider check, the mint), run the moment the wallet you follow buys. That rule is RektBull\'s service, not the contract. A copy also sells when that wallet sells.'
      : 'Automatic buys only buy coins that passed RektBull\'s checks (the token check, the bundle and insider check, the mint), checked again at graduation for insider sales and the pool\'s liquidity. That rule is RektBull\'s service, not the contract.',
    contract: onDex
      ? `The contract (RektBull's order program) enforces your limits even if RektBull were hacked: the amounts, the market-cap ceiling, buying only on pump.fun, PumpSwap and the DEX pools and launchpads it lists (Raydium, Orca, Meteora), only in a pool of the coin and wrapped SOL (at least ${minPoolSol} SOL deep, or the coin's own launchpad curve), the coins only to your own hold, and no sale for less than what the coins cost less ${maxLossPct}%.`
      : `The contract (RektBull's order program) enforces your limits even if RektBull were hacked: the amounts, the market-cap ceiling, buying only on pump.fun and PumpSwap, the coins only to your own hold, and no sale for less than what the coins cost less ${maxLossPct}%.`,
    ...(onDex ? {
      dex: 'On a DEX pool or launchpad, every buy and every sale also needs a second key\'s signature: RektBull\'s checks service, which runs on its own and signs only a coin that passed its checks, in a real pool, at a price close to the market\'s. Anyone can open a pool at any price on a DEX, so someone with both of RektBull\'s keys could spend your budget, within its limits, in pools they set up. The most you can lose is still your budget.',
    } : {}),
    exits: 'When to sell (the take-profit, the stop-loss, the time limit) is RektBull\'s service, never below that floor. You can change them at any time without signing. You can withdraw any coin to your own wallet at any time, and cancel the budget at any time; nothing can stop either.',
    ...(maxLossPct >= 100 ? { any_price: 'Your exit rule allows a sale at any price: exits never get stuck in a crash, but if RektBull were hacked it could sell your coins for almost nothing. The most at stake is still your budget.' } : {}),
  };
}

/**
 * A budget for the graduation sniper: the limits, the ceiling and the exit rule onchain, and the service's exit
 * settings. Returns the transaction for the user's wallet: it wraps the SOL, opens PumpSwap's volume account for their
 * order address once, places the budget and approves the delegate on the wrapped SOL.
 */
async function prepare(account, body = {}) {
  const cfg = config();
  if (cfg.off) throw refuse(cfg.off, 503);
  await orders.ready();
  const owner = account.solana_wallet;
  if (!owner || !isSolanaAddress(owner)) throw refuse('Link a Solana wallet to your RektBull account first: the budget is placed from it.', 400);
  const kind = body.kind === undefined ? 'snipe' : body.kind;
  if (!KIND_NAMES[kind]) throw refuse('kind must be snipe (the graduation sniper) or copy (copying wallets you follow).', 400);
  const { rows: openOnes } = await db.query(`SELECT id FROM sol_budgets WHERE account_id = $1 AND kind = $2 AND state = 'open' AND valid_until > now()`, [account.id, kind]);
  if (openOnes.length) throw refuse(`You already have a ${KIND_NAMES[kind]} budget. Cancel it first to place a new one (its coins stay yours).`, 409);
  const d = await defaults();
  // A copy budget's ceiling is the user's own: copied buys come at any stage, so there is no measured market cap to start from.
  if (kind === 'copy') d.ceiling_sol = null;
  const buySol = num(body.buy_sol, 0.01, 100, d.buy_sol, 'buy_sol');
  const daySol = num(body.day_sol, buySol, 1000, Math.max(d.day_sol, buySol), 'day_sol');
  const totalSol = num(body.total_sol, daySol, 10_000, Math.max(d.total_sol, daySol), 'total_sol');
  const buysPerDay = Math.round(num(body.buys_per_day, 1, 32, d.buys_per_day, 'buys_per_day'));
  const days = Math.round(num(body.days, 1, 30, d.days, 'days'));
  if (body.ceiling_sol === undefined && !d.ceiling_sol) throw refuse(kind === 'copy' ? 'Enter a market-cap ceiling (in SOL): the highest market cap a copied buy may pay.' : 'Enter a market-cap ceiling (in SOL): no graduations are measured yet to suggest one.', 400);
  const ceilingSol = num(body.ceiling_sol, 1, 10_000_000, d.ceiling_sol, 'ceiling_sol');
  const maxLossPct = num(body.max_loss_pct, 0, 100, d.max_loss_pct, 'max_loss_pct');
  const takeProfitX = num(body.take_profit_x, 1.01, 1000, d.take_profit_x, 'take_profit_x');
  const holdHours = body.max_hold_hours === null || body.max_hold_hours === 0 || body.max_hold_hours === 'off' ? null : num(body.max_hold_hours, 0.1, 720, d.max_hold_hours, 'max_hold_hours');
  const stopPct = body.stop_loss_pct === undefined || body.stop_loss_pct === null ? null : num(body.stop_loss_pct, 1, Math.max(1, maxLossPct), maxLossPct, 'stop_loss_pct');
  // A copy budget may also copy buys on DEX pools and launchpads, once the checks service is set up: it names its key.
  const checker = kind === 'copy' && env.solanaBudgetsChecker ? env.solanaBudgetsChecker : null;
  const minPoolSol = checker ? num(body.min_pool_sol, 1, 100_000, DEFAULTS.min_pool_sol, 'min_pool_sol') : 0;

  const limits = {
    perTradeMax: lamportsOf(buySol), periodMax: lamportsOf(daySol), periodSecs: 86400, maxBuys: buysPerDay, totalMax: lamportsOf(totalSol),
    maxMcapLamports: lamportsOf(ceilingSol), validUntil: Math.floor(Date.now() / 1000) + days * 86400, maxLossBps: Math.round(maxLossPct * 100),
    ...(checker ? { checker, minLiquidity: lamportsOf(minPoolSol) } : {}),
  };
  const transit = await op.transitOf(cfg.program, owner);
  const wsol = await op.ataOf(owner, op.P.token, op.WSOL);
  // PumpSwap's volume account for the user's order address, and for copies (which buy on the curve too) pump.fun's.
  const venues = kind === 'copy' ? [op.P.pumpAmm, op.P.pumpFun] : [op.P.pumpAmm];
  const [wallet, wsolAcct, ...volumes] = await orders.chain.accounts([owner, wsol, ...await Promise.all(venues.map(v => op.volumeOf(v, transit)))]);
  const held = orders.tokenAccount(wsolAcct);
  const have = held ? held.amount : 0n;
  const wrap = have >= limits.totalMax ? 0n : limits.totalMax - have;
  const volumeVenues = venues.filter((_, i) => !volumes[i]);
  const needs = wrap + BUDGET_RENT() + (wsolAcct ? 0n : orders.chain.TOKEN_ACCOUNT_RENT) + orders.chain.VOLUME_RENT * BigInt(volumeVenues.length) + 1_000_000n;
  const lamports = BigInt(wallet?.lamports || 0);
  if (lamports < needs) throw refuse(`Your wallet holds ${sol(lamports)} SOL of the ${sol(needs)} SOL this budget needs: ${sol(wrap)} SOL to wrap, the budget's deposit, new accounts' rent and the network fee.`);
  // The approval covers this budget's total and what the user's open limit buys still need (one approval per account).
  const { rows: [{ left }] } = await db.query(`SELECT COALESCE(sum(amount_in - filled_in), 0)::text AS left FROM solana_orders WHERE account_id = $1 AND source = $2 AND state IN ('prepared', 'open', 'triggered')`, [account.id, wsol]);
  const approveAmount = limits.totalMax + BigInt(left);
  const nonce = crypto.randomBytes(8).readBigUInt64LE() >> 1n;
  const build = async units => {
    const p = await btx.placeInstructions({ program: cfg.program, owner, executor: cfg.executor, nonce, limits, wrapLamports: wrap, approveAmount, volumeVenues, units });
    const bh = await orders.chain.latestBlockhash();
    return { ...p, ...bh, ...otx.compile({ payer: owner, instructions: p.instructions, ...bh }) };
  };
  const first = await build(null);
  const sim = await orders.chain.simulate(first.transaction, [first.budget]);
  if (sim.err) throw refuse(`In a simulation this budget fails${orders.chain.why(sim.logs) ? `: ${orders.chain.why(sim.logs)}` : ` (${JSON.stringify(sim.err)})`}. Nothing was sent.`);
  const placed = op.decodeBudget(sim.accounts[0]?.data?.[0] || '');
  if (!placed || placed.owner !== owner || placed.executor !== cfg.executor || placed.totalMax !== limits.totalMax || placed.perTradeMax !== limits.perTradeMax || placed.maxMcapLamports !== limits.maxMcapLamports || placed.maxLossBps !== limits.maxLossBps
    || placed.checker !== checker || placed.minLiquidity !== (limits.minLiquidity || 0n)) {
    throw refuse('In a simulation the budget didn\'t come out as prepared. Nothing was sent.');
  }
  const built = await build(Math.min(orders.chain.CU_MAX, Math.ceil(Math.max(sim.units, 30_000) * 1.3)));
  const { rows: [row] } = await db.query(
    `INSERT INTO sol_budgets (account_id, owner, address, program, nonce, executor, per_trade, period_max, period_secs, max_buys, total_max, max_mcap, max_loss_bps, valid_until, take_profit_x, max_hold_hours, stop_loss_pct, kind, checker, min_liquidity)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, to_timestamp($14), $15, $16, $17, $18, $19, $20) RETURNING *`,
    [account.id, owner, built.budget, cfg.program, nonce.toString(), cfg.executor, limits.perTradeMax.toString(), limits.periodMax.toString(), 86400, buysPerDay,
      limits.totalMax.toString(), limits.maxMcapLamports.toString(), limits.maxLossBps, limits.validUntil, takeProfitX, holdHours, stopPct, kind, checker, (limits.minLiquidity || 0n).toString()]);
  const solUsd = await require('../providers/prices').usdPrice('coingecko:solana').catch(() => null);
  return {
    budget: view(row),
    disclosure: disclosure({ totalSol, daySol, buySol, maxLossPct, solUsd, kind, dex: !!checker, minPoolSol }),
    costs: {
      deposit_sol: sol(BUDGET_RENT()), deposit_note: 'Held by the budget account and returned to you when you cancel it.',
      ...(volumeVenues.length ? { volume_account_sol: sol(orders.chain.VOLUME_RENT * BigInt(volumeVenues.length)), volume_account_note: `Once per wallet: ${volumeVenues.length === 2 ? 'PumpSwap\'s and pump.fun\'s volume accounts' : volumeVenues[0] === op.P.pumpFun ? 'pump.fun\'s volume account' : 'PumpSwap\'s volume account'} for your order address, which they need for every trade.` } : {}),
      fee: 'RektBull\'s 1% of the SOL each buy spends and of the SOL each sale brings, taken by the order program. RektBull pays the network fees.',
    },
    solana: { transaction: built.transaction, last_valid_block_height: built.lastValidBlockHeight, bytes: built.bytes },
  };
}

async function own(account, id) {
  const { rows: [b] } = await db.query('SELECT * FROM sol_budgets WHERE id = $1 AND account_id = $2', [id, account.id]);
  if (!b) throw refuse('No such budget.', 404);
  return b;
}

/** The budget read back from the chain after the user's wallet sent it. */
async function confirm(account, id) {
  const b = await own(account, id);
  const [acct] = await orders.chain.accounts([b.address]);
  const bud = acct ? op.decodeBudget(orders.chain.dataOf(acct)) : null;
  if (!bud) return { waiting: true, message: 'Not on the chain yet: it shows here within a minute of landing.' };
  if (bud.owner !== b.owner || bud.executor !== b.executor || bud.checker !== (b.checker || null)) throw refuse('The budget on the chain isn\'t the one prepared.', 409);
  await db.query(`UPDATE sol_budgets SET state = 'open', confirmed_at = COALESCE(confirmed_at, now()) WHERE id = $1`, [b.id]);
  return { state: 'open' };
}

/** The transaction that cancels the budget (never blocked). When nothing else uses the wrapped SOL, it's unwrapped. */
async function cancel(account, id) {
  const b = await own(account, id);
  const wsol = await op.ataOf(b.owner, op.P.token, op.WSOL);
  const { rows: [{ n }] } = await db.query(`SELECT count(*)::int AS n FROM solana_orders WHERE account_id = $1 AND source = $2 AND state IN ('prepared', 'open', 'triggered')`, [account.id, wsol]);
  const ixs = btx.cancelInstructions({ program: b.program, owner: b.owner, budget: b.address, ...(n ? {} : { revoke: wsol, unwrap: wsol }) });
  const bh = await orders.chain.latestBlockhash();
  const c = otx.compile({ payer: b.owner, instructions: ixs, ...bh });
  return {
    note: n ? 'Your wrapped SOL stays approved for your open limit buys.' : 'Your wrapped SOL is unwrapped back into SOL.',
    positions: 'Coins your budget bought stay in your hold and keep their exits until you withdraw them.',
    solana: { transaction: c.transaction, last_valid_block_height: bh.lastValidBlockHeight, bytes: c.bytes },
  };
}

/** The transaction that withdraws a position's coins to the user's own wallet (never blocked). */
async function withdraw(account, positionId) {
  const { rows: [p] } = await db.query(`SELECT p.*, b.program FROM sol_budget_positions p JOIN sol_budgets b ON b.id = p.budget_id WHERE p.id = $1 AND p.account_id = $2`, [positionId, account.id]);
  if (!p) throw refuse('No such position.', 404);
  const [acct] = await orders.chain.accounts([p.address]);
  const pos = acct ? op.decodePosition(orders.chain.dataOf(acct)) : null;
  const w = await btx.withdrawInstructions({ program: p.program, owner: p.owner, token: p.mint, tokenProgram: p.token_program, payer: pos ? pos.payer : null });
  const bh = await orders.chain.latestBlockhash();
  const c = otx.compile({ payer: p.owner, instructions: w.instructions, ...bh });
  return { solana: { transaction: c.transaction, last_valid_block_height: bh.lastValidBlockHeight, bytes: c.bytes } };
}

/** The service's exit settings: changed at any time, no signature. The stop-loss can't be set below the onchain rule. */
async function setExits(account, id, body = {}) {
  const b = await own(account, id);
  const takeProfitX = num(body.take_profit_x, 1.01, 1000, Number(b.take_profit_x), 'take_profit_x');
  const hold = body.max_hold_hours === null || body.max_hold_hours === 0 || body.max_hold_hours === 'off' ? null : num(body.max_hold_hours, 0.1, 720, b.max_hold_hours ? Number(b.max_hold_hours) : DEFAULTS.max_hold_hours, 'max_hold_hours');
  const stop = body.stop_loss_pct === undefined ? b.stop_loss_pct : body.stop_loss_pct === null ? null : num(body.stop_loss_pct, 1, Math.max(1, b.max_loss_bps / 100), b.max_loss_bps / 100, 'stop_loss_pct');
  const { rows: [row] } = await db.query(`UPDATE sol_budgets SET take_profit_x = $2, max_hold_hours = $3, stop_loss_pct = $4 WHERE id = $1 RETURNING *`, [b.id, takeProfitX, hold, stop]);
  return { budget: view(row) };
}

function view(b) {
  return {
    id: b.id, kind: b.kind, state: b.state, address: b.address, owner: b.owner,
    buy_sol: Number(sol(b.per_trade)), day_sol: Number(sol(b.period_max)), buys_per_day: Number(b.max_buys), total_sol: Number(sol(b.total_max)),
    ceiling_sol: Number(sol(b.max_mcap)), max_loss_pct: b.max_loss_bps / 100, valid_until: b.valid_until,
    take_profit_x: Number(b.take_profit_x), max_hold_hours: b.max_hold_hours === null ? null : Number(b.max_hold_hours),
    stop_loss_pct: b.stop_loss_pct === null ? null : Number(b.stop_loss_pct), created_at: b.created_at, confirmed_at: b.confirmed_at,
    // Copies on DEX pools and launchpads too (with the checks service's key), and the least depth of a pool there.
    dex: !!b.checker, min_pool_sol: b.checker ? Number(sol(b.min_liquidity || 0)) : null,
  };
}

/** The user's budgets (with what each may still spend, from the chain), positions and recent trades, and the screen's defaults. */
async function list(account) {
  const cfg = config();
  const { rows: budgets } = await db.query(`SELECT * FROM sol_budgets WHERE account_id = $1 AND state <> 'prepared' ORDER BY created_at DESC LIMIT 10`, [account.id]);
  const { rows: positions } = await db.query(`SELECT * FROM sol_budget_positions WHERE account_id = $1 ORDER BY opened_at DESC LIMIT 50`, [account.id]);
  const { rows: trades } = await db.query(`SELECT t.* FROM sol_budget_trades t JOIN sol_budgets b ON b.id = t.budget_id WHERE b.account_id = $1 ORDER BY t.id DESC LIMIT 30`, [account.id]);
  const out = budgets.map(view);
  const open = out.filter(b => b.state === 'open');
  if (open.length && !cfg.off) {
    const accts = await orders.chain.accounts(open.map(b => b.address)).catch(() => []);
    open.forEach((b, i) => {
      const bud = accts[i] ? op.decodeBudget(orders.chain.dataOf(accts[i])) : null;
      if (bud) { const r = op.budgetRoom(bud, Math.floor(Date.now() / 1000)); b.room = { now_sol: Number(sol(r.amount)), buys_left_today: r.buysLeft, used_today_sol: Number(sol(r.periodUsed)), used_in_all_sol: Number(sol(bud.totalUsed)), source: 'the budget account (Solana RPC), as the program counts it' }; }
    });
  }
  const solUsd = await require('../providers/prices').usdPrice('coingecko:solana').catch(() => null);
  return {
    off: cfg.off || null,
    budgets: out.map(b => ({ ...b, disclosure: disclosure({ totalSol: b.total_sol, daySol: b.day_sol, buySol: b.buy_sol, maxLossPct: b.max_loss_pct, solUsd, kind: b.kind, dex: b.dex, minPoolSol: b.min_pool_sol }) })),
    positions: positions.map(p => ({
      id: Number(p.id), budget_id: p.budget_id, mint: p.mint, symbol: p.symbol, state: p.state, pool: p.pool,
      cost_sol: Number(sol(p.cost)), value_sol: p.last_value === null ? null : Number(sol(p.last_value)), amount: p.amount, decimals: p.decimals,
      opened_at: p.opened_at, exit_reason: p.exit_reason, last_error: p.last_error, closed_at: p.closed_at, venue: p.venue, copy_wallet: p.copy_wallet,
    })),
    trades: trades.map(t => ({ side: t.side, mint: t.mint, state: t.state, reason: t.reason, signature: t.signature, amount_in: t.amount_in, error: t.error, at: t.created_at })),
    defaults: await defaults(),
  };
}

/** Recent snipes, for the screen: what was checked, what passed, what graduated and what was bought. */
async function recent() {
  const { rows } = await db.query(`SELECT mint, symbol, state, reason, checks, recheck, progress_pct, checked_at, migrated_at, fired_at, mcap_at_migration::text AS mcap FROM snipe_candidates WHERE checked_at IS NOT NULL ORDER BY COALESCE(migrated_at, checked_at) DESC LIMIT 30`);
  return rows.map(r => ({ ...r, mcap_sol: r.mcap ? Number(BigInt(r.mcap)) / 1e9 : null, mcap: undefined }));
}

module.exports = {
  DEFAULTS, CHANNEL, COPY_CHANNEL, EXIT_CHANNEL, COPY_MAX_AGE_S, STOP_MARGIN_PCT, config, onEvent, checkCoin, runChecks, recheck, fire, exits, exitReason, marketOf, confirmTrades, closeChecks, reconcile, tick, listen, unlisten,
  onFollowedBuy, copySellSignal, fireCopy,
  prepare, confirm, cancel, withdraw, setExits, list, recent, defaults, disclosure, migrationMcap,
};
