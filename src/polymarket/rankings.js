/**
 * Polymarket traders ranked by RektBull (the owner's wallet rankings plan, 3 December 2026; docs/POLYMARKET.md,
 * "Top traders"): over the last 24 hours, 7, 30 and 90 days, from each trader's own positions, by stated rules.
 *
 * Who is read: the top RULES.candidates traders of each of Polymarket's own boards (a day, a week, a month, all time,
 * by profit), and every trader someone on RektBull follows. Each refresh (every RULES.refresh_hours, by the worker)
 * reads their positions from Polymarket's Data API v2 and replaces the boards; a trader whose positions can't be read
 * is left out of that refresh, and the refresh says how many.
 *
 * The rules (score()):
 *   - A market counts in a window when the trader closed their position in it (sold out; Polymarket's CLOSED) in the
 *     window, at Polymarket's realised profit, or when it resolved in the window while they still held it (at the
 *     market's end date; its full result: what the shares are worth at the payout, less what they cost).
 *   - A losing position still held in a market that hasn't resolved counts its loss at today's price in every window,
 *     so holding losers doesn't hide them; a winning one counts only once sold or resolved.
 *   - Ranked: a profit, and at least 3 markets in 24 hours, 5 in 7 days, 10 in 30 days or 20 in 90 days.
 *   - Left out: most markets entered at 95¢ or more (farming near-certain outcomes: a small, steady gain that copying
 *     can't add to), or both outcomes held in many markets (market making).
 *   - Marked "Consistent" when on the 7-, 30- and 90-day boards at once; "One big win" when one market made over half
 *     the profit.
 *   - Combo positions (Polymarket's multi-leg bets) aren't counted.
 *
 * What a copier would have made isn't worked out on Polymarket (RektBull doesn't follow every trader's fills as they
 * happen); the board says so. Public facts about public traders, not about RektBull's users; only the latest refresh
 * is kept.
 */
const db = require('../config/db');
const env = require('../config/env');
const logger = require('../config/logger');
const pm = require('../providers/polymarket');

const WINDOWS = { '24h': 1, '7d': 7, '30d': 30, '90d': 90 }; // days
const RULES = {
  min_markets: { '24h': 3, '7d': 5, '30d': 10, '90d': 20 },
  candidates: 100, // from each of Polymarket's four boards
  max_traders: 400,
  pages: 4, // of 500 positions, per status
  near_certain_price: 0.95,
  near_certain_share: 0.5,
  both_sides_share: 0.3,
  one_big_win_pct: 50,
  refresh_hours: 6,
  top: 50,
};
const LOCK_ID = 727006; // one refresh at a time (Polymarket copy 727005)
const ADDRESS = /^0x[0-9a-f]{40}$/;
const PERIODS = ['day', 'week', 'month', 'all'];
const round2 = x => Math.round(x * 100) / 100;

/** The time a resolved, still-held position counts at: its market's end date (no later than now), else its last trade. */
function resolvedAt(p, now) {
  const end = p.end_date && p.end_date !== '1970-01-01' ? Math.floor(Date.parse(`${p.end_date}T23:59:59Z`) / 1000) : 0;
  return Math.min(now, Math.max(Number(p.last_event_at) || 0, end || 0)) || now;
}

/**
 * One trader's boards from their positions (open: Polymarket's OPEN, with resolved-but-held ones; closed: CLOSED), at
 * `now` (unix seconds). Returns { [window]: stats } with `left_out` set to why, when the rules leave them out.
 */
function score({ open = [], closed = [] }, now = Math.floor(Date.now() / 1000)) {
  const counted = []; // { t, pnl, cost, price, cond, outcome }
  const openLoss = [];
  for (const p of closed) {
    counted.push({ t: Number(p.last_event_at) || 0, pnl: Number(p.realized_pnl) || 0, cost: Number(p.total_cost_usdc) || 0, price: Number(p.avg_price) || 0, cond: p.condition_id, outcome: p.outcome_index });
  }
  for (const p of open) {
    if (p.redeemable) { // resolved, still held: its full result
      counted.push({ t: resolvedAt(p, now), pnl: Number(p.total_pnl) || 0, cost: Number(p.total_cost_usdc) || 0, price: Number(p.avg_price) || 0, cond: p.condition_id, outcome: p.outcome_index });
    } else {
      const loss = Math.min(0, Number(p.unrealized_pnl) || 0);
      if (loss < 0) openLoss.push(loss);
      // Not a market closed, but it shows which outcomes they hold (both, in market making).
      counted.push({ t: Number(p.last_event_at) || 0, pnl: 0, cost: 0, price: Number(p.avg_price) || 0, cond: p.condition_id, outcome: p.outcome_index, held: true });
    }
  }
  const heldLoss = openLoss.reduce((a, b) => a + b, 0);
  const out = {};
  for (const [w, days] of Object.entries(WINDOWS)) {
    const from = now - days * 86400;
    const rows = counted.filter(r => r.t >= from && !r.held);
    const sides = counted.filter(r => r.t >= from);
    const realised = rows.reduce((a, r) => a + r.pnl, 0);
    const cost = rows.reduce((a, r) => a + r.cost, 0);
    const wins = rows.filter(r => r.pnl > 0);
    const won = wins.reduce((a, r) => a + r.pnl, 0);
    const lost = -rows.filter(r => r.pnl <= 0).reduce((a, r) => a + r.pnl, 0);
    const profit = realised + heldLoss;
    const best = rows.reduce((a, r) => Math.max(a, r.pnl), 0);
    const conds = new Map();
    for (const r of sides) { if (!conds.has(r.cond)) conds.set(r.cond, new Set()); conds.get(r.cond).add(r.outcome); }
    const bothSides = conds.size ? [...conds.values()].filter(s => s.size > 1).length / conds.size : 0;
    const nearCertain = rows.length ? rows.filter(r => r.price >= RULES.near_certain_price).length / rows.length : 0;
    const s = {
      profit_usd: round2(profit), realised_usd: round2(realised), open_loss_usd: round2(heldLoss),
      return_pct: cost > 0 ? Math.round(profit / cost * 1000) / 10 : null,
      markets: rows.length, wins: wins.length, losses: rows.length - wins.length, win_rate_pct: rows.length ? Math.round(wins.length / rows.length * 100) : null,
      profit_factor: lost > 0 ? round2(won / lost) : null, no_losses: lost === 0 && rows.length > 0,
      best_usd: round2(best), best_share_pct: profit > 0 ? Math.min(100, Math.round(best / profit * 100)) : null,
      avg_cost_usd: rows.length ? round2(cost / rows.length) : null,
      near_certain_pct: Math.round(nearCertain * 100), both_sides_pct: Math.round(bothSides * 100),
    };
    if (rows.length < RULES.min_markets[w]) s.left_out = `fewer than ${RULES.min_markets[w]} markets`;
    else if (nearCertain > RULES.near_certain_share) s.left_out = 'mostly near-certain outcomes (95¢ or more)';
    else if (bothSides > RULES.both_sides_share) s.left_out = 'both outcomes held in many markets (market making)';
    else if (!(profit > 0)) s.left_out = 'no profit';
    out[w] = s;
  }
  return out;
}

/** The traders to read: the top of Polymarket's four boards, and everyone followed on RektBull. { address: name } */
async function candidates() {
  const found = new Map();
  for (const period of PERIODS) {
    try {
      const b = await pm.leaderboard({ period, limit: RULES.candidates });
      for (const r of (Array.isArray(b?.data) ? b.data : [])) {
        const a = String(r.user_id || '').toLowerCase();
        if (ADDRESS.test(a) && !found.has(a)) found.set(a, r.user_name || null);
      }
    } catch (err) {
      logger.warn('Polymarket rankings: a board could not be read', { period, error: err.message });
    }
  }
  const { rows } = await db.query(`SELECT DISTINCT leader FROM polymarket_copy_follows WHERE status = 'active'`);
  for (const r of rows) if (!found.has(r.leader)) found.set(r.leader, null);
  return [...found.entries()].slice(0, RULES.max_traders);
}

/**
 * One refresh: reads every candidate and replaces the boards. Returns the run's row. When it fails, or can't read half
 * the traders (Polymarket down), the boards from the last refresh stay, and the run records why.
 */
async function refresh(now = Math.floor(Date.now() / 1000)) {
  const { rows: [run] } = await db.query(`INSERT INTO polymarket_rank_runs DEFAULT VALUES RETURNING id`);
  try {
    return await replace(run, now);
  } catch (err) {
    await db.query(`UPDATE polymarket_rank_runs SET finished_at = now(), error = $2 WHERE id = $1`, [run.id, String(err.message).slice(0, 500)]);
    throw err;
  }
}

async function replace(run, now) {
  const traders = await candidates();
  if (!traders.length) throw new Error('no traders to read: Polymarket\'s boards couldn\'t be read, and nobody is followed');
  const scored = [];
  let unreadable = 0;
  for (const [address, name] of traders) {
    try {
      const [open, closed] = [
        await pm.positionsByStatus(address, { status: 'OPEN', pages: RULES.pages }),
        await pm.positionsByStatus(address, { status: 'CLOSED', start: now - 90 * 86400, pages: RULES.pages }),
      ];
      // Only the wallet asked for: a Polymarket account's other wallets come back on CLOSED, and are read on their own.
      const mine = p => !p.proxy_wallet || String(p.proxy_wallet).toLowerCase() === address;
      scored.push({ address, name: name || open.positions.find(p => p.name)?.name || null, boards: score({ open: open.positions.filter(mine), closed: closed.positions.filter(mine) }, now), partial: !open.complete || !closed.complete });
    } catch (err) {
      unreadable += 1;
      logger.warn('Polymarket rankings: a trader could not be read', { trader: address, error: err.message });
    }
  }
  await db.query(`UPDATE polymarket_rank_runs SET candidates = $2, unreadable = $3 WHERE id = $1`, [run.id, traders.length, unreadable]);
  if (unreadable * 2 > traders.length) throw new Error(`${unreadable} of ${traders.length} traders couldn't be read; the last ranking stays`);
  const boards = {};
  for (const w of Object.keys(WINDOWS)) {
    boards[w] = scored.filter(t => !t.boards[w].left_out).sort((a, b) => b.boards[w].profit_usd - a.boards[w].profit_usd).slice(0, RULES.top);
  }
  const on = ['7d', '30d', '90d'].map(w => new Set(boards[w].map(t => t.address)));
  const client = await db.getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM polymarket_rank_rows');
    for (const [w, list] of Object.entries(boards)) {
      for (let i = 0; i < list.length; i++) {
        const t = list[i];
        const s = t.boards[w];
        const badges = [];
        if (on.every(set => set.has(t.address))) badges.push('consistent');
        if (s.best_share_pct !== null && s.best_share_pct > RULES.one_big_win_pct) badges.push('one_big_win');
        await client.query(`INSERT INTO polymarket_rank_rows (window_name, rank, leader, name, stats, run_id) VALUES ($1, $2, $3, $4, $5, $6)`,
          [w, i + 1, t.address, t.name ? String(t.name).slice(0, 80) : null, JSON.stringify({ ...s, badges, partial: t.partial }), run.id]);
      }
    }
    await client.query(`UPDATE polymarket_rank_runs SET finished_at = now(), candidates = $2, unreadable = $3 WHERE id = $1`, [run.id, traders.length, unreadable]);
    await client.query(`DELETE FROM polymarket_rank_runs WHERE id <> $1 AND id NOT IN (SELECT DISTINCT run_id FROM polymarket_rank_rows)`, [run.id]);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  logger.info('Polymarket rankings refreshed', { traders: traders.length, unreadable });
  const { rows: [done] } = await db.query('SELECT * FROM polymarket_rank_runs WHERE id = $1', [run.id]);
  return done;
}

/** The worker's job: a refresh when the last one is RULES.refresh_hours old (or there's none). One worker at a time. */
async function tick() {
  if (!env.polymarketEnabled || !env.databaseUrl) return null;
  const client = await db.getPool().connect();
  try {
    const { rows: [lock] } = await client.query('SELECT pg_try_advisory_lock($1) AS ok', [LOCK_ID]);
    if (!lock.ok) return null;
    try {
      // A failed refresh is tried again on the next tick, at most once an hour.
      const { rows: [last] } = await db.query(`SELECT finished_at, error FROM polymarket_rank_runs WHERE finished_at IS NOT NULL ORDER BY finished_at DESC LIMIT 1`);
      if (last?.error && Date.now() - new Date(last.finished_at).getTime() < 3600_000) return null;
      if (last && last.error) return await refresh();
      if (last && Date.now() - new Date(last.finished_at).getTime() < RULES.refresh_hours * 3600_000) return null;
      return await refresh();
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]);
    }
  } finally {
    client.release();
  }
}

/** The rules in plain words, shown with the board. */
function describe() {
  const m = RULES.min_markets;
  return [
    `Who is read: the top ${RULES.candidates} traders on each of Polymarket's own boards (a day, a week, a month, all time) and every trader followed on RektBull, every ${RULES.refresh_hours} hours.`,
    'Profit: Polymarket\'s realised profit on each market the trader sold out of in the window, and the full result of each market that resolved in the window while they held it (at its end date).',
    'A losing position still held in a market that hasn\'t resolved counts its loss at today\'s price, in every window: holding losers doesn\'t hide them. A winning one counts only once it\'s sold or resolves.',
    `Ranked: a profit, and at least ${m['24h']} markets in the last 24 hours, ${m['7d']} in 7 days, ${m['30d']} in 30 days or ${m['90d']} in 90 days.`,
    `Left out: traders with most markets entered at ${Math.round(RULES.near_certain_price * 100)}¢ or more (near-certain outcomes), or holding both outcomes in over ${Math.round(RULES.both_sides_share * 100)}% of their markets (market making).`,
    `Marked: "Consistent" when on the 7-, 30- and 90-day boards at once; "One big win" when one market made over ${RULES.one_big_win_pct}% of the profit.`,
    'Not counted: combo positions (multi-leg bets). Not worked out here: what a copier would have made; a copy buys after the trader, at the price then, and a thin market moves.',
    'Past profit says nothing sure about the next trade, and some traders trade to be copied.',
  ];
}

/** A board: { window, computed_at, traders: [...], rules, source }. */
async function board(windowName = '7d') {
  const w = WINDOWS[windowName] ? windowName : '7d';
  const { rows } = await db.query(`SELECT r.rank, r.leader, r.name, r.stats, u.finished_at FROM polymarket_rank_rows r JOIN polymarket_rank_runs u ON u.id = r.run_id WHERE r.window_name = $1 ORDER BY r.rank`, [w]);
  const { rows: [last] } = await db.query(`SELECT finished_at, candidates, unreadable FROM polymarket_rank_runs WHERE finished_at IS NOT NULL AND error IS NULL ORDER BY finished_at DESC LIMIT 1`);
  const { rows: [failed] } = await db.query(`SELECT finished_at, error FROM polymarket_rank_runs WHERE error IS NOT NULL AND finished_at > $1 ORDER BY finished_at DESC LIMIT 1`, [last?.finished_at || new Date(0)]);
  return {
    window: w, days: WINDOWS[w], computed_at: last?.finished_at || null, read: last ? { traders: last.candidates, unreadable: last.unreadable } : null,
    last_failed: failed ? { at: failed.finished_at, why: failed.error } : null,
    traders: rows.map(r => ({ rank: r.rank, address: r.leader, name: r.name, ...r.stats, profile_url: `https://polymarket.com/profile/${r.leader}` })),
    empty_reason: last ? null : (env.polymarketEnabled ? `RektBull's first ranking of Polymarket traders is still being worked out (every ${RULES.refresh_hours} hours).` : 'Polymarket isn\'t switched on on this server.'),
    rules: describe(),
    source: `${pm.SOURCES.data}: /v2/leaderboard (who is read), /v2/positions (OPEN and CLOSED, each trader's own)`,
  };
}

module.exports = { WINDOWS, RULES, score, candidates, refresh, tick, board, describe };
