/**
 * RektBull's boards of Polymarket traders (polymarket/rankings.js): each trader's positions scored per window (markets
 * closed or resolved in it, losing positions still held counted everywhere, winners still held not), the rules that
 * leave traders out, and a refresh that reads Polymarket's boards and the traders followed on RektBull, leaves out those
 * it can't read, and replaces the boards. Polymarket is a stand-in. The database parts need TEST_DATABASE_URL.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const DB = process.env.TEST_DATABASE_URL;
Object.assign(process.env, { JWT_SECRET: 'test-secret', NEW_WALLET_CHECK_CHAINS: '', DATABASE_URL: DB || '', POLYMARKET_ENABLED: 'true' });

const rankings = require('../src/polymarket/rankings');
const pm = require('../src/providers/polymarket');

const NOW = 1_800_000_000; // 08:00 UTC
const DAY = 86400;
let n = 0;
const closed = (t, pnl, { cost = 10, price = 0.5, cond = `c${n++}`, outcome = 0 } = {}) => ({ last_event_at: t, realized_pnl: pnl, total_cost_usdc: cost, avg_price: price, condition_id: cond, outcome_index: outcome });
const held = (t, unrealized, { cond = `c${n++}`, outcome = 0, price = 0.5 } = {}) => ({ last_event_at: t, unrealized_pnl: unrealized, total_pnl: unrealized, total_cost_usdc: 10, avg_price: price, condition_id: cond, outcome_index: outcome, redeemable: false });
const dateOf = t => new Date(t * 1000).toISOString().slice(0, 10);

test('each window counts markets sold or resolved in it; losers still held count everywhere, winners still held don\'t', () => {
  const s = rankings.score({
    closed: [closed(NOW - 3600, 10), closed(NOW - 3 * DAY, -4), closed(NOW - 20 * DAY, 30), closed(NOW - 60 * DAY, 5)],
    open: [
      { ...held(NOW - 50 * DAY, 0), redeemable: true, total_pnl: 8, end_date: dateOf(NOW - 2 * DAY) }, // resolved two days ago, still held
      held(NOW - 10 * DAY, -6), // losing, unresolved: counted in every window
      held(NOW - 10 * DAY, 50), // winning, unresolved: not counted until sold or resolved
    ],
  }, NOW);
  assert.equal(s['24h'].markets, 1); assert.equal(s['24h'].profit_usd, 4); assert.equal(s['24h'].open_loss_usd, -6);
  assert.equal(s['24h'].left_out, 'fewer than 3 markets');
  assert.equal(s['7d'].markets, 3, 'the resolved market counts at its end date'); assert.equal(s['7d'].realised_usd, 14); assert.equal(s['7d'].profit_usd, 8);
  assert.equal(s['30d'].markets, 4); assert.equal(s['30d'].profit_usd, 38);
  const q = s['90d'];
  assert.equal(q.markets, 5); assert.equal(q.realised_usd, 49); assert.equal(q.profit_usd, 43);
  assert.equal(q.wins, 4); assert.equal(q.losses, 1); assert.equal(q.win_rate_pct, 80);
  assert.equal(q.profit_factor, 13.25); assert.equal(q.no_losses, false);
  assert.equal(q.return_pct, 86); assert.equal(q.best_usd, 30); assert.equal(q.best_share_pct, 70);
  assert.equal(q.left_out, 'fewer than 20 markets');
});

test('left out: too few markets, near-certain farming, both sides held, no profit, losers held hiding the profit', () => {
  const week = (k, pnl, o) => Array.from({ length: k }, (_, i) => closed(NOW - (i + 1) * 3600, pnl, o));
  const good = rankings.score({ closed: week(6, 2) }, NOW)['7d'];
  assert.equal(good.left_out, undefined); assert.equal(good.no_losses, true); assert.equal(good.profit_factor, null);
  assert.equal(rankings.score({ closed: week(4, 2) }, NOW)['7d'].left_out, 'fewer than 5 markets');
  assert.match(rankings.score({ closed: [...week(6, 1, { price: 0.97 }), closed(NOW - 60, 1)] }, NOW)['7d'].left_out, /near-certain/);
  const pairs = Array.from({ length: 3 }, (_, i) => [closed(NOW - 3600, 1, { cond: `mm${i}`, outcome: 0 }), closed(NOW - 3600, 1, { cond: `mm${i}`, outcome: 1 })]).flat();
  assert.match(rankings.score({ closed: [...pairs, ...week(3, 1)] }, NOW)['7d'].left_out, /both outcomes/);
  // Both sides still held count too.
  const bothHeld = ['h', 'k', 'm', 'p'].flatMap(cond => [held(NOW - 60, 1, { cond, outcome: 0 }), held(NOW - 60, 1, { cond, outcome: 1 })]);
  assert.match(rankings.score({ closed: week(6, 1), open: bothHeld }, NOW)['7d'].left_out, /both outcomes/, '4 of 10 markets');
  assert.equal(rankings.score({ closed: week(6, -1) }, NOW)['7d'].left_out, 'no profit');
  const hiding = rankings.score({ closed: week(6, 1), open: [held(NOW - 30 * DAY, -10)] }, NOW)['7d'];
  assert.equal(hiding.realised_usd, 6); assert.equal(hiding.profit_usd, -4); assert.equal(hiding.left_out, 'no profit');
});

test('the rules are stated', () => {
  const r = rankings.describe().join(' ');
  for (const s of ['3 markets in the last 24 hours', '20 in 90 days', '95¢', 'Consistent', 'One big win', 'combo', 'copier']) assert.ok(r.includes(s), s);
});

test('a refresh reads the boards and the traders followed, and replaces the rankings', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  t.after(() => db.getPool().end());

  const now = Math.floor(Date.now() / 1000);
  const who = c => '0x' + c.repeat(40);
  const GOOD = who('1'), LUCKY = who('2'), FARMER = who('3'), BROKEN = who('4'), FOLLOWED = who('5');
  const hoursAgo = h => now - h * 3600;
  const positions = {
    [GOOD]: [1, 2, 3].map(h => closed(hoursAgo(h), 5)).concat(Array.from({ length: 30 }, (_, i) => closed(now - (1 + 3 * i) * DAY - 3600, 5))),
    [LUCKY]: [closed(hoursAgo(30), 100), ...[31, 32, 33, 34].map(h => closed(hoursAgo(h), -1))],
    [FARMER]: Array.from({ length: 8 }, (_, i) => closed(hoursAgo(i + 1), 1, { price: 0.98 })),
    [FOLLOWED]: Array.from({ length: 5 }, (_, i) => closed(hoursAgo(40 + i), 2)),
  };
  const real = { leaderboard: pm.leaderboard, positionsByStatus: pm.positionsByStatus };
  t.after(() => Object.assign(pm, real));
  const asked = [];
  pm.leaderboard = async ({ period }) => {
    if (period === 'day') throw new pm.PolymarketUnavailable('data', 'HTTP 503');
    return { data: [GOOD, LUCKY, FARMER, BROKEN].map((a, i) => ({ user_id: a.toUpperCase().replace('0X', '0x'), user_name: `Trader ${i + 1}`, rank: i + 1 })) };
  };
  pm.positionsByStatus = async (wallet, { status, start }) => {
    asked.push({ wallet, status, start });
    if (wallet === BROKEN) throw new pm.PolymarketUnavailable('data', 'HTTP 500');
    return { positions: status === 'CLOSED' ? positions[wallet] || [] : [], complete: true };
  };

  const empty = await rankings.board('7d');
  assert.equal(empty.traders.length, 0); assert.match(empty.empty_reason, /still being worked out/);

  const { rows: [acct] } = await db.query(`INSERT INTO accounts (wallet) VALUES ($1) RETURNING id`, [who('a')]);
  await db.query(`INSERT INTO polymarket_copy_follows (id, account_id, leader, order_usd) VALUES ($1, $2, $3, 10)`, [crypto.randomUUID(), acct.id, FOLLOWED]);

  const run = await rankings.refresh();
  assert.equal(run.candidates, 5); assert.equal(run.unreadable, 1); assert.ok(run.finished_at);
  const closedAsk = asked.find(a => a.wallet === GOOD && a.status === 'CLOSED');
  assert.ok(Math.abs(closedAsk.start - (now - 90 * DAY)) < 60, 'closed positions from 90 days ago');

  const week = await rankings.board('7d');
  assert.deepEqual(week.traders.map(x => x.address), [LUCKY, GOOD, FOLLOWED], 'by profit; the farmer and the unreadable trader left out');
  assert.equal(week.traders[0].name, 'Trader 2'); assert.equal(week.traders[0].profit_usd, 96);
  assert.deepEqual(week.traders[0].badges, ['one_big_win']);
  assert.deepEqual(week.traders[1].badges, ['consistent']); assert.equal(week.traders[1].markets, 5);
  assert.equal(week.traders[2].name, null, 'followed on RektBull, not on Polymarket\'s boards');
  assert.deepEqual(week.read, { traders: 5, unreadable: 1 });
  assert.match(week.source, /Data API v2/);
  assert.equal(week.traders[0].profile_url, `https://polymarket.com/profile/${LUCKY}`);
  for (const w of ['24h', '30d', '90d']) assert.deepEqual((await rankings.board(w)).traders.map(x => x.address), [GOOD], w);

  // A second refresh replaces the first; only the latest is kept.
  positions[FOLLOWED] = [];
  const again = await rankings.refresh();
  assert.deepEqual((await rankings.board('7d')).traders.map(x => x.address), [LUCKY, GOOD]);
  const { rows: runs } = await db.query('SELECT id FROM polymarket_rank_runs');
  assert.deepEqual(runs.map(r => Number(r.id)), [Number(again.id)]);
  assert.equal(await rankings.tick(), null, 'not again within 6 hours');

  // Polymarket down for most traders: the refresh fails, says why, and the last boards stay.
  const down = new Set([GOOD, LUCKY, FARMER]);
  const reading = pm.positionsByStatus;
  pm.positionsByStatus = async (wallet, o) => { if (down.has(wallet)) throw new pm.PolymarketUnavailable('data', 'HTTP 503'); return reading(wallet, o); };
  await assert.rejects(rankings.refresh(), /4 of 5 traders couldn't be read; the last ranking stays/);
  const kept = await rankings.board('7d');
  assert.deepEqual(kept.traders.map(x => x.address), [LUCKY, GOOD]);
  assert.equal(new Date(kept.computed_at).getTime(), new Date(again.finished_at).getTime());
  assert.match(kept.last_failed.why, /couldn't be read/);
  assert.equal(await rankings.tick(), null, 'a failed refresh is tried again after an hour');
  pm.positionsByStatus = reading;

  // The page's route: public, and a window it doesn't know is refused.
  const server = require('../src/app').createApp().listen(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const ok = await fetch(`${base}/v1/polymarket/rankings?window=90d`);
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(body.window, '90d'); assert.equal(body.traders[0].address, GOOD); assert.ok(body.rules.length >= 6);
  const bad = await fetch(`${base}/v1/polymarket/rankings?window=1y`);
  assert.equal(bad.status, 400); assert.equal((await bad.json()).error, 'bad_window');
});
