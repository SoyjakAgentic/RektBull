/**
 * AI agents: the jobs that run for you, each with an on switch, a schedule
 * and alerts (Telegram, email, browser push, through src/alerts/dispatch).
 *
 * Every agent runs a check a desk already has; nothing is built twice. Three
 * agents are new schedules run here (the wallet checkup, the claim assistant
 * and the token watch). Four were already running elsewhere and only take
 * their switch (and, for the wallet guardian, its schedule) from here: the
 * wallet guardian (services/monitor), DAO votes (services/governance), the
 * yield watch (yield/risk) and the trading agent's exits (trade/exits).
 *
 * What an agent never does: decide a fact, sign, or move money. Alerts carry
 * the reasons with their sources; a check that couldn't run says so.
 */
const db = require('../config/db');
const logger = require('../config/logger');
const passes = require('../payments/passes');
const { SAFETY_PRO } = require('../payments/catalog');
const agentStates = require('../admin/agentStates');

class AgentsRefused extends Error {
  constructor(message, status = 400, extra = {}) { super(message); this.status = status; Object.assign(this, extra); }
}

const TOKEN_WATCH_MAX = 10;
const MEME_WATCH_MAX = 10;
const INSIDER_EVERY_HOURS = 6; // re-reading insider wallets' balances costs an RPC call per wallet
const LAUNCH_SAFETY_MAX = 5;
const GRADUATION_WATCH_MAX = 10;
/** The agents that take a token list, and how many tokens each holds. */
const TOKEN_LISTS = { token_watch: TOKEN_WATCH_MAX, launch_safety: LAUNCH_SAFETY_MAX, graduation_watch: GRADUATION_WATCH_MAX };
/** A token list limited to some chains (Graduation Watch: the launchpads' curves RektBull reads). */
const TOKEN_CHAINS = { graduation_watch: ['base', 'bsc', 'solana'] };
const PER_TICK = 10;
const RETRY_MINUTES = 60;
/**
 * Agents on a schedule under an hour have their own job (src/server.js), every minute, so they don't wait
 * behind the others or hold them up. Perps Guard: every 5 minutes, up to FAST_PER_TICK accounts a minute,
 * which keeps its Hyperliquid reads (about 22 weight an account) inside the free per-IP allowance.
 */
const FAST = ['perps_guard'];
const FAST_PER_TICK = 20;
const FAST_RETRY_MINUTES = 5;
const RANK = { critical: 4, high: 3, medium: 2, low: 1, info: 0 };

/**
 * The agents, in the order the page shows them.
 *   plan: 'free' (any signed-in wallet) or 'pro' (Safety Pro).
 *   every: the schedules a user can pick, in hours; fixed when there's one.
 *   runs_here: scheduled by this file's tick(); the others run where they always did.
 *   default_on: on without a row; the ones that ran before this tab existed stay on.
 */
const AGENTS = [
  {
    id: 'wallet_checkup', name: 'Wallet Checkup', was: 'Crypto Assistant', desk: { name: 'Home', href: '/' },
    does: 'Runs the free checkup on your wallet: approvals worth revoking, unclaimed rewards, idle stablecoins and ETH, and DAO votes. Sends you the result, with each part\'s source.',
    alerts: 'A summary after each run (weekly), or only when something changed (daily).',
    plan: 'free', every: [24, 168], default_every: 168, default_on: false, runs_here: true, wallets: 'signed_in',
  },
  {
    id: 'wallet_guardian', name: 'Wallet Guardian', was: 'Wallet Guardian', desk: { name: 'Safety', href: '/safety#monitor-card' },
    does: 'Watches up to 3 wallets for new risky approvals, spenders that get flagged, contracts you approved that had their code replaced, and stablecoins you hold going off peg.',
    alerts: 'Each new risk, once, with the reasons and their sources.',
    plan: 'pro', every: [12, 24], default_every: SAFETY_PRO.monitor.every_hours, default_on: true, runs_here: false, wallets: 'watched',
  },
  {
    id: 'claim_assistant', name: 'Claim Assistant', was: 'Airdrop Claim Assistant', desk: { name: 'Find money', href: '/find' },
    does: 'Re-checks your wallet for unclaimed airdrops and rewards (Merkl campaigns and the airdrops RektBull adds), each verified onchain. When you claim, your wallet signs.',
    alerts: 'When something new becomes claimable.',
    plan: 'free', every: [24, 168], default_every: 24, default_on: false, runs_here: true, wallets: 'signed_in_and_watched',
  },
  {
    id: 'token_watch', name: 'Token Watch', was: 'Pre-Trade Safety Check', desk: { name: 'Safety', href: '/safety#check-card' },
    does: `Re-checks up to ${TOKEN_WATCH_MAX} tokens you hold or plan to buy, every day: can it still be sold, did its tax or owner powers change, did GoPlus flag it.`,
    alerts: 'When a token gets a new medium, high or critical flag.',
    plan: 'pro', every: [24], default_every: 24, default_on: false, runs_here: true, wallets: 'none',
  },
  {
    id: 'launch_safety', name: 'Launch Safety', was: 'Launch Bundle Detector and Insider Wallet Tracer', desk: { name: 'Safety', href: '/safety#check-card' },
    does: `Checks up to ${LAUNCH_SAFETY_MAX} new tokens for a bundled launch: early buyers funded from the same wallet, links back to the deployer, and how much they bought. Then keeps watching those wallets.`,
    alerts: 'When a bundle is found, and when its wallets start selling.',
    plan: 'pro', every: [6, 24], default_every: 6, default_on: false, runs_here: true, wallets: 'none',
  },
  {
    id: 'dao_votes', name: 'DAO Votes', was: 'DAO Governance Digest', desk: { name: 'Governance', href: '/governance' },
    does: 'Watches the DAOs your watched wallets can vote in, on Snapshot and onchain governors, and writes a plain-English summary of any proposal on request.',
    alerts: 'When a vote opens that you can cast, and a day before it closes if you haven\'t voted.',
    plan: 'pro', every: [], default_every: 1, default_on: true, runs_here: false, wallets: 'watched',
  },
  {
    id: 'yield_watch', name: 'Yield Watch', was: 'Yield Rebalance Advisor', desk: { name: 'Find money', href: '/find#yield-card' },
    does: 'Watches the lending venues your watched wallets use (Aave v3, Compound v3, Spark) for exploits, runs, frozen markets and broken oracles. Proposals to move are prepared on the desk for your wallet to sign.',
    alerts: 'When a venue you hold turns risky, with "withdraw now" when it\'s critical.',
    plan: 'pro', every: [], default_every: 1 / 12, default_on: true, runs_here: false, wallets: 'watched',
  },
  {
    id: 'meme_watch', name: 'Meme Watch', was: 'Meme Coin Trader (alerts and a ready-made sell)', desk: { name: 'Launches', href: '/launches' },
    does: `Watches up to ${MEME_WATCH_MAX} tokens you bought on the Trade or Launches desk, on Base, Ethereum, Arbitrum, BNB Chain and Solana: launch-bundle and insider wallets selling (on Solana, within seconds while RektBull's stream is live), a new red flag (GoPlus's: a honeypot, a tax, owner powers; on Solana, a freeze or mint authority on the mint), liquidity pulled from its pools, a curve graduating, and your take-profit or stop-loss price. Each alert comes with a sell ready for your wallet to sign.`,
    alerts: 'When one of those happens, with the reasons, their sources, and a sell to review and sign.',
    plan: 'free', every: [1, 6], default_every: 1, default_on: false, runs_here: true, wallets: 'signed_in',
  },
  {
    id: 'graduation_watch', name: 'Graduation Watch', was: 'Graduation alerts', desk: { name: 'Launches', href: '/launches#live-card' },
    does: `Watches coins on Virtuals' (Base), four.meme's (BNB Chain) and pump.fun's (Solana) bonding curves: the ones you hold through RektBull, and up to ${GRADUATION_WATCH_MAX} more you add. It's off until you switch it on (here, or with “Alert me at graduation” on a coin), and then covers the coins you hold too. You get an alert when 90% of what a curve sells is sold, and again when the coin graduates to an exchange, each read from the launchpad itself. It never trades for you.`,
    alerts: 'Once when a coin is close to graduating, and once when it graduates, with the source; for a coin you hold, a sale ready to sign.',
    plan: 'free', every: [], default_every: 1 / 240, default_on: false, runs_here: false, wallets: 'signed_in',
  },
  {
    id: 'new_graduations', name: 'New Graduations', was: 'Graduated coins worth a look', desk: { name: 'Launches', href: '/launches#live-card' },
    does: 'Tells you when a coin graduates from Virtuals\' (Base), four.meme\'s (BNB Chain) or pump.fun\'s (Solana) bonding curve and passes RektBull\'s checks: the token check, the launch-bundle check and, on Solana, no mint or freeze authority. A coin whose check couldn\'t run isn\'t told. At most 10 alerts a day. It never trades for you.',
    alerts: 'Within a minute or so of a graduation, with each check and its source, the coin\'s page and a buy ready to review.',
    plan: 'free', every: [], default_every: 1 / 120, default_on: false, runs_here: false, wallets: 'none',
  },
  {
    id: 'wallet_tracker', name: 'Wallet Tracker', was: 'Copy-trading signals', desk: { name: 'Launches', href: '/launches#follow-card' },
    does: 'Follows up to 5 wallets you choose (25 with Safety Pro) on Base, Ethereum, Arbitrum, BNB Chain and the Trade desk\'s other EVM chains RektBull reads, and on Solana. When one buys or sells a token, you get an alert within seconds, with RektBull\'s token check (and, for a token under a week old, the bundle check) already run, and the buy ready on the Trade desk for your wallet to sign. It never buys for you.',
    alerts: 'Each buy and sell, as it happens, with what was paid and the checks\' results.',
    plan: 'free', every: [], default_every: 0, default_on: true, runs_here: false, wallets: 'none',
  },
  {
    id: 'perps_guard', name: 'Perps Guard', was: 'Hyperliquid AI proposals (phase 1: protecting positions)', desk: { name: 'Perps', href: '/perps#protect-card' },
    does: 'Checks your Hyperliquid positions every 5 minutes, by stated rules: a liquidation price closer than a typical day\'s move, no stop-loss that would close the position before liquidation, and funding costing 25% a year or more. Each risk comes with a fix ready on the Perps page (a stop-loss, or reducing by half) for the trading key in your browser to sign. It never trades for you.',
    alerts: 'When a position becomes at risk, once per position and risk (again if it gets worse), with the facts and their sources.',
    plan: 'free', every: [1 / 12], default_every: 1 / 12, default_on: false, runs_here: true, wallets: 'signed_in',
  },
  {
    id: 'trading_agent', name: 'Trading Agent', was: 'Meme Coin Trader', desk: { name: 'Trade', href: '/trade' },
    does: 'Buys and sells within the limits your wallet signed onchain (a session key), and exits at your stop-loss or take-profit. It can only send the result back to your wallet.',
    alerts: 'When it sells a position at your stop-loss or take-profit.',
    plan: 'trade', every: [], default_every: null, default_on: true, runs_here: false, wallets: 'signed_in',
  },
];
const BY_ID = Object.fromEntries(AGENTS.map(a => [a.id, a]));

const scheduleText = h => (h === null ? 'When a trade or exit is due' : h === 0 ? 'Within seconds of each trade' : h < 1 / 12 ? `Every ${Math.round(h * 3600)} seconds` : h < 1 ? 'Every 5 minutes' : h === 1 ? 'Every hour' : h === 168 ? 'Every week' : h === 24 ? 'Every day' : `Every ${h} hours`);

/**
 * The agents as the page and the API describe them (no account needed). Only
 * the listed ones, unless all: an admin can hide an agent or switch it off.
 */
function catalog({ all = false } = {}) {
  return AGENTS.filter(a => all || agentStates.listed(a.id)).map(a => ({
    id: a.id, name: a.name, was: a.was, does: a.does, alerts: a.alerts, desk: a.desk,
    plan: a.plan, price: a.plan === 'free' ? 'Free' : a.plan === 'pro' ? 'Safety Pro' : 'Trade desk fees',
    schedules: (a.every.length ? a.every : [a.default_every]).map(h => ({ every_hours: h, label: scheduleText(h) })),
    default_schedule: scheduleText(a.default_every),
    default_on: a.default_on,
    ...(all ? { state: agentStates.state(a.id) } : {}),
  }));
}

async function rowsFor(accountId) {
  const { rows } = await db.query('SELECT * FROM agent_settings WHERE account_id = $1', [accountId]);
  return Object.fromEntries(rows.map(r => [r.agent, r]));
}

/** Is the agent on for this account? (Rows win; no row means its default.) */
async function isOn(accountId, agentId) {
  if (agentStates.isOff(agentId)) return false;
  const { rows } = await db.query('SELECT enabled FROM agent_settings WHERE account_id = $1 AND agent = $2', [accountId, agentId]);
  return rows.length ? rows[0].enabled : BY_ID[agentId].default_on;
}

/** The hours between runs for this account (its choice, or the agent's default). */
async function everyHours(accountId, agentId) {
  const { rows } = await db.query('SELECT every_hours FROM agent_settings WHERE account_id = $1 AND agent = $2', [accountId, agentId]);
  return rows[0]?.every_hours ?? BY_ID[agentId].default_every;
}

/** Each agent with this account's switch, schedule, status and last run. */
async function list(accountId) {
  const [rows, pro, watched, unread, channels] = await Promise.all([
    rowsFor(accountId),
    passes.covering(accountId, 'risk_monitor'),
    db.query('SELECT count(*)::int AS n FROM monitored_wallets WHERE account_id = $1', [accountId]),
    db.query('SELECT count(*)::int AS n FROM monitor_alerts WHERE account_id = $1 AND read_at IS NULL', [accountId]),
    db.query('SELECT kind FROM alert_channels WHERE account_id = $1 AND verified_at IS NOT NULL AND disabled_at IS NULL', [accountId]),
  ]);
  const trading = await db.query(`SELECT count(*)::int AS n FROM trade_permissions WHERE account_id = $1 AND status = 'active'`, [accountId]).catch(() => ({ rows: [{ n: 0 }] }));
  const followed = await db.query('SELECT count(*)::int AS n FROM followed_wallets WHERE account_id = $1', [accountId]).catch(() => ({ rows: [{ n: 0 }] }));
  // A hidden agent still shows for an account that uses it; one that's off shows as paused to an account that had it on.
  const agents = catalog({ all: true }).filter(c => c.state === 'active' || (rows[c.id]?.enabled ?? (BY_ID[c.id].default_on && c.state === 'off'))).map(c => {
    const a = BY_ID[c.id];
    const r = rows[c.id];
    const on = c.state === 'off' ? false : r ? r.enabled : a.default_on;
    const every = r?.every_hours ?? a.default_every;
    let status;
    if (c.state === 'off') status = { state: 'paused', text: 'Paused by RektBull for now; your settings are kept' };
    else if (a.plan === 'pro' && !pro) status = { state: 'needs_pro', text: 'Part of Safety Pro' };
    else if (a.wallets === 'watched' && !watched.rows[0].n) status = { state: 'needs_wallets', text: 'Watch a wallet on the Safety page first' };
    else if (a.id === 'trading_agent' && !trading.rows[0].n) status = { state: 'needs_setup', text: 'Set limits on the Trade desk first' };
    else if (TOKEN_LISTS[a.id] && a.id !== 'graduation_watch' && !(r?.settings?.tokens || []).length) status = { state: 'needs_setup', text: 'Add a token to watch' };
    else if (a.id === 'wallet_tracker' && !followed.rows[0].n) status = { state: 'needs_setup', text: 'Follow a wallet on the Launches page' };
    else status = on ? { state: 'on', text: 'On' } : { state: 'off', text: 'Off' };
    return {
      ...c, enabled: on, every_hours: every, schedule: scheduleText(every), status,
      ...(TOKEN_LISTS[a.id] ? { tokens: r?.settings?.tokens || [], max_tokens: TOKEN_LISTS[a.id], ...(TOKEN_CHAINS[a.id] ? { token_chains: TOKEN_CHAINS[a.id] } : {}) } : {}),
      last_run_at: r?.last_run_at || null, last_result: r?.last_result || null, last_error: r?.last_error || null,
      next_run_at: a.runs_here && on ? r?.next_run_at || null : null,
    };
  });
  return {
    agents, safety_pro: !!pro, ...(pro ? { pro_until: pro.ends_at } : {}), watched_wallets: watched.rows[0].n,
    unread_alerts: unread.rows[0].n, alert_channels: [...new Set(channels.rows.map(c => c.kind))],
  };
}

/* ── settings ── */

const TOKEN_RE = { evm: /^0x[0-9a-fA-F]{40}$/, solana: /^[1-9A-HJ-NP-Za-km-z]{32,44}$/ };

function parseTokens(list, max = TOKEN_WATCH_MAX, name = 'Token Watch', chains = null) {
  const SCAN_CHAINS = chains || require('./tokenRisk').SCAN_CHAINS;
  if (!Array.isArray(list)) throw new AgentsRefused('tokens must be a list of { chain, token }.');
  if (list.length > max) throw new AgentsRefused(`${name} holds up to ${max} tokens.`);
  const seen = new Set();
  return list.map(t => {
    const chain = String(t?.chain || '').toLowerCase();
    const token = String(t?.token || '').trim();
    if (!SCAN_CHAINS.includes(chain)) throw new AgentsRefused(`chain must be one of: ${SCAN_CHAINS.join(', ')}.`);
    if (!(chain === 'solana' ? TOKEN_RE.solana : TOKEN_RE.evm).test(token)) throw new AgentsRefused(chain === 'solana' ? 'That isn\'t a Solana mint address.' : 'That isn\'t a token contract address (0x and 40 hex characters).');
    const key = `${chain}:${chain === 'solana' ? token : token.toLowerCase()}`;
    if (seen.has(key)) return null;
    seen.add(key);
    return { chain, token: chain === 'solana' ? token : token.toLowerCase(), ...(t.label ? { label: String(t.label).slice(0, 40) } : {}), ...(t.added_at ? { added_at: String(t.added_at).slice(0, 30) } : {}) };
  }).filter(Boolean);
}

const STALE_LIST = a => `${a.name}'s list changed since it was loaded (in another tab, or from the Live card): reload and try again.`;

/** Switches an agent on or off, sets its schedule, or (Token Watch) its tokens. */
async function update(accountId, agentId, body = {}) {
  const a = BY_ID[agentId];
  if (!a) throw new AgentsRefused('No such agent.', 404);
  if (agentStates.isOff(agentId)) throw new AgentsRefused(`${a.name} is paused by RektBull for now; your settings are kept.`, 503);
  const current = (await rowsFor(accountId))[agentId];
  const enabled = body.enabled === undefined ? (current ? current.enabled : a.default_on) : body.enabled;
  if (typeof enabled !== 'boolean') throw new AgentsRefused('enabled must be true or false.');
  let every = current?.every_hours ?? null;
  if (body.every_hours !== undefined) {
    const h = Number(body.every_hours);
    if (!a.every.includes(h) || a.every.length < 2) throw new AgentsRefused(a.every.length < 2 ? `${a.name}'s schedule is fixed: ${scheduleText(a.default_every).toLowerCase()}.` : `every_hours must be one of: ${a.every.join(', ')}.`);
    every = h;
  }
  const settings = { ...(current?.settings || {}) };
  if (body.tokens !== undefined) {
    if (!TOKEN_LISTS[agentId]) throw new AgentsRefused('Only Token Watch, Launch Safety and Graduation Watch take a token list.');
    settings.tokens = parseTokens(body.tokens, TOKEN_LISTS[agentId], a.name, TOKEN_CHAINS[agentId]);
    // The page sends the list it showed (tokens_from): if the stored list isn't that one (a coin added from the Live card
    // or another tab since), the edit is refused rather than saved over it.
    if (body.tokens_from !== undefined) {
      const keys = list => (Array.isArray(list) ? list : []).map(t => `${t?.chain}:${t?.chain === 'solana' ? t?.token : String(t?.token || '').toLowerCase()}`).sort().join(',');
      if (keys(body.tokens_from) !== keys(current?.settings?.tokens)) throw new AgentsRefused(STALE_LIST(a), 409);
    }
    // Graduation Watch: a coin added must be on a launchpad's curve now (read from the launchpad); it keeps its symbol.
    if (agentId === 'graduation_watch') {
      const had = new Map((current?.settings?.tokens || []).map(t => [`${t.chain}:${t.token}`, t]));
      const gw = require('./graduationWatch');
      for (const [i, t] of settings.tokens.entries()) {
        const old = had.get(`${t.chain}:${t.token}`);
        if (old) { settings.tokens[i] = { ...old, ...t, added_at: old.added_at }; continue; }
        let r;
        try { r = await gw.checkAddable(t.chain, t.token); } catch (err) { throw new AgentsRefused(`Its curve couldn't be read just now (${err.message}). Try again in a minute.`, 503); }
        if (r.refused) throw new AgentsRefused(r.refused);
        await gw.remember(t.chain, t.token, r.coin); // seen on its curve now: a graduation before the first pass is still told
        settings.tokens[i] = { ...t, ...(!t.label && r.coin.symbol ? { label: r.coin.symbol } : {}), added_at: new Date().toISOString() };
      }
    }
  }
  // Switching on a Safety Pro agent needs Safety Pro; switching off never does.
  if (body.enabled === true && a.plan === 'pro' && !(await passes.covering(accountId, 'risk_monitor'))) {
    throw new AgentsRefused(`${a.name} is part of Safety Pro.`, 402, { offer: 'pro_30d' });
  }
  // Switched on (or its schedule changed): runs-here agents run on the next tick.
  const runSoon = a.runs_here && enabled && (!current?.enabled || body.every_hours !== undefined || body.tokens !== undefined);
  // Only what this request sets is written over the stored row, so a change made meanwhile elsewhere (a coin added from
  // the Live card, a switch in another tab) isn't undone by values read before it. A new token list replaces the one it
  // was edited from, and only that one: if the list changed meanwhile, it's refused (reload and edit again).
  const { rowCount } = await db.query(
    `INSERT INTO agent_settings (account_id, agent, enabled, every_hours, settings, next_run_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, now(), now())
     ON CONFLICT (account_id, agent) DO UPDATE SET
       enabled = CASE WHEN $7 THEN $3 ELSE agent_settings.enabled END,
       every_hours = CASE WHEN $8 THEN $4 ELSE agent_settings.every_hours END,
       settings = CASE WHEN $9 THEN jsonb_set(COALESCE(agent_settings.settings, '{}'::jsonb), '{tokens}', $5::jsonb->'tokens') ELSE agent_settings.settings END,
       updated_at = now(),
       next_run_at = CASE WHEN $6 THEN now() ELSE agent_settings.next_run_at END
     WHERE NOT $9 OR (agent_settings.settings->'tokens') IS NOT DISTINCT FROM $10::jsonb`,
    [accountId, agentId, enabled, every, JSON.stringify(settings), runSoon,
      body.enabled !== undefined, body.every_hours !== undefined, body.tokens !== undefined,
      current?.settings?.tokens === undefined ? null : JSON.stringify(current.settings.tokens)],
  );
  if (!rowCount) throw new AgentsRefused(STALE_LIST(a), 409);
  if (agentId === 'wallet_guardian' && enabled && current && !current.enabled) {
    await db.query(`UPDATE monitored_wallets SET next_check_at = now(), last_error = NULL WHERE account_id = $1`, [accountId]);
  } else if (agentId === 'wallet_guardian' && body.every_hours !== undefined) {
    // The monitor's own schedule: the next check comes no later than the new interval.
    await db.query('UPDATE monitored_wallets SET next_check_at = LEAST(next_check_at, COALESCE(last_checked_at, now()) + make_interval(hours => $2)) WHERE account_id = $1', [accountId, every]);
  }
  return (await list(accountId)).agents.find(x => x.id === agentId);
}

/* ── raising alerts ── */

/**
 * Saves alerts and queues their sending. With whileOn (an agent's id), each alert is saved only while the account has
 * that agent on and RektBull hasn't paused it (the admin panel), both held until the alert is saved and queued in the
 * same transaction: the account's setting FOR SHARE, the pause by the setting's own lock (admin/settings.js set() takes
 * it to save one), so a switch-off or a pause either comes first, and nothing is saved, or waits for it (#236 review);
 * and an alert whose queueing fails isn't saved at all.
 */
async function raise(accountId, alerts, { whileOn, atomic = false } = {}) {
  if (whileOn) {
    let n = 0;
    for (const a of alerts) {
      n += await db.tx(async client => {
        const { rows: [on] } = await client.query('SELECT enabled FROM agent_settings WHERE account_id = $1 AND agent = $2 FOR SHARE', [accountId, whileOn]);
        if (!on?.enabled) return 0;
        const key = `agent:${whileOn}`;
        await client.query('SELECT pg_advisory_xact_lock_shared(727050, hashtext($1))', [key]);
        const { rows: [paused] } = await client.query('SELECT value FROM admin_settings WHERE key = $1', [key]);
        if (paused?.value?.state === 'off') return 0;
        const ids = await insertAlerts(client, accountId, [a]);
        if (ids.length) await require('../alerts/dispatch').enqueue(ids, { client });
        return ids.length;
      });
    }
    return n;
  }
  if (atomic) {
    // The alert and its deliveries in one transaction: never saved without being queued to the account's channels. A
    // caller that raises it again on its next pass (the budgets' notices) uses this; one whose alert can stop being due
    // keeps it stored and has it queued again later (Graduation Watch).
    return db.tx(async client => {
      const ids = await insertAlerts(client, accountId, alerts);
      if (ids.length) await require('../alerts/dispatch').enqueue(ids, { client });
      return ids.length;
    });
  }
  const ids = await insertAlerts(db, accountId, alerts);
  if (ids.length) await require('../alerts/dispatch').enqueue(ids);
  return ids.length;
}

async function insertAlerts(q, accountId, alerts) {
  const ids = [];
  for (const a of alerts) {
    // A coin's graduation is one alert, whichever agent saw it first (Meme Watch's key). If Graduation Watch told it for
    // a listed coin the account has bought since, Meme Watch's sale is added to it (it isn't sent again).
    const { rows } = await q.query(
      `INSERT INTO monitor_alerts (account_id, wallet, kind, severity, title, detail, dedupe_key)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (account_id, dedupe_key) DO UPDATE SET detail = monitor_alerts.detail || jsonb_build_object('sell', EXCLUDED.detail->'sell')
         WHERE monitor_alerts.kind = 'graduation_watch' AND EXCLUDED.kind = 'meme_watch' AND EXCLUDED.detail ? 'sell' AND NOT monitor_alerts.detail ? 'sell'
       RETURNING id, (xmax = 0) AS inserted`,
      [accountId, a.wallet, a.kind, a.severity, a.title.slice(0, 200), JSON.stringify(a.detail || {}), a.dedupe],
    );
    if (rows[0]?.inserted) ids.push(rows[0].id);
  }
  return ids;
}

/* ── the agents that run here ── */

/** A sell of everything, ready on the Trade desk for the wallet to review and sign. */
const sellLink = (chain, token) => `/trade?chain=${chain}&token=${token}&side=sell&fraction=100#trade-card`;

const RUNNERS = {
  /**
   * Perps Guard: the account's Hyperliquid positions, checked by the stated
   * rules in hyperliquid/protect.js. Never trades: each alert links the fix on
   * the Perps page, for the trading key in the user's browser to sign.
   */
  async perps_guard({ account }) {
    if (!account.wallet) return { alerts: [], snapshot: {}, result: { text: 'Hyperliquid accounts belong to EVM wallets: link one to your account.' } };
    const r = await require('../hyperliquid/protect').review(account.wallet);
    const alerts = r.proposals.map(p => ({
      kind: 'perps_guard', severity: p.severity, wallet: account.wallet,
      dedupe: `perps:${p.coin}:${p.position}:${p.kind}:${p.severity}`,
      title: p.title,
      detail: { reasons: [{ text: p.why, source: 'RektBull\'s rules (docs/HYPERLIQUID.md)' }, ...p.facts.filter(f => !f.not_checked)], coin: p.coin, has_fix: !!p.action, fix: p.action?.label || null },
    }));
    const n = r.positions || 0;
    return {
      alerts, snapshot: {},
      result: { text: r.positions === undefined ? 'Your positions couldn\'t be read' : `${n} position${n === 1 ? '' : 's'} checked, ${r.proposals.length} at risk`, not_checked: r.not_checked.slice(0, 10) },
    };
  },
  /**
   * Meme Watch: the tokens this account bought through RektBull (positions),
   * checked for the things that come before a token goes to zero. Never sells:
   * each alert links a sell for the wallet to sign.
   */
  async meme_watch({ account, row }) {
    const ls = require('./launchSafety');
    const dexscreener = require('../providers/dexscreener');
    const discover = require('./discover');
    const { CHAINS } = require('./launches');
    const { TRADE_CHAINS } = require('../trade/chains');
    const settings = await require('../trade/rules').settingsFor(account.id);
    const bases = new Set(Object.values(TRADE_CHAINS).flatMap(c => Object.values(c.bases).map(b => b.address.toLowerCase())));
    const { rows } = await db.query(
      `SELECT chain, token, amount_raw::text AS amount_raw, cost_usd FROM positions
        WHERE account_id = $1 AND amount_raw > 0 AND chain = ANY($2::text[]) ORDER BY updated_at DESC`,
      [account.id, [...CHAINS, 'solana']],
    );
    const held = rows.filter(r => !bases.has(r.token.toLowerCase())).slice(0, MEME_WATCH_MAX);
    const prev = row?.snapshot?.positions || {};
    const now = {};
    const alerts = [];
    const notChecked = [];
    for (const pos of held) {
      const key = `${pos.chain}:${pos.token}`;
      const p = { ...(prev[key] || {}) };
      now[key] = p;
      const token = { chain: pos.chain, token: pos.token };
      const name = () => p.symbol || `${pos.token.slice(0, 6)}…${pos.token.slice(-4)}`;
      const alert = (severity, id, title, reasons) => alerts.push({
        kind: 'meme_watch', severity, wallet: account.wallet || account.solana_wallet, dedupe: `meme:${key}:${id}`,
        title: `${name()} on ${pos.chain}: ${title}`, detail: { reasons, token, sell: sellLink(pos.chain, pos.token) },
      });
      try {
        // Its market: price and liquidity (DexScreener).
        const m = await dexscreener.market(pos.chain, pos.token);
        if (m.not_checked) notChecked.push(`${name()}: ${m.not_checked}`);
        else {
          p.symbol = m.token_symbol || p.symbol;
          if (p.liquidity_usd && m.liquidity_usd_total < p.liquidity_usd * 0.5) {
            alert('critical', `liquidity:${Math.floor(Date.now() / 86400000)}`, `liquidity fell ${Math.round((1 - m.liquidity_usd_total / p.liquidity_usd) * 100)}% since the last check`, [
              { text: `Its pools held $${Math.round(p.liquidity_usd).toLocaleString('en-US')} and now hold $${Math.round(m.liquidity_usd_total).toLocaleString('en-US')}. Liquidity pulled from a new token's pool often comes just before it can no longer be sold for much.`, source: 'DexScreener' },
            ]);
          }
          p.liquidity_usd = m.liquidity_usd_total;
          // Take-profit and stop-loss, against what it cost (the Trade desk's settings).
          if (m.price_usd && Number(pos.cost_usd) > 0) {
            if (p.decimals === undefined) {
              const rpc = require('../providers/rpc');
              p.decimals = pos.chain === 'solana'
                ? Number((await rpc.solanaRpc('getTokenSupply', [pos.token]))?.value?.decimals)
                : Number(BigInt(await rpc.evmRpc(pos.chain, 'eth_call', [{ to: pos.token, data: '0x313ce567' }, 'latest'])));
            }
            const value = Number(pos.amount_raw) / 10 ** p.decimals * m.price_usd;
            const change = Math.round((value / Number(pos.cost_usd) - 1) * 1000) / 10;
            p.change_pct = change;
            const facts = [{ text: `Bought for $${Number(pos.cost_usd).toFixed(2)}; worth about $${value.toFixed(2)} at DexScreener's price (${change >= 0 ? '+' : ''}${change}%). Your settings: take profit at +${settings.take_profit_pct}%, stop loss at -${settings.stop_loss_pct}%.`, source: 'DexScreener; your Trade desk settings' }];
            if (change >= settings.take_profit_pct && !p.target_alerted) { alert('medium', 'target', `up ${change}%, past your take-profit of ${settings.take_profit_pct}%`, facts); p.target_alerted = true; }
            if (change <= -settings.stop_loss_pct && !p.stop_alerted) { alert('high', 'stop', `down ${-change}%, past your stop-loss of ${settings.stop_loss_pct}%`, facts); p.stop_alerted = true; }
          }
        }
        // A token bought on a bonding curve (Virtuals on Base, four.meme on BNB Chain): told once when it graduates.
        if (['base', 'bsc'].includes(pos.chain) && p.launchpad !== 'none') {
          const pad = await require('./launchpads').identify(pos.chain, pos.token).catch(() => null);
          p.launchpad = pad?.launchpad || (pad ? 'none' : p.launchpad);
          if (pad?.launchpad === 'virtuals' && pad.state === 'graduated' && !p.graduated_alerted) {
            alert('medium', 'graduated', 'it graduated from Virtuals\' bonding curve', [
              { text: `It now trades on Uniswap as ${pad.agent_token || 'a new agent token'}, and Virtuals swaps holders of the curve token for it. Until that happens, the curve token can't be sold on the curve.`, source: pad.source },
            ]);
            p.graduated_alerted = true;
          }
          if (pad?.launchpad === 'fourmeme' && pad.state === 'graduated' && !p.graduated_alerted) {
            alert('medium', 'graduated', 'it graduated from four.meme\'s bonding curve', [
              { text: 'It raised its target and now trades on PancakeSwap, the same token, so a sale now goes through 0x like any other token. Prices often swing hard right after graduating.', source: pad.source },
            ]);
            p.graduated_alerted = true;
          }
        }
        // A pump.fun coin: told once when its curve completes and it moves to PumpSwap.
        if (pos.chain === 'solana' && p.launchpad !== 'none') {
          const sl = require('./solanaLaunches');
          const r = await require('../providers/rpc').solanaRpc('getAccountInfo', [await sl.curveOf(pos.token), { encoding: 'base64' }]).catch(() => undefined);
          if (r !== undefined) {
            const c = sl.decodeCurve(r?.value);
            p.launchpad = c ? 'pumpfun' : 'none';
            if (c?.complete && !p.graduated_alerted) {
              alert('medium', 'graduated', 'it graduated from pump.fun\'s bonding curve', [
                { text: 'Its curve sold out and it now trades on PumpSwap, the same token: a sale goes through Jupiter as before. Prices often swing hard right after graduating.', source: 'Solana RPC (its pump.fun bonding curve: complete)' },
              ]);
              p.graduated_alerted = true;
            }
          }
        }
        // New red flags since the last check: GoPlus's (a honeypot, a tax, owner powers) on EVM chains; on Solana,
        // what the mint says (a freeze or mint authority set again, or still set).
        const f = pos.chain === 'solana'
          ? { ...((await require('./solanaLaunches').mintFlags([pos.token]))[pos.token] || { not_checked: 'the mint couldn\'t be read' }) }
          : await discover.flags(token);
        const flagSource = pos.chain === 'solana' ? 'Solana RPC (the mint)' : 'GoPlus';
        if (f.not_checked) notChecked.push(`${name()}: ${flagSource} ${f.not_checked}`);
        else {
          const bad = f.flags.filter(x => x.level === 'bad').map(x => x.text);
          const fresh = p.flags ? bad.filter(x => !p.flags.includes(x)) : [];
          if (fresh.length) alert('high', `flags:${fresh.join('|')}`, fresh[0], fresh.map(text => ({ text, source: flagSource })));
          p.flags = bad;
        }
        // Launch-bundle and insider wallets: found once, then their balances re-read every few hours.
        if (!p.groups) {
          const r = await ls.check(token).catch(err => ({ error: err.message }));
          if (r.error) notChecked.push(`${name()}: the bundle check couldn't run (${r.error})`);
          else {
            p.groups = r.groups.filter(g => g.funder_kind !== 'busy' && g.bought_pct >= 3)
              .map(g => ({ funder: g.funder, wallets: g.wallets.map(w => ({ address: w.address })), bought_pct: g.bought_pct, reported_pct: g.holds_pct }));
            p.insiders_at = Date.now();
          }
        } else if (p.groups.length && Date.now() - (p.insiders_at || 0) >= INSIDER_EVERY_HOURS * 3600000) {
          const holds = await ls.holdingsNow(pos.chain, pos.token, p.groups);
          for (const g of p.groups) {
            const h = holds[g.funder];
            if (h === null || h === undefined || !g.bought_pct) continue;
            const soldBefore = g.reported_pct === null || g.reported_pct === undefined ? 0 : Math.max(0, Math.round((1 - g.reported_pct / g.bought_pct) * 100));
            const soldNow = Math.max(0, Math.round((1 - h / g.bought_pct) * 100));
            if (soldNow - soldBefore >= 20) {
              alert('critical', `insiders:${g.funder}:${Math.floor(soldNow / 20)}`, `launch-bundle wallets are selling (${soldNow}% of what they bought is gone)`, [
                { text: `${g.wallets.length} wallets funded from ${g.funder.slice(0, 6)}…${g.funder.slice(-4)} bought ${g.bought_pct}% of the supply at launch and hold ${h}% now (${g.reported_pct ?? 'unknown'}% when last reported).`, source: `${pos.chain} RPC (balanceOf)` },
              ]);
              g.reported_pct = h;
            }
          }
          p.insiders_at = Date.now();
        }
      } catch (err) {
        notChecked.push(`${name()}: ${err.message}`);
      }
    }
    // A critical alert on a coin (liquidity pulled, launch-bundle wallets selling) fires Meme Watch exits on it:
    // the order program's on Solana, the Meme Router's on BNB Chain and Base.
    for (const a of alerts.filter(x => x.severity === 'critical' && x.detail?.token?.chain)) {
      const { chain, token } = a.detail.token;
      const fire = chain === 'solana' ? require('../trade/solanaOrders').memeWatchSignal(token, { source: 'Meme Watch (its 6-hour check)', alert: a.title })
        : require('../trade/memeOrders').memeWatchSignal(chain, token, { source: 'Meme Watch (its 6-hour check)', alert: a.title });
      await fire.catch(err => logger.warn('meme watch: exits not fired', { error: err.message }));
    }
    return {
      alerts, snapshot: { positions: now },
      result: { text: held.length ? `${held.length} token${held.length === 1 ? '' : 's'} watched` : 'No tokens bought through RektBull to watch yet', not_checked: notChecked.slice(0, 10) },
    };
  },

  /** The free checkup on the signed-in wallet. Weekly: a summary every run. Daily: only when the headlines changed. */
  async wallet_checkup({ account, row, every }) {
    if (!account.wallet) {
      return { alerts: [], snapshot: row?.snapshot || {}, result: { text: 'The checkup reads EVM chains: link an EVM wallet to your account to have it checked.', not_checked: ['Wallet checkup'] } };
    }
    const r = await require('./home').checkup(account.wallet, { accountId: account.id });
    const headlines = r.parts.map(p => `${p.id}:${p.status}:${p.headline}`).sort().join('|');
    const actionable = r.parts.filter(p => ['bad', 'warn', 'good'].includes(p.status));
    const unknown = r.parts.filter(p => !p.ok);
    const changed = row?.snapshot?.headlines !== headlines;
    const alerts = [];
    if (every >= 168 || changed) {
      const worst = r.parts.some(p => p.status === 'bad') ? 'high' : actionable.length ? 'medium' : 'low';
      alerts.push({
        kind: 'checkup', severity: worst, dedupe: `checkup:${account.wallet}:${r.checked_at.slice(0, 13)}`,
        title: actionable.length ? `Your wallet checkup: ${actionable.map(p => p.headline.charAt(0).toLowerCase() + p.headline.slice(1)).join('; ')}` : 'Your wallet checkup: nothing to act on in the sources checked',
        detail: {
          reasons: [
            ...r.parts.filter(p => p.ok).map(p => ({ text: `${p.title}: ${p.headline}.`, source: p.source })),
            ...unknown.map(p => ({ text: `${p.title}: couldn't be checked (${p.reason}).`, source: 'RektBull' })),
          ],
          parts: r.parts.map(p => ({ id: p.id, status: p.status, headline: p.headline, href: p.href })),
        },
      });
    }
    return {
      alerts: alerts.map(a => ({ ...a, wallet: account.wallet })),
      snapshot: { headlines },
      result: { text: r.parts.map(p => `${p.title}: ${p.headline}`).join(' · '), not_checked: unknown.map(p => p.title) },
    };
  },

  /** New claimable rewards on the signed-in wallet and the watched ones. Each item is alerted once per amount. */
  async claim_assistant({ account, row }) {
    const wallets = await walletsFor(account, 'signed_in_and_watched');
    const claims = require('./claims');
    const seen = { ...(row?.snapshot?.seen || {}) };
    const alerts = [];
    const notChecked = [];
    let claimable = 0, usd = 0;
    for (const w of wallets) {
      let c;
      try { c = await claims.check(w, { accountId: account.id }); } catch (err) { notChecked.push(`${w}: ${err.message}`); continue; }
      for (const n of c.not_checked) notChecked.push(`${n.check} (${n.reason})`);
      for (const i of c.items.filter(x => x.status === 'claimable')) {
        claimable++; usd += i.claimable_usd || 0;
        const key = `${w}:${i.id}`;
        const amount = String(i.claimable_raw ?? '');
        if (seen[key] === amount) continue;
        seen[key] = amount;
        const worth = i.claimable_usd ? ` worth $${i.claimable_usd.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : '';
        alerts.push({
          kind: 'claimable', severity: 'medium', wallet: w, dedupe: `claim:${key}:${amount}`,
          title: `You can claim ${i.name}${worth}`,
          detail: { reasons: [{ text: `${i.name} on ${claims.CHAIN_NAMES?.[i.chain] || i.chain}, verified onchain. Claim from your own wallet; checking is free.`, source: i.source_label }], item: { id: i.id, chain: i.chain } },
        });
      }
    }
    return {
      alerts, snapshot: { seen },
      result: { text: claimable ? `${claimable} unclaimed${usd ? ` worth $${Math.round(usd * 100) / 100}` : ''} across ${wallets.length} wallet${wallets.length === 1 ? '' : 's'}` : `Nothing unclaimed in the sources checked (${wallets.length} wallet${wallets.length === 1 ? '' : 's'})`, not_checked: notChecked.slice(0, 10) },
    };
  },

  /** Each watched token re-scanned; a flag of medium or worse that wasn't there last time is alerted. */
  async token_watch({ account, row }) {
    const tokens = row?.settings?.tokens || [];
    const { scanToken } = require('./tokenRisk');
    const prev = row?.snapshot?.flags || {};
    const now = {};
    const alerts = [];
    const notChecked = [];
    for (const t of tokens) {
      const key = `${t.chain}:${t.token}`;
      let s;
      try { s = await scanToken({ chain: t.chain, token_address: t.token }); } catch (err) { notChecked.push(`${t.label || key}: ${err.message}`); if (prev[key]) now[key] = prev[key]; continue; }
      if (s.error) { notChecked.push(`${t.label || key}: ${s.error}`); continue; }
      if (s.incomplete) notChecked.push(`${t.label || key}: ${s.incomplete}`);
      const flags = s.flags.filter(f => RANK[f.severity] >= RANK.medium);
      now[key] = flags.map(f => `${f.id}:${f.severity}`);
      const before = new Set(prev[key] || []);
      const fresh = flags.filter(f => !before.has(`${f.id}:${f.severity}`));
      // The first scan of a token only records what's there; a later one alerts what's new.
      if (!prev[key] || !fresh.length) continue;
      const worst = fresh.reduce((w, f) => (RANK[f.severity] > RANK[w] ? f.severity : w), 'medium');
      alerts.push({
        kind: 'token_watch', severity: worst, wallet: account.wallet || account.solana_wallet,
        dedupe: `token:${key}:${fresh.map(f => `${f.id}:${f.severity}`).sort().join(',')}`,
        title: `${t.label || `${t.token.slice(0, 6)}…${t.token.slice(-4)}`} on ${t.chain}: ${fresh[0].title}${fresh.length > 1 ? ` (+${fresh.length - 1} more)` : ''}`,
        detail: { reasons: fresh.slice(0, 4).map(f => ({ text: `${f.title}. ${f.evidence || ''}`.trim(), source: f.source })), token: { chain: t.chain, token: t.token } },
      });
    }
    const flagged = Object.values(now).filter(f => f.length).length;
    return {
      alerts, snapshot: { flags: now },
      result: { text: `${tokens.length} token${tokens.length === 1 ? '' : 's'} checked, ${flagged} with a medium or worse flag`, not_checked: notChecked.slice(0, 10) },
    };
  },

  /**
   * Each token's launch checked once (src/services/launchSafety.js); a bundle found is alerted.
   * After that, only what the flagged groups hold is read again: wallets that sold another 20% or
   * more of what they bought at launch are alerted.
   */
  async launch_safety({ account, row }) {
    const ls = require('./launchSafety');
    const tokens = row?.settings?.tokens || [];
    const prev = row?.snapshot?.launches || {};
    const now = {};
    const alerts = [];
    const notChecked = [];
    const nameOf = t => t.label || `${t.token.slice(0, 6)}…${t.token.slice(-4)}`;
    for (const t of tokens) {
      const key = `${t.chain}:${t.token}`;
      const token = { chain: t.chain, token: t.token };
      try {
        if (!prev[key]) {
          const r = await ls.check(token);
          const groups = r.groups.filter(g => g.funder_kind !== 'busy' && g.bought_pct >= 3)
            .map(g => ({ funder: g.funder, wallets: g.wallets.map(w => ({ address: w.address })), bought_pct: g.bought_pct, holds_pct: g.holds_pct, reported_pct: g.holds_pct }));
          now[key] = { verdict: r.verdict, groups };
          if (r.verdict !== 'no_bundle_found') {
            alerts.push({
              kind: 'launch_safety', severity: r.verdict === 'bundle_found' ? 'high' : 'medium', wallet: account.wallet || account.solana_wallet, dedupe: `launch:${key}:found`,
              title: `${nameOf(t)} on ${t.chain}: ${r.summary.replace(/\.$/, '')}`,
              detail: { reasons: r.flags.filter(f => f.severity !== 'info').slice(0, 4).map(f => ({ text: `${f.title}. ${f.evidence}`, source: f.source })), token },
            });
          }
          continue;
        }
        const p = { ...prev[key], groups: prev[key].groups.map(g => ({ ...g })) };
        now[key] = p;
        if (!p.groups.length) continue;
        const holds = await ls.holdingsNow(t.chain, t.token, p.groups);
        for (const g of p.groups) {
          const h = holds[g.funder];
          if (h === null || h === undefined || !g.bought_pct) continue;
          // Compared with what they held when last reported, so slow selling adds up to an alert too.
          const reported = g.reported_pct ?? g.holds_pct;
          const soldBefore = reported === null || reported === undefined ? 0 : Math.max(0, Math.round((1 - reported / g.bought_pct) * 100));
          const soldNow = Math.max(0, Math.round((1 - h / g.bought_pct) * 100));
          if (soldNow - soldBefore >= 20) {
            alerts.push({
              kind: 'launch_safety', severity: 'critical', wallet: account.wallet || account.solana_wallet, dedupe: `launch:${key}:${g.funder}:sold:${Math.floor(soldNow / 20)}`,
              title: `${nameOf(t)} on ${t.chain}: bundle wallets are selling (${soldNow}% of what they bought at launch is gone)`,
              detail: { reasons: [{ text: `${g.wallets.length} wallets funded from ${g.funder.slice(0, 6)}…${g.funder.slice(-4)} bought ${g.bought_pct}% of the supply at launch and hold ${h}% now (${reported ?? 'unknown'}% when last reported).`, source: t.chain === 'solana' ? 'Solana RPC' : `${t.chain} RPC (balanceOf)` }], token },
            });
            g.reported_pct = h;
          }
          g.holds_pct = h;
        }
      } catch (err) {
        notChecked.push(`${nameOf(t)}: ${err.message}`);
        if (prev[key]) now[key] = prev[key];
      }
    }
    const bundles = Object.values(now).filter(x => x.verdict !== 'no_bundle_found').length;
    return {
      alerts, snapshot: { launches: now },
      result: { text: `${tokens.length} token${tokens.length === 1 ? '' : 's'} watched, ${bundles} with a bundle or possible bundle`, not_checked: notChecked.slice(0, 10) },
    };
  },
};

async function walletsFor(account, which) {
  const own = account.wallet ? [account.wallet.toLowerCase()] : []; // a Solana-only account has no EVM wallet of its own
  if (which === 'signed_in') return own;
  if (!(await passes.covering(account.id, 'risk_monitor'))) return own;
  const { rows } = await db.query('SELECT wallet FROM monitored_wallets WHERE account_id = $1', [account.id]);
  return [...new Set([...own, ...rows.map(r => r.wallet.toLowerCase())])];
}

/** Runs one agent for one account now, stores what it saw and raises its alerts. */
async function runOne(row) {
  const a = BY_ID[row.agent];
  const { rows: [account] } = await db.query('SELECT id, wallet, solana_wallet FROM accounts WHERE id = $1', [row.account_id]);
  const every = row.every_hours ?? a.default_every;
  if (a.plan === 'pro' && !(await passes.covering(row.account_id, 'risk_monitor'))) {
    await db.query(`UPDATE agent_settings SET last_error = 'Paused: Safety Pro has ended', next_run_at = now() + interval '1 day' WHERE account_id = $1 AND agent = $2`, [row.account_id, row.agent]);
    return { paused: true };
  }
  const out = await RUNNERS[row.agent]({ account, row, every });
  const raised = await raise(account.id, out.alerts.map(x => ({ ...x, wallet: x.wallet || account.wallet || account.solana_wallet })));
  await db.query(
    `UPDATE agent_settings SET snapshot = $3, last_result = $4, last_run_at = now(), last_error = NULL,
       next_run_at = now() + make_interval(mins => $5) WHERE account_id = $1 AND agent = $2`,
    // In minutes, so a schedule under an hour (Perps Guard's 5 minutes) works too.
    [row.account_id, row.agent, JSON.stringify(out.snapshot), JSON.stringify({ ...out.result, alerts: raised }), Math.max(1, Math.round(every * 60))],
  );
  return { alerts: raised, result: out.result };
}

/** The worker's job: run the agents that are due, a few at a time. */
async function tick({ limit, fast = false } = {}) {
  limit = limit ?? (fast ? FAST_PER_TICK : PER_TICK);
  const ids = Object.keys(RUNNERS).filter(id => FAST.includes(id) === fast && !agentStates.isOff(id));
  if (!ids.length) return 0;
  const { rows } = await db.query(
    'SELECT * FROM agent_settings WHERE enabled AND agent = ANY($1::text[]) AND next_run_at <= now() ORDER BY next_run_at LIMIT $2',
    [ids, limit],
  );
  for (const row of rows) {
    try { await runOne(row); } catch (err) {
      logger.warn('agent run failed', { agent: row.agent, account: row.account_id, error: err.message });
      await db.query('UPDATE agent_settings SET last_error = $3, next_run_at = now() + make_interval(mins => $4) WHERE account_id = $1 AND agent = $2', [row.account_id, row.agent, err.message.slice(0, 300), FAST.includes(row.agent) ? FAST_RETRY_MINUTES : RETRY_MINUTES]);
    }
  }
  return rows.length;
}

module.exports = { GRADUATION_WATCH_MAX, TOKEN_CHAINS, MEME_WATCH_MAX, sellLink, AGENTS, catalog, list, update, isOn, everyHours, tick, runOne, raise, parseTokens, scheduleText, AgentsRefused, TOKEN_WATCH_MAX, LAUNCH_SAFETY_MAX, TOKEN_LISTS, RUNNERS };
