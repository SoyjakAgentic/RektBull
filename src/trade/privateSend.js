/**
 * Private submission of the executors' fills (docs/PRIVATE_SEND.md): a signed
 * fill sent where bots watching the public mempool can't see it and trade
 * around it (a "sandwich", which pushes a fill down to the user's floor).
 *
 *   - BNB Chain: privacy RPCs that hand transactions to block builders
 *     without broadcasting them (MEME_PRIVATE_SEND; by default 48 Club's and
 *     BlockRazor's "full privacy" mode, both listed as free by BNB Chain's MEV
 *     guide). The same signed transaction goes to each; only one can land.
 *   - Solana: Jito's sendTransaction with bundleOnly=true (SOLANA_JITO_URL: one
 *     block engine or several, by region), a single-transaction bundle that runs
 *     whole or not at all, with a tip to a Jito tip account in the same
 *     transaction, paid by RektBull's executor. Jito allows one send a second
 *     from an address in each region, so each send takes the region free
 *     soonest. And at the same time, when HELIUS_SENDER_URL is set, Helius
 *     Sender's staked route (swqos_only, mev-protect), with Helius's own tip in
 *     the same transaction: the same signed transaction, so it lands once.
 *   - Ethereum: Flashbots Protect, sharing only the transaction's hash
 *     (hint=hash: its own builder, reverts never land), and MEV Blocker's
 *     full-privacy endpoint (no rebates), at once. Sent the usual way only
 *     after PRIVATE_SEND_GRACE_MS_ETHEREUM (five blocks), not the 12 seconds
 *     of the other chains.
 *   - Base, Arbitrum and Robinhood Chain: none by default. Their sequencers
 *     order transactions and there is no public mempool to watch.
 *
 * Never a reason for an exit to wait: if every relay refuses, the order
 * services send the same transaction the usual way at once, and one that
 * hasn't landed within PRIVATE_SEND_GRACE_MS is sent the usual way too. It's
 * the same signed transaction (same hash, same nonce or blockhash), so it can
 * only land once. Every call is counted (usage.track).
 */
const axios = require('axios');
const env = require('../config/env');
const usage = require('../providers/usage');
const track = (provider, fn) => usage.track(provider, fn); // read at each call (a test can watch what's counted)
const { cached } = require('../lib/cache');
const logger = require('../config/logger');

let transport = async (url, body, timeout) => (await axios.post(url, body, { timeout })).data;
let get = async (url, timeout) => (await axios.get(url, { timeout })).data;

const host = url => { try { return new URL(url).hostname; } catch { return 'relay'; } };
const NAMES = { 'rpc.48.club': '48 Club', 'bsc.blockrazor.xyz': 'BlockRazor', 'rpc.flashbots.net': 'Flashbots Protect', 'rpc.mevblocker.io': 'MEV Blocker' };
/** A relay's name for users and logs ("48 Club"), from its URL. */
const relayName = url => NAMES[host(url)] || host(url);

/** The privacy relays for an EVM chain ([] when none). */
function relays(chain) {
  return [].concat(env.memePrivateSend?.[chain] || []).filter(u => /^https:\/\//.test(u));
}

/** How long a privately sent transaction is given before it goes the usual way too: longer on Ethereum. */
// Ethereum's longer grace is for a relay holding the transaction: one sent only the usual way (no relay configured, so
// recorded 'public') waits the usual grace before it's sent again, as on any chain (#238 review).
const graceMs = (chain, via = 'private') => (chain === 'ethereum' && via !== 'public' ? env.privateSendGraceMsEthereum : env.privateSendGraceMs);

/**
 * A signed EVM transaction to every privacy relay for its chain, at once:
 * { accepted: [names], refused: [{ relay, error }], unsure }. A relay that answers
 * "already known" accepted it earlier; unsure means some relay didn't answer plainly (a timeout, a lost connection,
 * a 5xx), so it may hold the transaction.
 */
async function sendEvm(chain, raw) {
  const list = relays(chain);
  const results = await Promise.all(list.map(async url => {
    try {
      const data = await track(`private-send:${host(url)}`, () => transport(url, { jsonrpc: '2.0', id: 1, method: 'eth_sendRawTransaction', params: [raw] }, 5000));
      if (data?.error && !/already known|known transaction/i.test(data.error.message || '')) throw new Error(data.error.message || 'refused');
      return { ok: true, relay: relayName(url) };
    } catch (err) {
      // A plain refusal: a JSON-RPC error or an HTTP 4xx. A timeout, a lost connection or a 5xx may have reached the
      // relay all the same: unsure.
      const status = err.response?.status;
      const definite = status ? status < 500 : !err.code && !err.request;
      return { ok: false, relay: relayName(url), error: (status ? `HTTP ${status}` : err.message || String(err)).slice(0, 200), definite };
    }
  }));
  const accepted = results.filter(r => r.ok).map(r => r.relay);
  const refused = results.filter(r => !r.ok).map(({ relay, error }) => ({ relay, error }));
  if (refused.length) logger.warn('private send: a relay refused a fill', { chain, refused });
  // unsure: some relay didn't plainly refuse it, so it may hold the transaction.
  return { accepted, refused, unsure: results.some(r => !r.ok && !r.definite) };
}

/* ── Jito (Solana) ── */

/** Jito's block engines (SOLANA_JITO_URL, comma-separated): one a second from an address in each. */
const jitoUrls = () => String(env.solanaJitoUrl || '').split(',').map(u => u.trim().replace(/\/+$/, '')).filter(u => /^https:\/\//.test(u));
const JITO_MIN_TIP = 1000; // lamports: Jito's minimum for a bundle
const JITO_SPACING_MS = 1100; // Jito's limit: one request a second from an address, per region
const JITO_WAIT_MS = 300; // the longest a send waits for a region to be free; longer, it goes the other ways at once
const nextFree = new Map(); // block engine → when it may be sent to again

/**
 * Jito's tip accounts (8): the pinned list (JITO_TIP_ACCOUNTS, below), the executor's tips as the users' (trade service
 * second audit, TS-6), never one a block engine names at the time. Never in a lookup table (Jito's rule).
 */
async function tipAccounts() {
  return JITO_TIP_ACCOUNTS;
}

/**
 * The tip for a fill, in lamports: what bundles that landed lately paid (Jito's tip floor, kept a minute), the 75th
 * percentile for one that's a race or must land (copies, snipes, stop-losses, Meme Watch exits), else the 50th; at
 * least Jito's minimum, at most SOLANA_JITO_TIP_MAX_LAMPORTS.
 */
async function tipLamports(urgent) {
  const max = Math.max(JITO_MIN_TIP, env.solanaJitoTipMaxLamports);
  let floor = null;
  try {
    floor = await cached('jito:tip_floor', 60, async () => {
      const data = await track('jito', () => get('https://bundles.jito.wtf/api/v1/bundles/tip_floor', 5000));
      const row = [].concat(data || [])[0] || {};
      return { p50: Number(row.landed_tips_50th_percentile), p75: Number(row.landed_tips_75th_percentile) };
    });
  } catch (err) {
    logger.warn('private send: Jito\'s tip floor not read', { error: err.message });
  }
  const sol = urgent ? floor?.p75 : floor?.p50;
  // Jito gives these in SOL (e.g. 0.00001); anything unreadable is the minimum.
  const lamports = Number.isFinite(sol) && sol > 0 ? Math.ceil(sol * 1e9) : JITO_MIN_TIP;
  return Math.min(max, Math.max(JITO_MIN_TIP, lamports));
}

/** Whether Solana fills go through Jito. */
const jitoOn = () => jitoUrls().length > 0;

/**
 * The block engine a send may use now: the one free soonest, held for it at once (so sends at the same moment take
 * different regions), or null when none is free within JITO_WAIT_MS. Skip: block engines that just refused.
 */
function takeRegion(skip = []) {
  const now = Date.now();
  const free = jitoUrls().filter(u => !skip.includes(u)).map(u => ({ u, at: Math.max(now, nextFree.get(u) || 0) })).sort((a, b) => a.at - b.at)[0];
  if (!free || free.at - now > JITO_WAIT_MS) return null;
  nextFree.set(free.u, free.at + JITO_SPACING_MS);
  return free;
}

/**
 * A signed Solana transaction (base64, with its tip in it) to Jito as a single-transaction bundle: { ok, error, region }.
 * Each send takes the block engine free soonest (one a second each, Jito's limit); one that says it's rate limited is
 * held a second more and the next free one tried, once. None free: { ok: false }, at once, so nothing waits on Jito.
 */
async function sendJito(wire) {
  const tried = [];
  let error = 'every Jito block engine was used in the last second';
  let unsure = false;
  for (let i = 0; i < 2; i++) {
    const r = takeRegion(tried);
    if (!r) break;
    tried.push(r.u);
    if (r.at > Date.now()) await new Promise(res => setTimeout(res, r.at - Date.now()));
    const sent = { at: false };
    try {
      // A refusal in the reply is thrown inside the count, so the Services screen counts it as an error.
      await track('jito', async () => {
        sent.at = true;
        const data = await transport(`${r.u}/api/v1/transactions?bundleOnly=true`, { jsonrpc: '2.0', id: 1, method: 'sendTransaction', params: [wire, { encoding: 'base64' }] }, 5000);
        if (data?.error) throw Object.assign(new Error(data.error.message || 'refused'), { refused: true, limited: /rate.?limit|congested|too many/i.test(data.error.message || '') });
      });
      return { ok: true, region: host(r.u) };
    } catch (err) {
      error = (err.response?.status ? `HTTP ${err.response.status}` : err.message || String(err)).slice(0, 200);
      unsure = unsure || mayHaveTaken(err, sent.at);
      if (!(err.limited || err.response?.status === 429)) break;
      nextFree.set(r.u, Date.now() + JITO_SPACING_MS);
    }
  }
  logger.warn('private send: Jito didn\'t take a fill', { error, unsure });
  return unsure ? { ok: false, error, unsure } : { ok: false, error };
}

/**
 * Whether a route may hold a transaction it didn't say it took: sent, but no reply came (a timeout, a dropped
 * connection), so it may have taken it and the reply was lost. A refusal in its reply, an HTTP error, or a connection
 * that never opened (refused, no such host) is a definite no (#207 review).
 */
const NEVER_CONNECTED = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']);
const mayHaveTaken = (err, sent) => sent && !err.refused && !err.response && !NEVER_CONNECTED.has(err.code) && !NEVER_CONNECTED.has(err.cause?.code);

/**
 * Jito's 8 tip accounts on mainnet (docs.jito.wtf/lowlatencytxnsend, getTipAccounts' example, read 21 December 2026:
 * "The tip accounts have remained constant"). A trade the user signs tips only one of these (or Sender's, below), the
 * same list the browser's signing guard pins (public/guard.js), never one read at the time.
 */
const JITO_TIP_ACCOUNTS = Object.freeze([
  '96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5', 'HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe',
  'Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY', 'ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt6iGPaS49',
  'DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh', 'ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt',
  'DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL', '3AVi9Tg9Uo68tJfuvoKvqKNWKkC5wPdSSdeBnizKZ6jT',
]);
const USER_TIP_MAX_LAMPORTS = 10_000_000; // the most a user can tip a route on a trade: 0.01 SOL (the guard's cap too)

/* ── Helius Sender (Solana) ── */

// Helius Sender's tip accounts on mainnet (helius.dev/docs/sending-transactions/sender, read 21 December 2026).
const SENDER_TIP_ACCOUNTS = Object.freeze([
  '4ACfpUFoaSD9bfPdeu6DBt89gB6ENTeHBXCAi87NhDEE', 'D2L6yPZ2FmmmTKPgzaMKdhu6EWZcTpLy1Vhx8uvZe7NZ',
  '9bnz4RShgq1hAnLnZbP8kbgBg1kEmcJBYQq3gQbmnSta', '5VY91ws6B2hMmBFRsXkoAAdsPHBJwRfBht4DXox3xkwn',
  '2nyhqdwKcJZR2vcqCyrYsaPVdAnFoJjiksCXJ7hfEYgD', '2q5pghRs6arqVjRvT5gfgWfWcHWmw1ZuCzphgd5KfWGJ',
  'wyvPkWjVZz1M8fHQnMMCDTQDbkManefNNhweYk5WkcF', '3KCKozbAaF75qEU33jtzozcJ29yJuaLJTy2jFdzUY8bT',
  '4vieeGHPYPG2MmyPRcYjdiDmmhN3ww7hsFNap8pVN3Ey', '4TQLFNWK8AovT1gFvda5jfw2oJeRMKEmw7aH6MGBJ3or',
]);
const SENDER_MIN_TIP = 5000; // lamports: Sender's minimum on its staked-only (swqos_only) route

/** Helius Sender's URL (HELIUS_SENDER_URL, a secret: the key is in it) with its staked-only and MEV Protect routing, or ''. */
function senderUrl() {
  const raw = String(env.heliusSenderUrl || '').trim();
  if (!/^https:\/\//.test(raw)) return '';
  try {
    const u = new URL(raw);
    u.searchParams.set('swqos_only', 'true');
    u.searchParams.set('mev-protect', 'true');
    return u.toString();
  } catch { return ''; }
}

/** Whether Solana fills also go through Helius Sender. */
const senderOn = () => !!senderUrl();

/** Sender's tip: one of its tip accounts, at random, and SOLANA_SENDER_TIP_LAMPORTS (at least Sender's minimum). */
function senderTip() {
  return { account: SENDER_TIP_ACCOUNTS[require('crypto').randomInt(SENDER_TIP_ACCOUNTS.length)], lamports: Math.max(SENDER_MIN_TIP, Number(env.solanaSenderTipLamports) || 0) };
}

/** The least priority price (micro-lamports a unit) a fill may have: Sender refuses one with no compute-unit price. */
const leastPriorityPrice = () => (senderOn() ? 1 : 0);

/**
 * Text from Sender's reply with its URL and key taken out (the key is in HELIUS_SENDER_URL, a secret), before it's
 * logged or kept: the configured URL, its query values, any URL, and anything written as a key.
 */
function scrubSender(text) {
  let s = String(text);
  const raw = String(env.heliusSenderUrl || '').trim();
  if (raw) {
    s = s.split(raw).join('[Sender URL]');
    try { for (const v of new URL(raw).searchParams.values()) if (v.length >= 6) s = s.split(v).join('[key]'); } catch { /* not a URL: nothing more to take out */ }
  }
  return s.replace(/https?:\/\/\S+/gi, '[URL]').replace(/(api[-_]?key|apikey|token|key)([=:]\s*)[^\s&"',]+/gi, '$1$2[key]');
}

/** A signed Solana transaction (base64, with Sender's tip in it) to Helius Sender: { ok, error }. Never thrown. */
async function sendSender(wire) {
  const sent = { at: false };
  try {
    // A refusal in the reply is thrown inside the count, so the Services screen counts it as an error.
    await track('helius-sender', async () => {
      sent.at = true;
      const data = await transport(senderUrl(), { jsonrpc: '2.0', id: 1, method: 'sendTransaction', params: [wire, { encoding: 'base64', skipPreflight: true, maxRetries: 0 }] }, 5000);
      if (data?.error) throw Object.assign(new Error(scrubSender(data.error.message || 'refused')), { refused: true });
    });
    return { ok: true };
  } catch (err) {
    const error = scrubSender(err.response?.status ? `HTTP ${err.response.status}` : err.message || String(err)).slice(0, 200);
    const unsure = mayHaveTaken(err, sent.at);
    logger.warn('private send: Helius Sender didn\'t take a fill', { error, unsure });
    return unsure ? { ok: false, error, unsure } : { ok: false, error };
  }
}

/**
 * The tips a Solana fill carries, in the fill itself (so they're paid only if it lands), each to an account named in
 * the transaction, never a lookup table's: [{ route: 'jito' | 'sender', account, lamports }]. Jito's is left out when
 * its tip accounts can't be read.
 */
async function solanaTips(urgent) {
  const tips = [];
  if (jitoOn()) {
    try {
      const accounts = await tipAccounts();
      tips.push({ route: 'jito', account: accounts[require('crypto').randomInt(accounts.length)], lamports: await tipLamports(urgent) });
    } catch (err) {
      logger.warn('private send: Jito\'s tip accounts not read; not through Jito', { error: err.message });
    }
  }
  if (senderOn()) tips.push({ route: 'sender', ...senderTip() });
  return tips;
}

/**
 * The tips a trade the user signs carries, from their own settings (trade/rules.js send_tip_lamports, send_tip_route):
 * { tips: [{ route, account, lamports }], note } for each route asked for that's on here, at the amount they chose,
 * each to one of the route's own tip accounts at random. A route asked for that's off here is left out, saying so.
 */
function userTips({ send_tip_lamports: lamports, send_tip_route: route } = {}) {
  const tips = [];
  const off = [];
  if (!(lamports > 0)) return { tips, note: null };
  const pick = list => list[require('crypto').randomInt(list.length)];
  if (route === 'jito' || route === 'both') {
    if (jitoOn() && lamports >= JITO_MIN_TIP) tips.push({ route: 'jito', account: pick(JITO_TIP_ACCOUNTS), lamports });
    else off.push('Jito isn\'t set up here (SOLANA_JITO_URL)');
  }
  if (route === 'sender' || route === 'both') {
    if (senderOn() && lamports >= SENDER_MIN_TIP) tips.push({ route: 'sender', account: pick(SENDER_TIP_ACCOUNTS), lamports });
    else off.push(senderOn() ? `Helius Sender takes at least ${SENDER_MIN_TIP} lamports` : 'Helius Sender isn\'t set up here (HELIUS_SENDER_URL)');
  }
  const note = off.length ? `${off.join('; ')}, so ${tips.length ? 'that route was left out' : 'no tip was added and the trade goes the usual way'}.` : null;
  return { tips, note };
}

/** What a fill with these tips is recorded as sent through: 'jito', 'sender', 'jito+sender', or 'public' for none. */
const viaOf = tips => tips.map(t => t.route).sort().join('+') || 'public';

/**
 * A signed Solana transaction to each route it carries a tip for, at the same time (the same transaction, so it lands
 * once): { accepted: ['jito', 'sender'], unsure: [] }. `unsure`: routes that gave no answer, so may hold it anyway. None
 * accepted and none unsure: the caller may send it the usual way at once.
 */
async function sendSolana(wire, tips) {
  const routes = tips.map(t => t.route);
  const results = await Promise.all([
    routes.includes('jito') ? sendJito(wire).then(r => ({ route: 'jito', ...r })) : null,
    routes.includes('sender') ? sendSender(wire).then(r => ({ route: 'sender', ...r })) : null,
  ]);
  const done = results.filter(Boolean);
  return { accepted: done.filter(r => r.ok).map(r => r.route), unsure: done.filter(r => r.unsure).map(r => r.route) };
}

/**
 * Whether a send failed only because the chain's RPC couldn't be reached (no reply, a timeout, a server error), not
 * because the node refused the transaction. Such a failure says nothing about the transaction (a privately sent one may
 * have landed), so it's tried again, never failed. A reply from the node (a JSON-RPC error) is a refusal.
 */
const UNREACHABLE_CODES = new Set(['NETWORK_ERROR', 'TIMEOUT', 'SERVER_ERROR', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNABORTED']);
const UNREACHABLE = /ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|fetch failed/i;
function unreachable(err) {
  if (!err) return false;
  if (err.error?.code !== undefined || err.info?.error?.code !== undefined) return false; // the node replied
  if (UNREACHABLE_CODES.has(err.code) || UNREACHABLE_CODES.has(err.cause?.code)) return true;
  return [err.shortMessage, err.message, err.cause?.message].some(m => typeof m === 'string' && UNREACHABLE.test(m));
}

/**
 * A no-op in a signed trade's place: a 0-value transfer from the executor to itself, at the trade's nonce, with a fee
 * at least 30% higher (and at least the chain's own now), so only one of the two can land. Used where the trade mustn't
 * be sent again but a relay may still hold it: the nonce is used either way, so the executor's later transactions (its
 * exits) aren't held behind it. It moves nothing. Signed (and its signature logged) here; the caller records it, then
 * broadcasts it. Returns { raw, hash }.
 */
/**
 * Whether a recorded trade's signed transaction is the account's own (an executor counts only its own trades' nonces:
 * one a previous executor signed, still followed after a change of key, holds that account's nonce, not this one's).
 * A trade whose transaction is missing or can't be read counts as its own: the safe side is a nonce skipped, not reused.
 */
function signedBy(rawTx, address) {
  if (!rawTx || !address) return true;
  try { return require('ethers').ethers.Transaction.from(rawTx).from.toLowerCase() === String(address).toLowerCase(); } catch { return true; }
}

/** The account that signed a recorded transaction, lowercased, or null if it can't be read. */
function signerOf(rawTx) {
  try { return require('ethers').ethers.Transaction.from(rawTx).from.toLowerCase(); } catch { return null; }
}

/**
 * The most a budget no-op re-signed at a higher fee may pay per gas (OPEN_ITEMS 13), in wei: NOOP_MAX_FEE_GWEI_<CHAIN>,
 * else these defaults. Above it, the no-op waits for fees to fall and the owners are told (noOpStuck).
 */
const NOOP_MAX_FEE_GWEI = { ethereum: 60, arbitrum: 1, base: 2, bsc: 10, robinhood: 1 };
function noOpCeiling(chain) {
  const v = Number(process.env[`NOOP_MAX_FEE_GWEI_${String(chain).toUpperCase()}`] || NOOP_MAX_FEE_GWEI[chain] || 0);
  const wei = v * 1e9; // "Infinity", or so large it overflows: no ceiling (nothing re-priced, the owners told), never a throw
  return Number.isFinite(wei) && wei > 0 ? BigInt(Math.round(wei)) : 0n;
}
/**
 * The most the executor's own trades (budget buys and sales, meme order fills) may pay per gas, in wei:
 * EXECUTOR_MAX_FEE_GWEI_<CHAIN>, else the no-op's ceiling (trade service second audit, TS-5). A setting that isn't a
 * positive number of gwei ("2gwei", "0", "Infinity") never turns the ceiling off: the no-op's is used, and it's logged
 * (#272 review).
 */
function tradeFeeCeiling(chain) {
  const name = `EXECUTOR_MAX_FEE_GWEI_${String(chain).toUpperCase()}`;
  const own = process.env[name];
  if (!own) return noOpCeiling(chain);
  const wei = /^\s*\d+(\.\d+)?\s*$/.test(own) ? Number(own) * 1e9 : NaN;
  if (Number.isFinite(wei) && wei > 0) return BigInt(Math.round(wei));
  logger.error('private send: the executor\'s fee ceiling setting isn\'t a number of gwei; the no-op\'s ceiling is used', { setting: name, value: own });
  return noOpCeiling(chain);
}

/**
 * An executor trade's fee kept under its chain's ceiling (TS-5), before it's signed: what the RPC filled in is lowered
 * to the ceiling (a priority fee never above the most per gas), and when the node's own price now (eth_gasPrice) is
 * over it, nothing is signed: an Error with `feeCeiling`, and the owners are told (once a day a chain). A bad or lying
 * RPC can't make the executor pay more than the ceiling per gas; a real fee spike holds the trades until it passes.
 */
async function capTradeFee(chain, t, fee, label) {
  const ceiling = tradeFeeCeiling(chain);
  if (!ceiling) return t;
  const gwei = v => Number(v) / 1e9;
  const now = fee?.gasPrice ?? null;
  if (now !== null && BigInt(now) > ceiling) {
    const env = `EXECUTOR_MAX_FEE_GWEI_${String(chain).toUpperCase()}`;
    await require('../alerts/owners').alertOwners({ monitorKind: 'executor_fee', source: 'RektBull\'s budget executor (trade service)' },
      `executor_fee:${chain}`, `The executor's trades on ${chain} are held: fees are over the ceiling`,
      `The network fee on ${chain} now (${gwei(now)} gwei, from RektBull's RPC) is over the executor's ceiling (${gwei(ceiling)} gwei, ${env}), so ${label} and the executor's other trades there wait until it falls. Budget exits wait too. If the fee is real, raising the ceiling lets them pay it; if not, the RPC endpoint is answering wrongly.`)
      .catch(() => {});
    throw Object.assign(new Error(`the network fee on ${chain} now (${gwei(now)} gwei) is over RektBull's ceiling (${gwei(ceiling)} gwei): it waits until it falls`), { feeCeiling: true });
  }
  const min = (a, b) => (a < b ? a : b);
  if (t.maxFeePerGas != null) {
    t.maxFeePerGas = min(BigInt(t.maxFeePerGas), ceiling);
    if (t.maxPriorityFeePerGas != null) t.maxPriorityFeePerGas = min(BigInt(t.maxPriorityFeePerGas), t.maxFeePerGas);
  }
  if (t.gasPrice != null) t.gasPrice = min(BigInt(t.gasPrice), ceiling);
  return t;
}

/** A no-op not mined this long after it was signed is re-signed at a higher fee (noOpFor's `over`). */
const NOOP_REPRICE_MS = 10 * 60_000;

/**
 * A budget no-op that can't be re-priced (the chain's ceiling) and still isn't mined: the owners are alerted, at most
 * once a day for that chain and nonce, with how many of the executor's trades on that chain wait behind it (meme and
 * DEX budgets share the executor) and how many of its trades are held by a no-op of their own.
 */
async function noOpStuck({ chain, label, signer, nonce, ceiling, error }) {
  const db = require('../config/db');
  const { rows } = await db.query(
    `SELECT raw_tx, nonce, (noop_tx IS NOT NULL) AS noop FROM meme_budget_trades WHERE chain = $1 AND state = 'sent' AND nonce IS NOT NULL
     UNION ALL SELECT raw_tx, nonce, (noop_tx IS NOT NULL) AS noop FROM dex_budget_trades WHERE chain = $1 AND state = 'sent' AND nonce IS NOT NULL`, [chain]);
  const mine = rows.filter(r => signedBy(r.raw_tx, signer));
  const behind = mine.filter(r => Number(r.nonce) > Number(nonce)).length;
  const withNoOp = mine.filter(r => r.noop).length;
  const gwei = Number(ceiling) / 1e9;
  await require('../alerts/owners').alertOwners({ monitorKind: 'budget_noop', source: 'RektBull\'s budget executor (trade service)' },
    `noop_stuck:${chain}:${nonce}`, `A budget no-op on ${chain} isn't being mined`,
    `The no-op at the executor's nonce ${nonce} on ${chain} (${label}) hasn't been mined, and ${error}${gwei > 0 ? ` (${gwei} gwei, NOOP_MAX_FEE_GWEI_${String(chain).toUpperCase()})` : ''}. ` +
    `${behind} of the executor's trades on ${chain} wait behind it, exits included, and ${withNoOp} of its trades there are held by a no-op of their own. ` +
    'It is sent again each pass and re-signed once fees allow; raising the ceiling lets it pay more now.');
}

/**
 * over: a no-op already signed at this nonce that hasn't been mined (OPEN_ITEMS 13): this one is re-signed from its fees
 * (30% up, and at least the chain's own now), never above `ceiling` (wei; noOpCeiling), and only if that still raises
 * both fees by the 10% a node needs to take a replacement; else err.atCeiling, and nothing is signed.
 */
async function noOpFor(rawTx, exec, p, label, { over = null, ceiling = 0n } = {}) {
  const { ethers } = require('ethers');
  // Either of these is final (err.noNoOp): there can never be a no-op for this trade. Anything after (the fee read is
  // caught; the signature log, the signer) may work at the next try.
  const never = m => Object.assign(new Error(m), { noNoOp: true });
  let orig;
  try { orig = ethers.Transaction.from(rawTx); } catch (err) { throw never(`the trade's signed transaction can't be read: ${err.message}`); }
  // Only the account that signed the trade can use its nonce: never another (a changed executor) in its place.
  if (!orig.from || orig.from.toLowerCase() !== String(exec.address).toLowerCase()) throw never(`the trade was signed by ${orig.from}, not the executor now (${exec.address})`);
  let prev = null;
  if (over) {
    try { prev = ethers.Transaction.from(over); } catch (err) { throw never(`the no-op to replace can't be read: ${err.message}`); }
    if (prev.nonce !== orig.nonce || !prev.from || prev.from.toLowerCase() !== orig.from.toLowerCase()) throw never('the no-op to replace isn\'t at this trade\'s nonce');
  }
  const base = prev || orig;
  const fee = await p.getFeeData().catch(() => ({}));
  const up = (was, now) => { const x = (BigInt(was ?? 0n) * 13n) / 10n + 1n; return now != null && BigInt(now) > x ? BigInt(now) : x; };
  const t = { to: exec.address, value: 0n, data: '0x', nonce: orig.nonce, chainId: orig.chainId, gasLimit: 21_000n };
  if (orig.type === 2) {
    Object.assign(t, { type: 2, maxPriorityFeePerGas: up(base.maxPriorityFeePerGas, fee.maxPriorityFeePerGas), maxFeePerGas: up(base.maxFeePerGas, fee.maxFeePerGas) });
    if (t.maxFeePerGas < t.maxPriorityFeePerGas) t.maxFeePerGas = t.maxPriorityFeePerGas;
  } else Object.assign(t, { type: 0, gasPrice: up(base.gasPrice, fee.gasPrice) });
  if (prev) {
    const cap = BigInt(ceiling || 0n);
    const enough = (now, was) => BigInt(now) * 100n >= BigInt(was ?? 0n) * 110n;
    if (t.type === 2) {
      if (cap > 0n && t.maxFeePerGas > cap) t.maxFeePerGas = cap;
      if (t.maxPriorityFeePerGas > t.maxFeePerGas) t.maxPriorityFeePerGas = t.maxFeePerGas;
    } else if (cap > 0n && t.gasPrice > cap) t.gasPrice = cap;
    const ok = cap > 0n && (t.type === 2
      ? enough(t.maxFeePerGas, prev.maxFeePerGas) && enough(t.maxPriorityFeePerGas, prev.maxPriorityFeePerGas)
      : enough(t.gasPrice, prev.gasPrice));
    if (!ok) throw Object.assign(new Error(cap > 0n ? 'its fee can\'t be raised the 10% a node needs without going over the chain\'s ceiling' : 'no fee ceiling is set for this chain'), { atCeiling: true });
  }
  await require('./signers').logSignature(exec.address, ethers.Transaction.from(t).unsignedHash, label);
  const raw = await exec.signer.signTransaction(t);
  return { raw, hash: ethers.keccak256(raw) };
}

module.exports = {
  relays, relayName, sendEvm, graceMs, jitoOn, jitoUrls, tipAccounts, tipLamports, sendJito, JITO_MIN_TIP, unreachable, noOpFor, signedBy, signerOf,
  noOpCeiling, NOOP_REPRICE_MS, noOpStuck, tradeFeeCeiling, capTradeFee,
  senderOn, senderTip, sendSender, scrubSender, SENDER_TIP_ACCOUNTS, SENDER_MIN_TIP, leastPriorityPrice, solanaTips, viaOf, sendSolana,
  JITO_TIP_ACCOUNTS, USER_TIP_MAX_LAMPORTS, userTips,
  _setTransport: (post, getter) => { transport = post; if (getter) get = getter; nextFree.clear(); },
  _resetSpacing: () => nextFree.clear(),
};
