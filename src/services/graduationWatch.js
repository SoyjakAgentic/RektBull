/**
 * Graduation Watch: an alert when a coin on a launchpad's bonding curve is
 * about to graduate (ABOUT_PCT of what its curve sells is sold) and when it
 * graduates, for coins on Virtuals (Base), four.meme (BNB Chain) and pump.fun
 * (Solana) that the user either holds through RektBull's Trade or Launches desk
 * or added to its list (up to TOKEN_LISTS.graduation_watch, from the agents
 * page, the Live card's "Nearest to graduating" column or a token's page).
 *
 * Every 15 seconds (the worker job `graduation_watch`), each coin anyone
 * watches is read from the launchpad itself, once for everyone:
 *   - Virtuals and four.meme: their own curve contracts (BondingV5 and the old
 *     Bonding on Base, four.meme's helper on BNB Chain), each coin's read kept
 *     30 seconds;
 *   - pump.fun: the coin's bonding-curve account, read from Solana (100 to a
 *     call): how much of the tokens for sale is sold, and `complete` when it
 *     graduates to PumpSwap.
 * What was read is kept in graduation_coins, so a coin that isn't on a curve
 * (or already graduated) isn't read again. Each alert goes once per account
 * (its dedupe key); a coin's graduation is the same alert Meme Watch sends a
 * holder (the same key), so a holder gets one, from whichever sees it first.
 *
 * Never trades: an alert links the token, or for a holder a sale of all of it
 * ready on the Trade desk for their wallet to sign.
 */
const db = require('../config/db');
// A coin known to be on a curve is never changed to "not a curve coin" (a failed lookup reads that way): see record().
const KEEP_CURVE = `EXCLUDED.state = 'not_curve' AND graduation_coins.state = 'curve'`;
// The coin ($3, $4) already in the account's Graduation Watch list.
const LISTED = `EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(agent_settings.settings->'tokens', '[]'::jsonb)) e WHERE e->>'chain' = $3 AND e->>'token' = $4)`;
const { cached } = require('../lib/cache');
const logger = require('../config/logger');
const rpc = require('../providers/rpc');
const agentStates = require('../admin/agentStates');

const ABOUT_PCT = 90;
const CHAINS = ['base', 'bsc', 'solana'];
const CHAIN_NAMES = { base: 'Base', bsc: 'BNB Chain', solana: 'Solana' };
const PADS = {
  virtuals: { name: 'Virtuals', dex: 'Uniswap' },
  fourmeme: { name: 'four.meme', dex: 'PancakeSwap' },
  pumpfun: { name: 'pump.fun', dex: 'PumpSwap' },
};
const GRADUATED_ALERT_HOURS = 24; // a graduation is told for a day after RektBull saw it, to anyone watching it in that day
// "Not a curve coin" is read again after a day: a launchpad lookup that failed reads the same (launchpads.identify keeps
// a token's launchpad a day, and a contract call that fails there counts as "none").
const NOT_CURVE_RECHECK_HOURS = 24;
const SWING = 'Prices often swing hard around graduating.';

const short = t => `${t.slice(0, 6)}…${t.slice(-4)}`;
const keyOf = (chain, token) => `${chain}:${chain === 'solana' ? token : token.toLowerCase()}`;
// Solana coins have no token page yet: the token check is their page, as on the Live card.
const tokenLink = (chain, token) => `/token?chain=${chain}&token=${token}`;
const sellLink = (chain, token) => `/trade?chain=${chain}&token=${token}&side=sell&fraction=100#trade-card`;
const buyLink = (chain, token) => `/trade?chain=${chain}&token=${token}&side=buy#trade-card`;

/* ── reading the curves ── */

/**
 * A Virtuals (Base) or four.meme (BNB Chain) coin, from that launchpad's own curve contracts, kept 30 seconds:
 * { launchpad, state, progress_pct, symbol, source, agent_token }. Read directly, not through identify(), which turns a
 * failed call into "no launchpad" (and keeps that a day): here a failed read throws, so the coin is read again next
 * pass, and only a launchpad's own answer that the coin isn't its own makes it "not a curve coin".
 */
async function evmCurve(chain, token) {
  const lp = require('./launchpads');
  const pad = await cached(`graduation:curve:${chain}:${token}`, module.exports.CURVE_CACHE_S, async () => (chain === 'bsc'
    ? await lp.fourMemeCurve(token)
    : (await lp.virtualsV5Curve(token)) || (await lp.virtualsCurve(token))) || { launchpad: null });
  if (!pad || !['virtuals', 'fourmeme'].includes(pad.launchpad)) return { state: 'not_curve' };
  const state = pad.state === 'graduated' ? 'graduated' : pad.state === 'curve' || pad.state === 'prelaunch' ? 'curve' : 'closed';
  return {
    launchpad: pad.launchpad, state, symbol: pad.ticker || null, source: pad.source,
    progress_pct: state === 'curve' ? Number(pad.curve?.progress_pct ?? 0) : state === 'graduated' ? 100 : null,
    agent_token: pad.agent_token && pad.agent_token !== token ? pad.agent_token : null,
  };
}

/** pump.fun coins, many at once: their bonding-curve accounts read from Solana. A mint with no such account isn't a pump.fun coin. */
async function pumpCurves(mints) {
  const sl = require('./solanaLaunches');
  const out = {};
  if (!mints.length) return out;
  const g = await sl.pumpGlobal();
  const initial = BigInt(g.initial_real_token_reserves);
  const curves = await Promise.all(mints.map(m => sl.curveOf(m)));
  for (let i = 0; i < mints.length; i += 100) {
    const r = await rpc.solanaRpc('getMultipleAccounts', [curves.slice(i, i + 100), { encoding: 'base64' }]);
    (r?.value || []).forEach((v, n) => {
      const mint = mints[i + n];
      const c = sl.decodeCurve(v);
      if (!c) { out[mint] = { state: 'not_curve' }; return; }
      const sold = initial > c.real_token ? initial - c.real_token : 0n;
      out[mint] = {
        launchpad: 'pumpfun', state: c.complete ? 'graduated' : 'curve', symbol: null,
        progress_pct: c.complete ? 100 : initial ? Math.min(100, Number(sold * 1000n / initial) / 10) : 0,
        source: 'Solana RPC (its pump.fun bonding curve, against pump.fun\'s Global account)',
      };
    });
  }
  return out;
}

/** A coin read now, for checking one before it's added to a list. */
async function curveNow(chain, token) {
  if (chain === 'solana') return (await pumpCurves([token]))[token] || { state: 'not_curve' };
  return evmCurve(chain, token);
}

/* ── who watches what ── */

/**
 * Every (account, coin) watched now: coins added to an account's list, and coins
 * it holds through RektBull on Base, BNB Chain or Solana, for accounts with the
 * agent on (it's on unless switched off).
 */
async function watchers() {
  const { TRADE_CHAINS } = require('../trade/chains');
  const bases = new Set(Object.values(TRADE_CHAINS).flatMap(c => Object.values(c.bases).map(b => b.address.toLowerCase())));
  const { rows: listed } = await db.query(
    `SELECT s.account_id, t->>'chain' AS chain, t->>'token' AS token, t->>'label' AS label
       FROM agent_settings s, jsonb_array_elements(COALESCE(s.settings->'tokens', '[]'::jsonb)) t
      WHERE s.agent = 'graduation_watch' AND s.enabled`);
  const { rows: held } = await db.query(
    `SELECT p.account_id, p.chain, p.token FROM positions p
       JOIN agent_settings s ON s.account_id = p.account_id AND s.agent = 'graduation_watch' AND s.enabled
      WHERE p.amount_raw > 0 AND p.chain = ANY($1::text[])`, [CHAINS]); // opt-in: only accounts that switched it on
  const out = new Map();
  for (const r of held) {
    if (bases.has(r.token.toLowerCase()) || r.token === 'So11111111111111111111111111111111111111112') continue;
    out.set(`${r.account_id}|${keyOf(r.chain, r.token)}`, { account_id: String(r.account_id), chain: r.chain, token: r.chain === 'solana' ? r.token : r.token.toLowerCase(), held: true });
  }
  for (const r of listed) {
    if (!CHAINS.includes(r.chain)) continue;
    const k = `${r.account_id}|${keyOf(r.chain, r.token)}`;
    if (out.has(k)) out.get(k).label = r.label || null;
    else out.set(k, { account_id: String(r.account_id), chain: r.chain, token: r.token, held: false, label: r.label || null });
  }
  return [...out.values()];
}

/* ── alerts ── */

function alertFor(w, coin, kind, wallet) {
  const pad = PADS[coin.launchpad];
  const name = coin.symbol || w.label || short(w.token);
  const where = CHAIN_NAMES[w.chain];
  const link = w.held ? sellLink(w.chain, w.token) : tokenLink(w.chain, w.token);
  if (kind === 'about') {
    return {
      kind: 'graduation_watch', severity: 'medium', wallet, dedupe: `grad:${keyOf(w.chain, w.token)}:about`,
      title: `${name} on ${where}: ${coin.progress_pct}% of its curve sold, close to graduating`,
      detail: {
        reasons: [{ text: `${coin.progress_pct}% of what ${pad.name}'s bonding curve sells is sold. At 100% it graduates and trades on ${pad.dex} instead. ${SWING}${w.held ? ' You hold it: a sale of all of it is ready to review and sign.' : ''}`, source: coin.source }],
        token: { chain: w.chain, token: w.token }, launchpad: coin.launchpad, progress_pct: coin.progress_pct, link,
        ...(w.held ? { sell: link } : { buy: buyLink(w.chain, w.token) }),
      },
    };
  }
  const text = coin.launchpad === 'virtuals'
    ? `It now trades on Uniswap${coin.agent_token ? ` as ${coin.agent_token}` : ''}, and Virtuals swaps holders of the curve token for it. Until that happens, the curve token can't be sold on the curve.`
    : coin.launchpad === 'fourmeme'
      ? 'It raised its target and now trades on PancakeSwap, the same token, so it trades through 0x like any other token.'
      : 'Its curve sold out and it now trades on PumpSwap, the same token, through Jupiter.';
  return {
    // A holder's is the same alert as Meme Watch's (the same key): one, from whichever sees it first.
    kind: 'graduation_watch', severity: 'medium', wallet,
    dedupe: `meme:${keyOf(w.chain, w.token)}:graduated`, // Meme Watch's key: a coin's graduation is told once, by either agent
    title: `${name} on ${where}: it graduated from ${pad.name}'s bonding curve`,
    detail: {
      reasons: [{ text: `${text} ${SWING}`, source: coin.source }],
      token: { chain: w.chain, token: w.token }, launchpad: coin.launchpad, link: coin.agent_token ? tokenLink(w.chain, coin.agent_token) : link,
      ...(w.held ? { sell: link } : {}),
    },
  };
}

/* ── the loop ── */

// A severity's rank in SQL, as src/alerts/dispatch.js ranks it.
const RANK_SQL = col => `(CASE ${col} WHEN 'critical' THEN 4 WHEN 'high' THEN 3 WHEN 'medium' THEN 2 WHEN 'low' THEN 1 ELSE 0 END)`;

/** One pass: the coins read, what changed kept, and the alerts that are due raised. */
async function tick() {
  if (agentStates.isOff('graduation_watch')) return { skipped: 'off' };
  // An alert stored but never queued (raise() inserts, then queues: a failed queue leaves it unsent): queued again on a
  // later pass for a day, whether or not it's still due (a 90% alert stops being due once the coin graduates). Only those
  // a channel would take (on, and its severity at least the channel's, as dispatch.enqueue() decides) and that was
  // already verified when the alert was raised (a channel linked later isn't sent older alerts), newest first; enqueue()
  // adds only the deliveries missing. First, so it runs even while nobody watches a coin.
  const { rows: unsent } = await db.query(
    `SELECT a.id FROM monitor_alerts a WHERE a.kind = 'graduation_watch' AND a.created_at > now() - interval '1 day'
       AND NOT EXISTS (SELECT 1 FROM alert_deliveries d WHERE d.alert_id = a.id)
       AND EXISTS (SELECT 1 FROM alert_channels c WHERE c.account_id = a.account_id AND c.verified_at IS NOT NULL AND c.verified_at <= a.created_at AND c.disabled_at IS NULL
         AND ${RANK_SQL('a.severity')} >= ${RANK_SQL('c.min_severity')})
     ORDER BY a.id DESC LIMIT 200`);
  if (unsent.length) await require('../alerts/dispatch').enqueue(unsent.map(r => r.id), { channelsThen: true }).catch(err => logger.warn('graduation watch: alerts not queued', { error: err.message }));

  const ws = await watchers();
  if (!ws.length) return { coins: 0, alerts: 0 };
  const coinKeys = [...new Map(ws.map(w => [keyOf(w.chain, w.token), { chain: w.chain, token: w.token }])).values()];
  const { rows: known } = await db.query(
    `SELECT * FROM graduation_coins WHERE (chain, token) IN (SELECT * FROM unnest($1::text[], $2::text[]))`,
    [coinKeys.map(c => c.chain), coinKeys.map(c => c.token)]);
  const memory = new Map(known.map(r => [keyOf(r.chain, r.token), r]));
  // Final states aren't read again: closed or graduated. "Not a curve coin" is, once a day.
  const settled = m => m && (['closed', 'graduated'].includes(m.state)
    || (m.state === 'not_curve' && Date.now() - new Date(m.checked_at).getTime() < NOT_CURVE_RECHECK_HOURS * 3600000));
  const toRead = coinKeys.filter(c => !settled(memory.get(keyOf(c.chain, c.token))));
  const read = new Map();
  const notRead = [];
  const sol = toRead.filter(c => c.chain === 'solana').map(c => c.token);
  if (sol.length) {
    try { for (const [m, v] of Object.entries(await pumpCurves(sol))) read.set(keyOf('solana', m), v); } catch (err) { notRead.push(`pump.fun curves: ${err.message}`); }
  }
  await Promise.all(toRead.filter(c => c.chain !== 'solana').map(async c => {
    try { read.set(keyOf(c.chain, c.token), await evmCurve(c.chain, c.token)); } catch (err) { notRead.push(`${c.chain} ${c.token}: ${err.message}`); }
  }));
  for (const c of toRead) {
    const now = read.get(keyOf(c.chain, c.token));
    if (!now) continue;
    // Decided against the row as stored when this is written, not this pass's earlier snapshot (an add may have saved
    // the coin on its curve since): a coin seen on its curve that now reads graduated graduated now, and is told; a
    // coin known to be on a curve is never changed to "not a curve coin" (a failed lookup reads that way).
    const { rows: [row] } = await db.query(
      `INSERT INTO graduation_coins (chain, token, launchpad, symbol, state, progress_pct, agent_token, source, checked_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now())
       ON CONFLICT (chain, token) DO UPDATE SET
         launchpad = CASE WHEN ${KEEP_CURVE} THEN graduation_coins.launchpad ELSE EXCLUDED.launchpad END,
         symbol = COALESCE(EXCLUDED.symbol, graduation_coins.symbol),
         state = CASE WHEN ${KEEP_CURVE} THEN graduation_coins.state ELSE EXCLUDED.state END,
         progress_pct = CASE WHEN ${KEEP_CURVE} THEN graduation_coins.progress_pct ELSE EXCLUDED.progress_pct END,
         agent_token = COALESCE(EXCLUDED.agent_token, graduation_coins.agent_token),
         source = CASE WHEN ${KEEP_CURVE} THEN graduation_coins.source ELSE EXCLUDED.source END,
         graduated_at = COALESCE(graduation_coins.graduated_at, CASE WHEN EXCLUDED.state = 'graduated' AND graduation_coins.state = 'curve' THEN now() END),
         checked_at = now()
       RETURNING *`,
      [c.chain, c.token, now.launchpad || null, now.symbol || null, now.state, now.progress_pct ?? null, now.agent_token || null, now.source || null]);
    memory.set(keyOf(c.chain, c.token), row);
  }

  // Which alerts are due, and which of those each account already has.
  const due = [];
  for (const w of ws) {
    const coin = memory.get(keyOf(w.chain, w.token));
    if (!coin || !PADS[coin.launchpad]) continue;
    const c = { ...coin, progress_pct: coin.progress_pct === null ? null : Number(coin.progress_pct) };
    if (c.state === 'curve' && c.progress_pct >= ABOUT_PCT) due.push([w, c, 'about']);
    if (c.state === 'graduated' && c.graduated_at && Date.now() - new Date(c.graduated_at).getTime() < GRADUATED_ALERT_HOURS * 3600000) due.push([w, c, 'graduated']);
  }
  if (!due.length) return { coins: coinKeys.length, read: read.size, alerts: 0, not_read: notRead };
  const accounts = [...new Set(due.map(([w]) => w.account_id))];
  const { rows: accts } = await db.query('SELECT id::text, COALESCE(wallet, solana_wallet) AS wallet FROM accounts WHERE id = ANY($1::bigint[])', [accounts]);
  const walletOf = Object.fromEntries(accts.map(a => [a.id, a.wallet]));
  const alerts = due.map(([w, c, kind]) => ({ account_id: w.account_id, a: alertFor(w, c, kind, walletOf[w.account_id] || '') }));
  // A graduation is told under Meme Watch's key whether the coin is held or listed: one already sent by either agent counts.
  const { rows: have } = await db.query(
    'SELECT account_id::text, dedupe_key FROM monitor_alerts WHERE account_id = ANY($1::bigint[]) AND dedupe_key = ANY($2::text[])',
    [accounts, [...new Set(alerts.map(x => x.a.dedupe))]]);
  const seen = new Set(have.map(h => `${h.account_id}|${h.dedupe_key}`));
  const raise = require('./myAgents').raise;
  let raised = 0;
  for (const x of alerts) {
    if (seen.has(`${x.account_id}|${x.a.dedupe}`)) continue;
    try { raised += await raise(x.account_id, [x.a]); } catch (err) { logger.warn('graduation watch: an alert couldn\'t be raised', { error: err.message }); }
  }
  return { coins: coinKeys.length, read: read.size, alerts: raised, not_read: notRead };
}

/**
 * What a list's add read, kept as the coin's observation, so a graduation before the worker's first read is still seen
 * as one (its curve state was read here). A worker's own later read replaces it; graduated_at is never cleared.
 */
async function remember(chain, token, c) {
  await db.query(
    `INSERT INTO graduation_coins (chain, token, launchpad, symbol, state, progress_pct, agent_token, source, checked_at)
     VALUES ($1, $2, $3, $4, 'curve', $5, $6, $7, now())
     ON CONFLICT (chain, token) DO UPDATE SET launchpad = EXCLUDED.launchpad, symbol = COALESCE(EXCLUDED.symbol, graduation_coins.symbol),
       state = 'curve', progress_pct = EXCLUDED.progress_pct, source = EXCLUDED.source, checked_at = now()
     WHERE graduation_coins.state <> 'graduated'`,
    [chain, token, c.launchpad, c.symbol || null, c.progress_pct ?? null, c.agent_token || null, c.source || null]);
  // The worker stored it graduated while this add was reading it, with no time (it hadn't seen it on its curve). This
  // read saw it on its curve at most CURVE_CACHE_S ago, so it graduated just now: given the time, its graduation is told.
  await db.query(
    `UPDATE graduation_coins SET graduated_at = now() WHERE chain = $1 AND token = $2 AND state = 'graduated' AND graduated_at IS NULL`,
    [chain, token]);
}

/**
 * Adds a coin to an account's list (the Live card, the token page) and switches the agent on. The coin is read first;
 * then the list is appended to in one statement, so two adds at once can't drop each other's coin, and the limit holds
 * at the moment it's written. No connection or lock is held while the coin is read.
 */
async function addCoin(accountId, chain, token) {
  const myAgents = require('./myAgents');
  if (agentStates.isOff('graduation_watch')) throw new myAgents.AgentsRefused('Graduation Watch is paused by RektBull for now; your settings are kept.', 503);
  const [t] = myAgents.parseTokens([{ chain, token }], 1, 'Graduation Watch', CHAINS);
  let r;
  try { r = await checkAddable(t.chain, t.token); } catch (err) { throw new myAgents.AgentsRefused(`Its curve couldn't be read just now (${err.message}). Try again in a minute.`, 503); }
  if (r.refused) throw new myAgents.AgentsRefused(r.refused);
  await remember(t.chain, t.token, r.coin);
  const item = { ...t, ...(r.coin.symbol ? { label: r.coin.symbol } : {}), added_at: new Date().toISOString() };
  const max = myAgents.TOKEN_LISTS.graduation_watch;
  const { rows } = await db.query(
    `INSERT INTO agent_settings (account_id, agent, enabled, settings, updated_at)
     VALUES ($1, 'graduation_watch', true, jsonb_build_object('tokens', jsonb_build_array($2::jsonb)), now())
     ON CONFLICT (account_id, agent) DO UPDATE SET enabled = true, updated_at = now(),
       settings = jsonb_set(COALESCE(agent_settings.settings, '{}'::jsonb), '{tokens}', CASE WHEN ${LISTED}
         THEN COALESCE(agent_settings.settings->'tokens', '[]'::jsonb)
         ELSE COALESCE(agent_settings.settings->'tokens', '[]'::jsonb) || jsonb_build_array($2::jsonb) END)
     WHERE ${LISTED} OR jsonb_array_length(COALESCE(agent_settings.settings->'tokens', '[]'::jsonb)) < $5
     RETURNING settings`,
    [accountId, JSON.stringify(item), t.chain, t.token, max]);
  if (!rows.length) throw new myAgents.AgentsRefused(`Graduation Watch holds up to ${max} coins: remove one on the AI agents page first.`, 409);
  return { tokens: rows[0].settings.tokens };
}

/** For a list's add: refused unless the coin is on one of the three curves now. Returns what was read. */
async function checkAddable(chain, token) {
  const c = await curveNow(chain, token);
  if (c.state === 'graduated') return { refused: 'It has already graduated from its bonding curve.' };
  if (c.state !== 'curve') return { refused: chain === 'solana' ? 'That isn\'t a coin on pump.fun\'s bonding curve.' : `That isn't a coin on ${chain === 'base' ? 'Virtuals\'' : 'four.meme\'s'} bonding curve.` };
  return { coin: c };
}

module.exports = { CURVE_CACHE_S: 30, tick, watchers, alertFor, curveNow, checkAddable, remember, addCoin, evmCurve, pumpCurves, ABOUT_PCT, CHAINS, PADS, GRADUATED_ALERT_HOURS, NOT_CURVE_RECHECK_HOURS };
