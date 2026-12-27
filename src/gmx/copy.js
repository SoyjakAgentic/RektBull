/**
 * Following GMX traders (docs/WALLET_TRACKER.md, "GMX traders"; docs/GMX.md, "Following traders").
 *
 * A user follows a GMX v2 account on Arbitrum (from RektBull's board of GMX traders, gmx/rankings.js, or any address).
 * RektBull reads each followed trader's positions from GMX's Reader onchain, in the worker (one Multicall3 call per 25
 * traders): the moment GMX logs one of their positions changing (gmx/copyStream.js, the live feed, readNow), and every
 * GMX_COPY_POLL_MS (every GMX_COPY_BACKSTOP_MS while the feed is live). A position is a market, a collateral token and a side:
 *
 *   - one that wasn't there at the last read is an open; one that's gone is a close. Adds, partial closes and a close
 *     and reopen between two reads aren't signals. What the trader held at the first read is the starting point.
 *   - A read that fails is never taken as anything: the next one covers it. A read from an older Arbitrum block than
 *     the last one (two reads can reach nodes a block apart) is never compared: it's left for the next.
 *
 * Each open or close goes to the follower's alert channels and to the GMX page, where a one-tap copy is an order the
 * user's own wallet signs and sends (gmx/orders.js), exactly as on the page: it pays only the user's wallet, carries
 * the same UI fee as any other GMX order there, and asks only an approval of exactly its USDC to GMX's Router.
 *
 *   - A copied open is the same market and side, with the follow's collateral, at the trader's leverage capped by the
 *     follow's (and by GMX's and RektBull's limits), with the follow's stop-loss. It's refused once the price has moved
 *     more than the follow's max_drift_pct against the user since the trader's entry, once the trader has closed it,
 *     and after OPEN_MAX_AGE_S.
 *   - A copied close closes the user's own position in that market and side (USDC collateral), within CLOSE_MAX_AGE_S.
 *
 * One tap each, unless the user chose to copy a trader automatically (the follow's `automatic`): then, while their
 * automatic GMX approval is on, gmx/auto.js sends the copies with that approval's key, within its terms. Nothing here
 * sends. Following and copying opens can be paused
 * (admin service gmx_copy, and gmx); alerts of closes, copying a close and stopping a follow never are.
 */
const crypto = require('crypto');
const db = require('../config/db');
const coverage = require('../lib/feedCoverage');
const env = require('../config/env');
const logger = require('../config/logger');
const services = require('../admin/services');
const gmx = require('../providers/gmx');
const C = require('./constants');
const chain = require('./chain');
const markets = require('./markets');
const orders = require('./orders');

const MAX_FOLLOWS = 10; // traders one account may follow at once
const LOCK_ID = 727007; // one reader at a time (each lock's number is its own: test/advisoryLocks.test.js)
const OPEN_MAX_AGE_S = 3600; // an open is offered as a copy for an hour
const CLOSE_MAX_AGE_S = 86400; // a close for a day
const MIN_COLLATERAL = 5;

class CopyRefused extends Error {
  constructor(message, status = 400, code = 'bad_request') { super(message); this.status = status; this.code = code; }
}
const no = (m, status, code) => { throw new CopyRefused(m, status, code); };
const lower = a => String(a || '').toLowerCase();
const short = a => `${a.slice(0, 6)}…${a.slice(-4)}`;
const num = x => (x === null || x === undefined ? null : Number(x));
const isAddress = a => /^0x[0-9a-fA-F]{40}$/.test(String(a || ''));
const posKey = p => `${p.market}|${p.collateral_token}|${p.is_long}`;
const usdFmt = v => `$${Math.round(v).toLocaleString('en-US')}`;
/** A price as a plain decimal string with about 8 significant digits (no exponent: orders.units reads it). */
const priceText = p => p.toFixed(Math.min(20, Math.max(0, 7 - Math.floor(Math.log10(p)))));

function whyOff() {
  if (!env.gmxEnabled) return 'GMX perps aren\'t switched on on this server yet.';
  return null;
}

function status() {
  const off = whyOff();
  return {
    enabled: !off, why_off: off, max_follows: MAX_FOLLOWS, poll_seconds: env.gmxCopyPollMs / 1000,
    open_max_age_minutes: OPEN_MAX_AGE_S / 60, close_max_age_hours: CLOSE_MAX_AGE_S / 3600,
    how: `${require('./copyStream').configured() ? 'RektBull reads each trader\'s positions from GMX\'s contracts the moment GMX logs a change to one, usually within a few seconds, and' : 'RektBull reads each trader\'s positions from GMX\'s contracts'} every ${env.gmxCopyPollMs / 1000} seconds${require('./copyStream').configured() ? ' while that feed is down' : ''}. A new position is an open; a position gone is a close. Adds and partial closes aren't copied, nor anything the trader held before you followed them.`,
    one_tap: 'A copy is an order your own wallet signs and sends to GMX, like any other on this page, with RektBull\'s usual GMX fee. It opens the same market and side with your collateral, at the trader\'s leverage up to your cap, with your stop-loss.',
    doesnt_copy: `An open once the price has moved more than your limit against you since the trader's entry (it isn't chased), once the trader has closed it, or after ${OPEN_MAX_AGE_S / 60} minutes; a market RektBull's page doesn't trade (copy it on GMX itself).`,
    never_automatic: 'Nothing is copied for you unless you choose to copy a trader automatically and turn automatic GMX trading on (below), within the limits you sign; otherwise each copy is yours to sign.',
    not_advice: 'RektBull doesn\'t vet traders: any account can be followed. Past results don\'t predict future ones. Perpetuals can lose all the collateral in a position. Not financial advice.',
    source: C.SOURCE,
  };
}

const presentFollow = f => f && ({
  id: f.id, leader: f.leader, label: f.label, alerts: f.alerts, collateral_usdc: num(f.collateral_usdc), max_leverage: num(f.max_leverage),
  stop_loss_pct: num(f.stop_loss_pct), max_drift_pct: num(f.max_drift_pct), automatic: f.automatic === true, status: f.status, stop_reason: f.stop_reason, created_at: f.created_at, stopped_at: f.stopped_at,
});
const presentSignal = s => ({
  id: Number(s.id), leader: s.leader, kind: s.kind, market: s.market, symbol: s.symbol, name: s.name, side: s.is_long ? 'long' : 'short',
  collateral_token: s.collateral_token, size_usd: num(s.size_usd), entry_price: num(s.entry_price), leverage: num(s.leverage),
  seen_at: s.seen_at, traded_here: !!s.symbol,
  closed_since: s.closed_since === undefined ? undefined : !!s.closed_since,
});

/* ── following ── */

const FOLLOW_LIQ_MARGIN_PCT = 1; // GMX's minimum collateral factor on its main markets (0.5%) plus orders.LIQ_FEE_MARGIN_PCT

function checkSettings(body, prev = null) {
  const pick = (k, d) => (body[k] === undefined || body[k] === '' ? (prev ? prev[k] : d) : body[k]);
  const collateral = Number(pick('collateral_usdc', 20));
  if (!(collateral >= MIN_COLLATERAL && collateral <= 100000)) no(`collateral_usdc must be ${MIN_COLLATERAL} to 100,000 (USDC for each copy).`);
  const lev = Number(pick('max_leverage', 5));
  if (!(lev >= 1.1 && lev <= env.gmxMaxLeverage)) no(`max_leverage must be 1.1 to ${env.gmxMaxLeverage}.`);
  let sl = pick('stop_loss_pct', 10);
  if (sl !== null) {
    sl = Number(sl);
    // It must trigger before GMX liquidates, at the most leverage a copy can use: GMX liquidates once what's left of the
    // collateral is under its minimum collateral factor of the size, before its fees, so well short of 100 / leverage
    // (GX2-7). FOLLOW_LIQ_MARGIN_PCT covers that on GMX's main markets; a market that needs more has the stop-loss
    // brought in when it's placed (orders.stopRoomPct).
    const most = 100 / lev - FOLLOW_LIQ_MARGIN_PCT;
    if (!(sl >= 0.5 && sl < most)) no(`stop_loss_pct must be at least 0.5 and under ${Math.floor(most * 100) / 100} at up to ${lev}× (GMX liquidates before a ${Math.floor(10000 / lev) / 100}% move), or null for none.`);
  }
  const drift = Number(pick('max_drift_pct', 1));
  if (!(drift >= 0.1 && drift <= 10)) no('max_drift_pct must be 0.1 to 10 (how far the price may have moved against you since the trader\'s entry).');
  const alerts = pick('alerts', true);
  if (typeof alerts !== 'boolean') no('alerts must be true or false.');
  const label = pick('label', null);
  if (label !== null && (typeof label !== 'string' || label.length > 40)) no('label must be text of at most 40 characters.');
  // Copied automatically under the account's automatic GMX approval (gmx/auto.js), while it's on; otherwise one tap each.
  const automatic = pick('automatic', false);
  if (typeof automatic !== 'boolean') no('automatic must be true or false.');
  return { collateral_usdc: Math.round(collateral * 100) / 100, max_leverage: Math.round(lev * 10) / 10, stop_loss_pct: sl, max_drift_pct: drift, alerts, label: label ? label.trim() || null : null, automatic };
}

const SETTINGS = ['label', 'alerts', 'collateral_usdc', 'max_leverage', 'stop_loss_pct', 'max_drift_pct', 'automatic'];

/** Starts following a GMX trader. */
async function follow(account, body = {}) {
  const off = whyOff();
  if (off) no(off, 503, 'not_enabled');
  if (await services.isPaused('gmx_copy')) no('New follows of GMX traders are paused by RektBull for now.', 503, 'paused');
  if (!isAddress(body.leader)) no('The trader must be a GMX account on Arbitrum: 0x and 40 hex characters.');
  const leader = lower(body.leader);
  if (leader === lower(account.wallet)) no('That\'s your own account.');
  if (env.gmxUiFeeReceiver && leader === env.gmxUiFeeReceiver) no('That address is RektBull\'s own.');
  const s = checkSettings(body);
  const { rows: mine } = await db.query(`SELECT leader FROM gmx_copy_follows WHERE account_id = $1 AND status = 'active'`, [account.id]);
  if (mine.some(f => f.leader === leader)) no('You already follow this trader.', 409, 'already_following');
  if (mine.length >= MAX_FOLLOWS) no(`You can follow up to ${MAX_FOLLOWS} GMX traders at once. Stop one first.`, 409, 'too_many_follows');
  const { rows: watched } = await db.query(`SELECT DISTINCT leader FROM gmx_copy_follows WHERE status = 'active'`);
  if (!watched.some(w => w.leader === leader) && watched.length >= env.gmxCopyMaxLeaders) {
    no(`RektBull is reading as many GMX traders as it can for now (${env.gmxCopyMaxLeaders}). Follow one that others already follow, or try again later.`, 503, 'copy_full');
  }
  const f = await db.tx(async c => {
    await c.query('INSERT INTO gmx_copy_leaders (leader) VALUES ($1) ON CONFLICT (leader) DO NOTHING', [leader]);
    const { rows: [r] } = await c.query(
      `INSERT INTO gmx_copy_follows (id, account_id, leader, label, alerts, collateral_usdc, max_leverage, stop_loss_pct, max_drift_pct, automatic)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
      [crypto.randomUUID(), account.id, leader, s.label, s.alerts, s.collateral_usdc, s.max_leverage, s.stop_loss_pct, s.max_drift_pct, s.automatic]);
    return r;
  });
  return { follow: presentFollow(f), note: 'Only what the trader opens or closes from now on is offered, never what they already hold.' };
}

async function load(account, id) {
  const { rows: [f] } = /^[0-9a-f-]{36}$/.test(String(id)) ? await db.query('SELECT * FROM gmx_copy_follows WHERE id = $1 AND account_id = $2', [id, account.id]) : { rows: [] };
  if (!f) no('No such follow.', 404, 'not_found');
  return f;
}

async function update(account, id, body = {}) {
  await load(account, id);
  // Read, checked and written under the row's lock: settings that limit each other (the stop-loss under 100 / leverage)
  // are checked against the row as it is, never against a copy another change has replaced meanwhile.
  return db.tx(async c => {
    const { rows: [f] } = await c.query('SELECT * FROM gmx_copy_follows WHERE id = $1 AND account_id = $2 FOR UPDATE', [id, account.id]);
    if (!f || f.status !== 'active') no('This follow has stopped: follow the trader again to start over.', 409, 'stopped');
    const s = checkSettings(body, presentFollow(f));
    // Only the settings this request names are written.
    const given = SETTINGS.filter(k => body[k] !== undefined && body[k] !== '');
    if (!given.length) return { follow: presentFollow(f) };
    const { rows: [r] } = await c.query(
      `UPDATE gmx_copy_follows SET ${given.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1 RETURNING *`,
      [id, ...given.map(k => s[k])]);
    return { follow: presentFollow(r) };
  });
}

/** Stops following. Never blocked; positions the user opened stay theirs. */
async function stop(account, id) {
  const f = await load(account, id);
  if (f.status !== 'active') return { follow: presentFollow(f) };
  const { rows: [r] } = await db.query(`UPDATE gmx_copy_follows SET status = 'stopped', stop_reason = 'Stopped by you.', stopped_at = now() WHERE id = $1 RETURNING *`, [id]);
  return { follow: presentFollow(r), note: 'Positions you opened stay open in your wallet: close them on this page when you choose.' };
}

/* ── reading the traders ── */

/** GMX's prices now, per token (lower case): dollars per whole token, and the token's decimals. */
async function tokenPrices() {
  const [toks, ticks] = await Promise.all([gmx.tokens(), gmx.tickers()]);
  const dec = new Map(toks.map(t => [lower(t.address), Number(t.decimals)]));
  const out = new Map();
  for (const t of ticks) {
    const a = lower(t.tokenAddress); const d = dec.get(a);
    if (!Number.isInteger(d)) continue;
    try { out.set(a, { usd: (markets.priceUsd(BigInt(t.minPrice), d) + markets.priceUsd(BigInt(t.maxPrice), d)) / 2, decimals: d }); } catch { /* unpriced */ }
  }
  return out;
}

/** What a signal says about a position, from GMX's markets and prices now: symbol, name, entry, leverage. */
function describe(p, ctx) {
  const m = ctx.traded.get(p.market) || null;
  const size = C.toNumber(p.size_usd, 30);
  const entry = m && BigInt(p.size_tokens) > 0n ? size / C.toNumber(p.size_tokens, m.index_decimals) : null;
  const col = ctx.prices.get(p.collateral_token);
  const colUsd = col ? C.toNumber(p.collateral_amount ?? p.collateral, col.decimals) * col.usd : null;
  return {
    symbol: m?.symbol || null, name: m?.name || ctx.names.get(p.market) || null, size_usd: Math.round(size * 100) / 100,
    entry_price: entry, leverage: colUsd > 0 ? Math.round(size / colUsd * 100) / 100 : null,
  };
}

/** Markets RektBull trades must be read (a failure throws: an unread market isn't an untraded one); names and prices may not be. */
async function context() {
  const [traded, prices, all] = await Promise.all([
    markets.read(), tokenPrices().catch(() => new Map()), gmx.markets().catch(() => []),
  ]);
  return { traded: new Map(traded.map(m => [m.market, m])), prices, names: new Map(all.map(m => [lower(m.marketToken), m.name])) };
}

async function saveSnapshot(c, leader, positions, block) {
  await c.query('DELETE FROM gmx_copy_leader_positions WHERE leader = $1', [leader]);
  for (const p of positions) {
    await c.query(
      `INSERT INTO gmx_copy_leader_positions (leader, market, collateral_token, is_long, size_usd, size_tokens, collateral, increased_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [leader, p.market, p.collateral_token, p.is_long, p.size_usd.toString(), p.size_tokens.toString(), p.collateral_amount.toString(), p.increased_at]);
  }
  await c.query('UPDATE gmx_copy_leaders SET read_at = now(), read_block = $2, error = NULL WHERE leader = $1', [leader, block]);
}

/**
 * An alert to each follower of the trader, for each signal; then the signal is marked alerted. A signal recorded but not
 * yet alerted (the worker stopped, or this failed) is tried again on each pass for an hour; each alert's dedupe key
 * keeps it from reaching anyone twice. Closes are never held back by a pause.
 */
async function alert(signals) {
  const leaders = [...new Set(signals.map(s => s.leader))];
  const { rows: follows } = await db.query(`SELECT * FROM gmx_copy_follows WHERE leader = ANY($1) AND status = 'active' AND alerts`, [leaders]);
  const raise = require('../services/myAgents').raise;
  for (const s of signals) {
    for (const f of follows.filter(x => x.leader === s.leader)) {
      // An open from before this user followed isn't theirs to copy (GMX's time is the block's, in whole seconds).
      if (s.kind === 'open' && Number(s.opened_at) < followedAt(f)) continue;
      const who = f.label || short(s.leader);
      const what = `${s.is_long ? 'long' : 'short'} on ${s.symbol || s.name || short(s.market)}`;
      const title = s.kind === 'open'
        ? `${who} opened a ${what}: ${usdFmt(Number(s.size_usd))}${s.leverage ? ` at ${Number(s.leverage)}×` : ''}${s.entry_price ? `, entry ${Number(Number(s.entry_price).toPrecision(6))}` : ''}`
        : `${who} closed their ${what} (${usdFmt(Number(s.size_usd))})`;
      await raise(f.account_id, [{
        kind: 'gmx_copy', severity: 'medium', wallet: s.leader, dedupe: `gmxcopy:${s.id}`, title,
        detail: {
          leader: s.leader, signal_id: Number(s.id), kind: s.kind, link: `/gmx?signal=${s.id}#copy-card`,
          reasons: [{ text: s.symbol ? 'Review and copy it on the GMX page: your wallet signs.' : 'RektBull\'s GMX page doesn\'t trade this market: copy it on GMX itself if you want to.', source: C.SOURCE }],
        },
      }]);
    }
    await db.query('UPDATE gmx_copy_signals SET alerted_at = now() WHERE id = $1', [s.id]);
  }
}

/**
 * Compares each trader read now (Map(leader -> { positions, block }), chain.positionsMany) with their last read; records
 * and alerts the opens and closes. `via`: how the read came ('feed': the live feed; 'poll'). A read from an older block
 * than the last is skipped, left as it was.
 */
async function compare(read, { via = 'poll' } = {}) {
  const leaders = [...read.keys()];
  if (!leaders.length) return [];
  const { rows: known } = await db.query('SELECT leader, read_at, read_block FROM gmx_copy_leaders WHERE leader = ANY($1)', [leaders]);
  const { rows: before } = await db.query('SELECT * FROM gmx_copy_leader_positions WHERE leader = ANY($1)', [leaders]);
  let ctx = null;
  const fresh = [];
  for (const { leader, read_at: readAt, read_block: readBlock } of known) {
    const { positions, block } = read.get(leader);
    if (readBlock !== null && Number(readBlock) > block) continue; // an older state than the snapshot: never compared
    const now = positions.filter(p => p.size_usd > 0n);
    if (readAt) {
      const prev = before.filter(p => p.leader === leader);
      const nowKeys = new Set(now.map(posKey));
      const prevKeys = new Set(prev.map(posKey));
      const changes = [
        ...prev.filter(p => !nowKeys.has(posKey(p))).map(p => ({ kind: 'close', p: { ...p, size_usd: BigInt(p.size_usd), size_tokens: BigInt(p.size_tokens), collateral_amount: BigInt(p.collateral) } })),
        ...now.filter(p => !prevKeys.has(posKey(p))).map(p => ({ kind: 'open', p })),
      ];
      if (changes.length && !ctx) {
        try { ctx = await context(); } catch (err) {
          // Without GMX's markets, a change can't be described: the snapshot is left as it was, so the next read sees it again.
          await db.query('UPDATE gmx_copy_leaders SET error = $2 WHERE leader = $1', [leader, `GMX's markets couldn't be read just now (${String(err.message).slice(0, 100)}); tried again next read`]);
          continue;
        }
      }
      for (const { kind, p } of changes) {
        const d = describe(p, ctx);
        const { rows } = await db.query(
          `INSERT INTO gmx_copy_signals (leader, kind, market, symbol, name, collateral_token, is_long, size_usd, entry_price, leverage, opened_at, via)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) ON CONFLICT (leader, market, collateral_token, is_long, kind, opened_at) DO NOTHING RETURNING *`,
          [leader, kind, p.market, d.symbol, d.name, p.collateral_token, p.is_long, d.size_usd, d.entry_price === null ? null : d.entry_price.toPrecision(12), d.leverage, Number(p.increased_at), via]);
        if (rows.length) fresh.push(rows[0]);
      }
    }
    // Saved after the signals: should this stop partway, the next read sees the same change, and the signal's key
    // keeps it from being recorded twice.
    await db.tx(c => saveSnapshot(c, leader, now, block));
  }
  if (fresh.length) logger.info('GMX traders read', { signals: fresh.length });
  // Every signal of these traders not yet alerted, this pass's and any an earlier pass recorded but didn't alert.
  const { rows: pending } = await db.query(
    `SELECT * FROM gmx_copy_signals WHERE leader = ANY($1) AND alerted_at IS NULL AND seen_at > now() - interval '1 hour' ORDER BY id`, [leaders]);
  if (pending.length) await alert(pending).catch(err => logger.warn('GMX copy alerts failed; tried again next pass', { error: err.message }));
  // The automatic copies of these traders' recent signals (each queued once, so a pass that stopped partway loses none).
  await require('./auto').queueRecent(leaders).catch(err => logger.warn('GMX automatic copies not queued; tried again next pass', { error: err.message }));
  return fresh;
}

/**
 * One pass of the worker: the traders due a read, the least recently checked first, in one onchain read per 25: every
 * GMX_COPY_POLL_MS, or every GMX_COPY_BACKSTOP_MS for a trader checked since the live feed went live (it reads them as
 * their positions change).
 */
async function tick() {
  if (whyOff() || !env.databaseUrl) return [];
  const client = await db.getPool().connect();
  try {
    const { rows: [lock] } = await client.query('SELECT pg_try_advisory_lock($1) AS ok', [LOCK_ID]);
    if (!lock.ok) return [];
    try {
      // The traders the feed covers, each since the pass that subscribed them (null: it isn't live). One checked before
      // then, or not subscribed yet, is read at the poll's pace (lib/feedCoverage.js).
      const cov = await require('./copyStream').covering().catch(() => null);
      const { rows } = await db.query(
        `SELECT l.leader FROM gmx_copy_leaders l
         WHERE EXISTS (SELECT 1 FROM gmx_copy_follows f WHERE f.leader = l.leader AND f.status = 'active')
           AND ${coverage.dueSql(2)}
         ORDER BY l.checked_at NULLS FIRST LIMIT $1`,
        [env.gmxCopyMaxLeaders, ...coverage.dueParams(cov, env.gmxCopyBackstopMs, env.gmxCopyPollMs)]);
      if (!rows.length) return [];
      const leaders = rows.map(r => r.leader);
      await db.query('UPDATE gmx_copy_leaders SET checked_at = now() WHERE leader = ANY($1)', [leaders]);
      const read = await chain.positionsMany(leaders);
      const unread = leaders.filter(l => !read.has(l));
      if (unread.length) await db.query('UPDATE gmx_copy_leaders SET error = $2 WHERE leader = ANY($1)', [unread, 'GMX\'s Reader couldn\'t be read for this trader just now']);
      return await compare(read);
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]);
    }
  } finally {
    client.release();
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms).unref?.());

/**
 * The live feed's read (gmx/copyStream.js): `due` is Map(leader -> the Arbitrum block GMX logged their position change
 * in). Waits its turn with the poll (the same lock: one reader at a time, at most LOCK_WAIT_MS), then reads them in one
 * call per 25. A trader read at an older block than their log (the node a block behind the one that pushed it) is read
 * again, every FEED_RETRY_MS, for up to FEED_READ_FOR_MS; then left to the poll. Returns the signals recorded.
 */
const LOCK_WAIT_MS = 10_000;
const FEED_RETRY_MS = 400;
const FEED_READ_FOR_MS = 8000;
async function readNow(due) {
  if (whyOff() || !env.databaseUrl || !due.size) return [];
  const client = await db.getPool().connect();
  let locked = false;
  try {
    await client.query(`SET lock_timeout = '${LOCK_WAIT_MS}ms'`);
    try { await client.query('SELECT pg_advisory_lock($1)', [LOCK_ID]); locked = true; } catch (err) {
      logger.warn('GMX copy feed: the poll held the read lock too long; the poll reads them', { error: err.message });
      return [];
    } finally { await client.query('RESET lock_timeout').catch(() => {}); }
    const { rows } = await db.query(`SELECT DISTINCT leader FROM gmx_copy_follows WHERE status = 'active' AND leader = ANY($1)`, [[...due.keys()]]);
    let left = new Map(rows.map(r => [r.leader, due.get(r.leader)]));
    const out = [];
    const until = Date.now() + FEED_READ_FOR_MS;
    while (left.size) {
      const leaders = [...left.keys()];
      const read = await chain.positionsMany(leaders);
      const ready = new Map([...read].filter(([l, r]) => r.block >= left.get(l)));
      // Checked only once read at their log's block: a read of an older block (a node behind) never postpones the
      // poll's backstop, which reads them anyway (#203 review).
      if (ready.size) {
        await db.query('UPDATE gmx_copy_leaders SET checked_at = now() WHERE leader = ANY($1)', [[...ready.keys()]]);
        out.push(...await compare(ready, { via: 'feed' }));
      }
      left = new Map([...left].filter(([l]) => !ready.has(l)));
      if (!left.size || Date.now() + FEED_RETRY_MS > until) break;
      await sleep(FEED_RETRY_MS);
    }
    if (left.size) logger.warn('GMX copy feed: traders not read at their log\'s block in time; the poll reads them', { traders: left.size });
    return out;
  } finally {
    if (locked) await client.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]).catch(() => {});
    client.release();
  }
}

/**
 * How long it took to see the followed traders' opens over the last `days` days, by how they were seen: from GMX's time
 * of the open (its block time, whole seconds) to the signal being recorded (and alerted). Closes carry no time of their
 * own (the position is gone), so they aren't counted.
 */
async function delays(days = 7) {
  const { rows } = await db.query(
    `SELECT via, count(*)::int AS signals,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM seen_at) - opened_at) AS p50_s,
            percentile_cont(0.9) WITHIN GROUP (ORDER BY extract(epoch FROM seen_at) - opened_at) AS p90_s
       FROM gmx_copy_signals WHERE kind = 'open' AND seen_at > now() - make_interval(days => $1) GROUP BY via ORDER BY via`, [days]);
  const r = x => (x === null || x === undefined ? null : Math.round(Number(x) * 10) / 10);
  return {
    days,
    seen: rows.map(x => ({ via: x.via, signals: x.signals, p50_s: r(x.p50_s), p90_s: r(x.p90_s) })),
    note: 'GMX times an open in whole seconds (its block time), so each figure may be up to a second over.',
    source: 'gmx_copy_signals (GMX\'s increasedAtTime of the open, read from its Reader, and when RektBull recorded it)',
  };
}

/* ── one-tap copies: the user's own wallet signs ── */

/** When a follow started, in seconds: a trader's opens from before it aren't alerted or copied. */
const followedAt = f => Math.floor(new Date(f.created_at).getTime() / 1000);

/** The signal, checked as this account's to copy. */
async function signalFor(account, id) {
  const { rows: [s] } = /^\d{1,18}$/.test(String(id)) ? await db.query('SELECT * FROM gmx_copy_signals WHERE id = $1', [id]) : { rows: [] };
  if (!s) no('No such open or close.', 404, 'not_found');
  const { rows: [f] } = await db.query(`SELECT * FROM gmx_copy_follows WHERE account_id = $1 AND leader = $2 AND status = 'active'`, [account.id, s.leader]);
  if (!f) no('Follow this trader to copy their trades.', 403, 'not_following');
  return { s, f };
}

/** The kind of a signal ('open' or 'close'), or null: the route decides by it whether the region and pause checks apply. */
async function signalKind(id) {
  if (!/^\d{1,18}$/.test(String(id))) return null;
  const { rows: [r] } = await db.query('SELECT kind FROM gmx_copy_signals WHERE id = $1', [id]);
  return r?.kind || null;
}

/**
 * Prepares a copy of a followed trader's open or close for the user's wallet: { calls, summary, copy }. An open can take
 * { collateral } in place of the follow's.
 */
async function prepare(account, id, input = {}) {
  const off = whyOff();
  if (off) no(off, 503, 'not_enabled');
  const { s, f } = await signalFor(account, id);
  const side = s.is_long ? 'long' : 'short';
  if (!s.symbol) no(`RektBull's GMX page doesn't trade ${s.name || 'this market'} (it trades markets with USDC collateral): copy it on GMX itself.`, 409, 'not_traded');
  const age = Date.now() / 1000 - new Date(s.seen_at).getTime() / 1000;
  if (s.kind === 'close') {
    if (age > CLOSE_MAX_AGE_S) no('That close is over a day old: it isn\'t offered as a copy any more. Close your position on this page.', 409, 'too_old');
    const out = await orders.close(account.wallet, { market: s.market, side, percent: 100 });
    return { ...out, copy: { leader: s.leader, kind: 'close', signal_id: Number(s.id) } };
  }
  if (age > OPEN_MAX_AGE_S) no(`That open is over ${OPEN_MAX_AGE_S / 60} minutes old: it isn't offered as a copy any more.`, 409, 'too_old');
  if (Number(s.opened_at) < followedAt(f)) no('The trader opened this before you followed them, so it isn\'t offered as a copy.', 409, 'before_follow');
  const { rows: [closed] } = await db.query(
    `SELECT 1 FROM gmx_copy_signals WHERE leader = $1 AND market = $2 AND collateral_token = $3 AND is_long = $4 AND kind = 'close' AND seen_at >= $5 AND id <> $6 LIMIT 1`,
    [s.leader, s.market, s.collateral_token, s.is_long, s.seen_at, s.id]);
  if (closed) no('The trader has closed this position since: there\'s nothing to copy.', 409, 'trader_closed');
  // Read the trader now, onchain: a close the worker hasn't read yet (or couldn't) must not be copied as an open.
  let held;
  try {
    held = (await chain.positions(s.leader)).find(p => p.market === s.market && p.collateral_token === s.collateral_token && p.is_long === s.is_long && p.size_usd > 0n);
  } catch (err) {
    no(`The trader's positions couldn't be read from GMX's contracts just now (${String(err.message).slice(0, 100)}), so whether they still hold this can't be checked: nothing was prepared.`, 503, 'trader_unread');
  }
  if (!held) no('The trader no longer holds this position: there\'s nothing to copy.', 409, 'trader_closed');
  // Their leverage now, at GMX's prices; the one recorded with the open if prices can't be read. Never guessed.
  let traderLev = null;
  try { traderLev = describe(held, { traded: new Map(), names: new Map(), prices: await tokenPrices() }).leverage; } catch { traderLev = null; }
  if (!(traderLev > 0)) traderLev = Number(s.leverage) > 0 ? Number(s.leverage) : null;
  if (!traderLev) no('The trader\'s leverage couldn\'t be worked out (GMX\'s price for their collateral couldn\'t be read), so the copy\'s couldn\'t be set: nothing was prepared.', 503, 'no_leverage');
  if (!(Number(s.entry_price) > 0)) no('The trader\'s entry price couldn\'t be read, so how far the price has moved can\'t be checked: nothing was prepared.', 409, 'no_entry');
  const m = await markets.market(s.market, { fresh: true });
  if (!m || !(m.price > 0)) no(`GMX's API gave no price for ${s.symbol} just now, so nothing was prepared.`, 503, 'no_price');
  const entry = Number(s.entry_price);
  const drift = (s.is_long ? m.price - entry : entry - m.price) / entry;
  const limit = Number(f.max_drift_pct);
  if (drift * 100 > limit) {
    no(`The price has moved ${Math.round(drift * 10000) / 100}% against you since the trader's entry (${Number(entry.toPrecision(6))}, now ${Number(m.price.toPrecision(6))}), more than your ${limit}%: it isn't chased.`, 409, 'moved');
  }
  // Brought down to what this market allows here, as orders.open would (fitLeverage), so the stop-loss's room below is
  // worked out at the leverage the copy opens at (the #260 review).
  const settings = await chain.settings({ market: s.market });
  // At the tenth it's sent at, rounded down (never up past the room worked out here).
  const lev = Math.max(1.1, Math.floor(orders.fitLeverageTo(settings, Math.max(1.1, Math.min(traderLev, Number(f.max_leverage)))) * 10) / 10);
  let sl = f.stop_loss_pct === null ? null : Number(f.stop_loss_pct);
  if (sl) {
    // Never past where GMX liquidates this copy first, in this market at this leverage (GX2-7): brought in to just before.
    const room = orders.stopRoomPct(settings, lev);
    if (room !== null && sl > room) {
      if (!(room >= 0.1)) no(`GMX would liquidate this copy (${Math.round(lev * 10) / 10}×) within a ${Math.max(room, 0).toFixed(2)}% move, before any stop-loss: lower the follow's leverage.`, 409, 'stop_past_liquidation');
      sl = Math.floor(room * 100) / 100;
    }
  }
  const body = {
    market: s.market, side, collateral: String(input.collateral ?? f.collateral_usdc), leverage: lev,
    ...(sl ? { stop_loss: priceText(m.price * (s.is_long ? 1 - sl / 100 : 1 + sl / 100)) } : {}),
  };
  // The stop-loss checked again against the room on the builder's own read of GMX's settings (the #260 review).
  const out = await orders.open(account.wallet, body, { fitLeverage: true, stopWithinRoom: true });
  return {
    ...out,
    copy: {
      leader: s.leader, kind: 'open', signal_id: Number(s.id), trader_entry: entry, trader_leverage: Math.round(traderLev * 100) / 100, moved_pct: Math.round(drift * 10000) / 100 || 0,
      max_drift_pct: limit, stop_loss_pct: sl,
    },
  };
}

/* ── the page ── */

/** The status and disclosures, the follows, and the followed traders' opens and closes from the last 7 days. */
async function overview(account) {
  const [{ rows: follows }, { rows: signals }] = await Promise.all([
    db.query(`SELECT * FROM gmx_copy_follows WHERE account_id = $1 ORDER BY status = 'active' DESC, created_at DESC LIMIT 30`, [account.id]),
    db.query(`SELECT s.*, EXISTS (SELECT 1 FROM gmx_copy_signals c WHERE s.kind = 'open' AND c.kind = 'close' AND c.leader = s.leader AND c.market = s.market
                AND c.collateral_token = s.collateral_token AND c.is_long = s.is_long AND c.seen_at >= s.seen_at AND c.id <> s.id) AS closed_since
              FROM gmx_copy_signals s
              WHERE s.leader IN (SELECT leader FROM gmx_copy_follows WHERE account_id = $1 AND status = 'active') AND s.seen_at > now() - interval '7 days'
              ORDER BY s.seen_at DESC, s.id DESC LIMIT 60`, [account.id]),
  ]);
  const { rows: leaders } = await db.query('SELECT leader, read_at, checked_at, error FROM gmx_copy_leaders WHERE leader = ANY($1)', [follows.map(f => f.leader)]);
  const byLeader = new Map(leaders.map(l => [l.leader, l]));
  const now = Date.now() / 1000;
  const since = new Map(follows.filter(f => f.status === 'active').map(f => [f.leader, followedAt(f)]));
  return {
    ...status(),
    follows: follows.map(f => ({ ...presentFollow(f), read_at: byLeader.get(f.leader)?.read_at || null, read_error: byLeader.get(f.leader)?.error || null })),
    signals: signals.map(s => {
      const age = now - new Date(s.seen_at).getTime() / 1000;
      return { ...presentSignal(s), copyable: !!s.symbol && (s.kind === 'open' ? age <= OPEN_MAX_AGE_S && !s.closed_since && Number(s.opened_at) >= (since.get(s.leader) || 0) : age <= CLOSE_MAX_AGE_S) };
    }),
  };
}

module.exports = {
  CopyRefused, MAX_FOLLOWS, OPEN_MAX_AGE_S, CLOSE_MAX_AGE_S, LOCK_ID, status, follow, update, stop, tick, compare, readNow, delays, prepare, signalKind, overview, checkSettings, priceText, whyOff,
};
