/**
 * Which followed traders a live copy-trading feed covers, and since when (GMX, Polymarket and Hyperliquid's feeds).
 *
 * A trader counts as covered only from the planning pass that took them in while the feed was live, never from when
 * the feed itself went live: one followed after that isn't watched until the next pass, and until then the poll keeps
 * reading them at its own pace, not the backstop's (#203 review).
 */

/** Brings `map` (trader → ms) up to date after a planning pass: new traders from now, gone ones dropped, all of them when not live. */
function update(map, leaders, live, now = Date.now()) {
  if (!live) { map.clear(); return map; }
  for (const l of leaders) if (!map.has(l)) map.set(l, now);
  for (const l of [...map.keys()]) if (!leaders.has(l)) map.delete(l);
  return map;
}

/** For the shared state: { trader: ISO time }. */
const toState = map => Object.fromEntries([...map].map(([l, t]) => [l, new Date(t).toISOString()]));

/**
 * The poll's view: { since, leaders: [...], at: [Date...] } (each trader covered from the later of the feed going live
 * and their own pass), or null while the feed isn't live.
 */
function view(since, entries) {
  if (!since) return null;
  const list = entries.filter(([, t]) => Number.isFinite(t));
  return { since, leaders: list.map(([l]) => l), at: list.map(([, t]) => new Date(Math.max(t, since))) };
}

/** From the streaming instance's shared state (`covered`: { trader: ISO time }). */
const fromState = (since, covered) => view(since, Object.entries(covered || {}).map(([l, t]) => [l, Date.parse(t)]));

/**
 * The SQL that says a trader is due a read (`l` is their leaders row): every `backstop` seconds while the feed covers
 * them, else every `poll` seconds. `p` is the first of four parameter numbers: backstop, poll, traders, their times.
 */
const dueSql = p => `(l.checked_at IS NULL OR l.checked_at < now() - make_interval(secs => $${p})
   OR (l.checked_at < now() - make_interval(secs => $${p + 1})
       AND NOT EXISTS (SELECT 1 FROM unnest($${p + 2}::text[], $${p + 3}::timestamptz[]) c(leader, since)
                        WHERE c.leader = l.leader AND l.checked_at >= c.since)))`;

/** The four parameters for dueSql. */
const dueParams = (cov, backstopMs, pollMs) => [
  (cov ? backstopMs : pollMs) / 1000 - 1, pollMs / 1000 - 1, cov ? cov.leaders : [], cov ? cov.at : [],
];

module.exports = { update, toState, view, fromState, dueSql, dueParams };
