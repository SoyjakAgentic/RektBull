/**
 * Automatic Polymarket trading through RektBull's Session Key
 * (docs/POLYMARKET.md, "Automatic trading"; docs.polymarket.com/trading/session-keys).
 *
 * The permission: the user's own key signs `authorizeSessionSigner` for
 * RektBull's key on their Deposit Wallet, sent through Polymarket's relayer.
 * Polymarket enforces that the key can trade and never withdraw. Its term is a
 * fixed 180 days (Polymarket allows no other); RektBull stops at the user's own
 * earlier date. Polymarket has no onchain per-order or per-day limits, so the
 * user's limits are kept by RektBull here, not onchain, and the page says so.
 * Revoking cancels the key's open orders; RektBull also stops at once.
 *
 * What it places:
 *   - the AI's entries (unless the user turned them off), from a researched
 *     forecast (forecasts/), when the AI's probability beats the price by
 *     `auto_edge_pct` points at medium or high confidence: a fill-and-kill buy
 *     at no worse than the forecast's price limit, between `auto_min_order_usd`
 *     and the user's limits. The fee, from Safety Pro AI credits, is
 *     `auto_fee_pct` of what fills, at least `auto_fee_min_usd`, charged only
 *     when an entry fills. The worker researches the forecast and writes its
 *     plan; the trade service places it (queueForecast, placePending), as it
 *     alone holds the key.
 *   - copies of a trader the user follows (polymarket/copy.js, the owner's
 *     widening of 3 December 2026): fill-and-kill buys within the user's price
 *     limit over the trader's price, and sales of only what copying bought, to
 *     follow the trader's exits. The money stays in the user's Polymarket
 *     wallet. No AI-credit fee: the AI builder code is the fee.
 * Every buy counts against the same per-order and 24-hour limits.
 *
 * Orders are signed by RektBull's key (KMS in production) with the Deposit
 * Wallet as maker and signer, wrapped for the Deposit Wallet and in the session
 * envelope, and sent with RektBull's key's own CLOB API credentials.
 */
const crypto = require('crypto');
const { ethers } = require('ethers');
const db = require('../config/db');
const { ident } = require('../lib/sqlText'); // a table or column name, only from a fixed list
const ORDER_TABLES = ['polymarket_auto_orders', 'polymarket_copy_orders']; // the orders the key places
const env = require('../config/env');
const logger = require('../config/logger');
const pm = require('../providers/polymarket');
const services = require('../admin/services');
const stops = require('../admin/stops');
const orders = require('./orders');
const wallets = require('./wallets');
const desk = require('./desk');
const { CHAIN_ID } = require('./contracts');

const DAY = 86400000;
const MAX_STOP_DAYS = 179; // inside Polymarket's fixed 180 days
const SESSION_LOCK_ID = 727047; // with the session: one buy at a time per session (each lock's number is its own: test/advisoryLocks.test.js)

class AutoRefused extends Error {
  constructor(message, status = 422, code = 'auto_refused') { super(message); this.status = status; this.code = code; }
}
const no = (m, status, code) => { throw new AutoRefused(m, status, code); };
const walletChange = require('../auth/walletChange');
const { RISK_LINE } = require('../lib/risk'); // the line after every "most you can lose"
const fsettings = () => require('../forecasts/settings').get();

/* ── RektBull's Session Key ── */

let signerOverride = null;
const setSignerForTests = s => { signerOverride = s; };
async function sessionSigner() {
  let s = signerOverride;
  if (!s) {
    if (env.kmsPolymarketSessionKeyVersion) s = new (require('../trade/kmsSigner').KmsSigner)({ keyVersion: env.kmsPolymarketSessionKeyVersion });
    // Polymarket has no test network, so a plaintext key is taken only by the tests, never by a deployed server.
    else if (env.devPolymarketSessionKey && env.nodeEnv === 'test') s = new ethers.Wallet(env.devPolymarketSessionKey);
    else if (env.devPolymarketSessionKey) no('DEV_POLYMARKET_SESSION_KEY is taken only by the tests: Polymarket has no test network. Use KMS_POLYMARKET_SESSION_KEY_VERSION.', 503, 'not_set_up');
    else no('RektBull\'s Polymarket Session Key isn\'t set up (KMS_POLYMARKET_SESSION_KEY_VERSION).', 503, 'not_set_up');
  }
  const address = (await s.getAddress()).toLowerCase();
  if (address !== env.polymarketSessionAddress) no(`The Session Key is ${address}, but POLYMARKET_SESSION_ADDRESS says ${env.polymarketSessionAddress || 'nothing'}.`, 503, 'not_set_up');
  return s;
}

/** RektBull's key's own CLOB API credentials (L1 ClobAuth signed by the key), kept in memory only. */
let creds = null;
async function clobCredentials() {
  if (creds) return creds;
  const s = await sessionSigner();
  const address = ethers.getAddress(await s.getAddress());
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = await s.signTypedData({ name: 'ClobAuthDomain', version: '1', chainId: CHAIN_ID },
    { ClobAuth: [{ name: 'address', type: 'address' }, { name: 'timestamp', type: 'string' }, { name: 'nonce', type: 'uint256' }, { name: 'message', type: 'string' }] },
    { address, timestamp, nonce: 0, message: 'This message attests that I control the given wallet' });
  const headers = { POLY_ADDRESS: address, POLY_SIGNATURE: signature, POLY_TIMESTAMP: timestamp, POLY_NONCE: '0' };
  let out = await pm.http.get(`${pm.CLOB}/auth/derive-api-key`, { headers, timeout: 10000, validateStatus: () => true });
  if (!out.data?.apiKey) out = await pm.http.post(`${pm.CLOB}/auth/api-key`, '', { headers, timeout: 10000, validateStatus: () => true });
  if (!out.data?.apiKey) no(`Polymarket gave RektBull's key no API credentials: ${out.data?.error || out.status}`, 502, 'clob_auth');
  creds = { key: out.data.apiKey, secret: out.data.secret, passphrase: out.data.passphrase, address };
  return creds;
}
const resetCredentials = () => { creds = null; };

/** POST /order with L2 headers: HMAC-SHA256 of timestamp + method + path + body, URL-safe base64. */
async function postOrder(body, beforePost = async () => {}) {
  const c = await clobCredentials();
  const raw = JSON.stringify(body);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const sig = crypto.createHmac('sha256', Buffer.from(c.secret, 'base64')).update(timestamp + 'POST' + '/order' + raw).digest('base64').replace(/\+/g, '-').replace(/\//g, '_');
  await beforePost(); // the last moment the caller can still stop it (copy.js: the read's lease)
  const out = await pm.http.post(`${pm.CLOB}/order`, raw, {
    headers: { 'content-type': 'application/json', POLY_ADDRESS: c.address, POLY_SIGNATURE: sig, POLY_TIMESTAMP: timestamp, POLY_API_KEY: c.key, POLY_PASSPHRASE: c.passphrase },
    timeout: 15000, validateStatus: () => true, transformRequest: [d => d],
  });
  if (out.status === 401) resetCredentials();
  const d = out.data && typeof out.data === 'object' && !Array.isArray(out.data) ? out.data : null;
  // Only Polymarket's own refusal is taken as one: a 4xx, or an answer that says success: false. A 5xx (a gateway's 502,
  // 504 or 524 among them), or an answer that can't be read, may have come after the order reached the matching engine:
  // thrown, so the order is unknown, counted in full and read back by its hash, never taken as refused (PM-1).
  if (out.status >= 400 && out.status < 500) return { ...(d || {}), success: false, error: d?.error || d?.errorMsg || `HTTP ${out.status}` };
  if (out.status >= 500 || !d || typeof d.success !== 'boolean') throw new Error(`Polymarket's CLOB answered ${out.status} with no readable result`);
  return d;
}

/**
 * One of the key's own orders, by its id (the order's hash), with L2 headers: { status, size_matched, price, side, ... },
 * or null when Polymarket answers 404 (its documented "order not found"). Any other answer it can't read, an empty one
 * included, throws, so the order stays unknown (and counted at its full amount) rather than taken as never placed.
 */
async function getOrder(id) {
  if (!/^0x[0-9a-fA-F]{64}$/.test(String(id))) throw new Error('not an order id');
  const c = await clobCredentials();
  const p = `/data/order/${id}`;
  const timestamp = String(Math.floor(Date.now() / 1000));
  const sig = crypto.createHmac('sha256', Buffer.from(c.secret, 'base64')).update(timestamp + 'GET' + p).digest('base64').replace(/\+/g, '-').replace(/\//g, '_');
  const out = await require('../providers/usage').track('polymarket-clob-order', () => pm.http.get(`${pm.CLOB}${p}`, {
    headers: { POLY_ADDRESS: c.address, POLY_SIGNATURE: sig, POLY_TIMESTAMP: timestamp, POLY_API_KEY: c.key, POLY_PASSPHRASE: c.passphrase },
    timeout: 10000, validateStatus: () => true,
  }));
  if (out.status === 401) resetCredentials();
  if (out.status === 404) return null;
  if (out.status !== 200) throw new Error(`Polymarket's CLOB answered ${out.status}`);
  const o = out.data;
  if (o && typeof o === 'object' && !Array.isArray(o) && typeof o.status === 'string' && o.status) return o;
  // Polymarket documents "order not found" as a 404 only: any other answer, an empty one included, isn't taken as none.
  throw new Error('Polymarket\'s CLOB gave an answer about the order that couldn\'t be read');
}

/**
 * Polymarket's answer to a posted order: 'matched' with what it paid and got (makingAmount and takingAmount, in base
 * units) is final, as is 'unmatched'; anything else ('delayed', 'live', a 'matched' that doesn't say what filled) isn't,
 * so it's read back by its hash and counted in full until then (PM-1).
 */
const UNITS = /^\d+$/;
const finalAnswer = a => a?.status === 'unmatched' || (a?.status === 'matched' && UNITS.test(String(a.makingAmount)) && UNITS.test(String(a.takingAmount)));

/** Polymarket's states for an order that is over. Any other state (LIVE, DELAYED, one it adds later) isn't taken as over. */
const ENDED = new Set(['MATCHED', 'CANCELED', 'CANCELLED', 'CANCELED_MARKET_RESOLVED', 'UNMATCHED', 'INVALID']);
/**
 * The order ended, by Polymarket's own record: what it filled, in pUSD and shares. null while it isn't over, or when the
 * record lacks what it filled. A buy's pUSD is counted at its limit price: never less than it paid.
 */
function outcomeOf(o) {
  const st = String(o.status || '').toUpperCase();
  if (!ENDED.has(st)) return null;
  const shares = Number(o.size_matched);
  const price = Number(o.price);
  if (o.size_matched === undefined || o.size_matched === null || o.size_matched === '' || !(shares >= 0)) return null;
  if (shares > 0 && !(price > 0)) return null;
  return { shares, usd: Math.round(shares * (shares > 0 ? price : 0) * 1e6) / 1e6, status: st };
}

/**
 * Orders whose outcome wasn't known when they were sent (no answer, or 'delayed'): read from Polymarket by their hash.
 * They count at their full amount meanwhile (usedToday). One Polymarket has no record of an hour on was never placed.
 */
async function reconcile() {
  // A copy left 'sending' (the service stopped mid-send) holds its sale's shares until it's known: one never signed was
  // never sent; one signed may have been, and is read back like any other. A sale never signed is left due for a try
  // again (copy.retrySales, which tries it only while the trader's sale is recent), its stopped try retired (a new
  // attempt), as the copy pass's own recovery does: this sweep runs first, so it mustn't end one that can still be sold
  // (#228 review). A buy never signed isn't tried again.
  await db.query(
    `UPDATE polymarket_copy_orders SET status = 'failed', attempt = gen_random_uuid(),
       retry_at = CASE WHEN side = 'SELL' AND signed_at IS NULL THEN now() END,
       error = CASE WHEN side = 'SELL' AND signed_at IS NULL
         THEN 'The trader sold, but RektBull stopped before selling it: nothing was sold yet. RektBull tries again while the trader''s sale is recent; sell it on this page if you want out now.'
         ELSE 'Never sent: RektBull stopped before sending it.' END
     WHERE status = 'sending' AND order_hash IS NULL AND created_at < now() - interval '10 minutes'`);
  await db.query(`UPDATE polymarket_copy_orders SET status = 'unknown', unknown_at = now() - interval '2 minutes', error = 'RektBull stopped while sending it: it may have filled. RektBull is checking.' WHERE status = 'sending' AND order_hash IS NOT NULL AND created_at < now() - interval '10 minutes'`);
  for (const table of ORDER_TABLES) {
    // In no fixed order: a few orders Polymarket can't answer about yet mustn't hold up reading back everyone else's.
    const { rows } = await db.query(`SELECT * FROM ${ident(table, ORDER_TABLES)} WHERE status = 'unknown' AND unknown_at < now() - interval '1 minute' ORDER BY random() LIMIT 10`);
    for (const r of rows) {
      try {
        const o = r.order_hash ? await getOrder(r.order_hash) : null;
        if (!o) {
          if (Date.now() - new Date(r.unknown_at).getTime() > 3600000) {
            await db.query(`UPDATE ${ident(table, ORDER_TABLES)} SET status = 'failed', filled_usd = 0, error = 'Polymarket has no record of this order: it was never placed.' WHERE id = $1 AND status = 'unknown'`, [r.id]);
          }
          continue;
        }
        const out = outcomeOf(o);
        if (!out) continue;
        const filled = out.shares > 0;
        if (table === 'polymarket_copy_orders') {
          await db.query(`UPDATE ${ident(table, ORDER_TABLES)} SET status = $2, filled_usd = $3, filled_shares = $4, clob_order_id = COALESCE(clob_order_id, $5), error = NULL WHERE id = $1 AND status = 'unknown'`,
            [r.id, filled ? 'filled' : 'unfilled', out.usd, out.shares, r.order_hash]);
        } else {
          await db.query(`UPDATE ${ident(table, ORDER_TABLES)} SET status = $2, filled_usd = $3, clob_order_id = COALESCE(clob_order_id, $4), error = $5 WHERE id = $1 AND status = 'unknown'`,
            [r.id, filled ? 'filled' : 'unfilled', out.usd, r.order_hash, filled ? 'It filled after a delay; the automation fee wasn\'t charged on it.' : null]);
        }
      } catch (err) {
        logger.warn('automated Polymarket order not reconciled yet', { order: r.id, error: err.message });
      }
    }
  }
}

/* ── what's on, and what the user is told ── */

function whyOff() {
  if (!env.polymarketEnabled) return 'Polymarket trading is switched off on this server.';
  if (!env.polymarketAutoEnabled) return 'Automatic Polymarket trading isn\'t switched on yet (POLYMARKET_AUTO_ENABLED).';
  if (!env.polymarketSessionAddress) return 'RektBull\'s Session Key address isn\'t set (POLYMARKET_SESSION_ADDRESS).';
  if (!pm.builderConfigured()) return 'RektBull\'s Builder API key isn\'t set, so Session Keys can\'t be authorized through Polymarket\'s relayer.';
  return null;
}

function disclosures() {
  const s = fsettings();
  return {
    duration: 'Polymarket gives a Session Key a fixed term of 180 days (RektBull\'s ends a few hours sooner, at 179 days and 19 hours): it can\'t be shorter. RektBull stops placing anything at the earlier date you choose, and you can end the key on Polymarket at any time.',
    can_do: 'The key can place orders on Polymarket\'s order book for your Polymarket wallet. Polymarket doesn\'t let it withdraw your money.',
    limits: 'Your per-order and daily limits, your stop date, the markets and the traders copied are enforced by RektBull\'s servers, not onchain: Polymarket has no such limits for Session Keys.',
    what_it_does: `Two things, each only if you turn it on. The AI's entries: buys from a researched AI forecast at medium or high confidence that beats the price by at least ${s.auto_edge_pct} points, as a fill-and-kill order at no worse than the forecast's limit price, at least $${s.auto_min_order_usd}; they're never sold for you. Copies of traders you follow: a fill-and-kill buy when the trader buys, at no more than their price plus your limit, and, if you choose, a fill-and-kill sale of what copying bought when the trader sells, at no less than their price minus your limit. It never sells anything else you hold, and the money from a sale stays in your Polymarket wallet.`,
    fee: `RektBull's AI builder fee of ${require('./builders').pct(require('./builders').ai().takerBps)} of what fills, on every automated order (the AI's entries and copies, buys and sales), charged by Polymarket on the fill. The AI's entries also carry RektBull's automation fee of ${s.auto_fee_pct}% of what fills, at least $${s.auto_fee_min_usd}, from your Safety Pro AI credits; copies don't. Nothing is charged for an order that doesn't fill. Polymarket's own fee and the profit share on winnings redeemed through RektBull apply as usual.`,
    revoking: 'Ending the key stops RektBull at once, and Polymarket cancels any open orders it placed (this can take a few minutes).',
    servers: 'Automated orders are sent from RektBull\'s servers, not your browser, so RektBull checks your country when you turn this on and each time you come back, and stops if you\'re in a place where Polymarket isn\'t offered.',
    most_you_can_lose: `What's in your Polymarket wallet. Keep there only what you are willing to let it trade. ${RISK_LINE}`,
    not_advice: 'The AI can be wrong, and so can the traders you copy: past results don\'t predict future ones. Check the AI\'s public track record, and a trader\'s, before turning this on. Not financial advice.',
  };
}

const present = r => r && ({
  id: r.id, status: r.status, wallet: r.wallet, session_signer: r.session_signer, stop_at: r.stop_at, valid_until: new Date(Number(r.valid_until) * 1000).toISOString(),
  max_order_usd: Number(r.max_order_usd), max_day_usd: Number(r.max_day_usd), ai_entries: r.ai_entries !== false, country: r.country, created_at: r.created_at, ended_at: r.ended_at,
});

async function current(accountId) {
  const { rows: [r] } = await db.query(`SELECT * FROM polymarket_sessions WHERE account_id = $1 ORDER BY created_at DESC LIMIT 1`, [accountId]);
  return r || null;
}

/** The page's view; records where the signed-in user is, which the automation checks before each order. */
async function overview(account, country = null) {
  const s = await current(account.id);
  if (s && ['pending', 'active'].includes(s.status)) await db.query('UPDATE polymarket_sessions SET country = $2, seen_at = now() WHERE id = $1', [s.id, country]);
  const { rows } = await db.query(`SELECT * FROM polymarket_auto_orders WHERE account_id = $1 ORDER BY created_at DESC LIMIT 50`, [account.id]);
  return {
    enabled: !whyOff(), why_off: whyOff(), automation_on: !!fsettings().polymarket_auto,
    disclosures: disclosures(), session: present(s), max_stop_days: MAX_STOP_DAYS, min_order_usd: fsettings().auto_min_order_usd,
    orders: rows.map(o => ({ id: o.id, market: o.market, outcome: o.outcome, amount_usd: Number(o.amount_usd), price_limit: Number(o.price_limit), status: o.status, filled_usd: o.filled_usd === null ? null : Number(o.filled_usd), fee_usd: o.fee_usd === null ? null : Number(o.fee_usd), error: o.error, created_at: o.created_at })),
  };
}

/* ── turning it on and off ── */

/** Prepares the authorization the user's own key signs. `regionOk` is the route's check, made now. */
async function start(account, input, { country }) {
  const off = whyOff();
  if (off) no(off, 503, 'not_enabled');
  if (!input.accept) no('Read the disclosures and accept them (accept: true) to turn this on.', 400, 'not_accepted');
  const s = fsettings();
  const maxOrder = Number(input.max_order_usd); const maxDay = Number(input.max_day_usd); const days = Number(input.stop_days);
  if (!(maxOrder >= s.auto_min_order_usd && maxOrder <= 100000)) no(`max_order_usd must be $${s.auto_min_order_usd} to $100,000.`, 400, 'bad_request');
  if (!(maxDay >= maxOrder && maxDay <= 1000000)) no('max_day_usd must be at least max_order_usd.', 400, 'bad_request');
  if (!(Number.isInteger(days) && days >= 1 && days <= MAX_STOP_DAYS)) no(`stop_days must be 1 to ${MAX_STOP_DAYS}.`, 400, 'bad_request');
  const aiEntries = input.ai_entries !== false; // off: the key is used for copying only
  const t = await wallets.prepare(account, 'session_authorize', { session_signer: env.polymarketSessionAddress, wallet_type: 'deposit' });
  const id = crypto.randomUUID();
  await db.tx(async c => {
    // The wallet must still be the account's: an unlink meanwhile ended its automatic trading (#214 review), and a key
    // recorded after it would act for a wallet no longer linked.
    if (!await walletChange.stillLinked(c, account.id, account.wallet)) no(`${walletChange.CHANGED} Nothing was sent to sign.`, 409, 'wallet_changed');
    await c.query(`UPDATE polymarket_sessions SET status = 'ended', ended_at = now() WHERE account_id = $1 AND status = 'pending'`, [account.id]);
    await c.query(`INSERT INTO polymarket_sessions (id, account_id, signer, wallet, session_signer, valid_until, stop_at, max_order_usd, max_day_usd, batch_id, country, seen_at, ai_entries)
      VALUES ($1, $2, $3, $4, $5, $6, now() + make_interval(days => $7), $8, $9, $10, $11, now(), $12)`,
    [id, account.id, String(account.wallet).toLowerCase(), String(t.wallet).toLowerCase(), env.polymarketSessionAddress, t.detail.valid_until, days, maxOrder, maxDay, t.id, country, aiEntries]);
  });
  return { session_id: id, ...t, disclosures: disclosures() };
}

/** Called by wallets.progress when a session batch settles. */
async function batchSettled(b) {
  if (b.kind === 'session_authorize') {
    await db.query(`UPDATE polymarket_sessions SET status = $2, ended_at = CASE WHEN $2 = 'failed' THEN now() END WHERE batch_id = $1 AND status = 'pending'`, [b.id, b.status === 'confirmed' ? 'active' : 'failed']);
  }
}

/** Whether the key places the AI's entries (copies are set per trader). Turning them off is never blocked. */
async function setAiEntries(account, on) {
  const { rows: [r] } = await db.query(`UPDATE polymarket_sessions SET ai_entries = $2 WHERE account_id = $1 AND status IN ('pending', 'active') RETURNING *`, [account.id, !!on]);
  if (!r) no('There\'s no automatic trading to change: turn it on first.', 404, 'not_found');
  return present(r);
}

/** Stops RektBull at once; returns the revocation for the user's key to sign, so Polymarket ends the key too. */
async function stop(account) {
  const { rows } = await db.query(`UPDATE polymarket_sessions SET status = 'revoked', ended_at = now() WHERE account_id = $1 AND status IN ('pending', 'active') RETURNING *`, [account.id]);
  let revoke = null;
  if (rows.length) revoke = await wallets.prepare(account, 'session_revoke', { session_signer: rows[0].session_signer, wallet_type: 'deposit' }).catch(err => ({ error: err.message }));
  return { stopped: rows.length > 0, revoke };
}

/* ── placing an automated entry ── */

const feeFor = (filledUsd, s = fsettings()) => Math.round(Math.max(s.auto_fee_min_usd, filledUsd * s.auto_fee_pct / 100) * 100) / 100;

/** What the key bought in the last 24 hours: the AI's entries and copied buys alike (sales don't count). */
async function usedToday(sessionId, client = db) {
  // An order still 'sending' (or left so by a restart) counts at its full amount: the limit errs on the side of stopping.
  // So does one whose outcome is unknown (no answer, or Polymarket's 'delayed'), until reconcile() reads it.
  const { rows: [r] } = await client.query(`SELECT
      (SELECT COALESCE(SUM(COALESCE(filled_usd, CASE WHEN status IN ('sending', 'unknown') THEN amount_usd END, 0)), 0) FROM polymarket_auto_orders WHERE session_id = $1 AND created_at > now() - interval '24 hours')
    + (SELECT COALESCE(SUM(COALESCE(filled_usd, CASE WHEN status IN ('sending', 'unknown') THEN amount_usd END, 0)), 0) FROM polymarket_copy_orders WHERE session_id = $1 AND side = 'BUY' AND created_at > now() - interval '24 hours') AS u`, [sessionId]);
  return Number(r.u);
}

/** Runs fn(client) holding the session's lock, so two buys for one session can't both pass the 24-hour check. */
const withSessionLock = (sessionId, fn) => db.tx(async c => {
  await c.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [SESSION_LOCK_ID, String(sessionId)]);
  return fn(c);
});

/**
 * Runs fn(key, follow, alive) with the Session Key's row (and the copy's follow, when there is one) read now and held
 * FOR SHARE until fn returns, that is, until the order is signed, posted and answered (OPEN_ITEMS 9). A stop, a
 * follow stopped, or a wallet change that lands meanwhile waits for that one order (its signing, and Polymarket's post,
 * which times out at 15 seconds), and nothing is signed once it has. Its callers load the key's CLOB credentials
 * (clobCredentials) before anything is held, so a stop never waits for them (#216 review). fn gets the rows as they are now (null when gone), and
 * alive() (db.holdTx): called just before signing and posting, it throws once the hold is lost. The hold's client comes
 * from its own pool (db.holdTx), so holds can't take the clients fn's own writes need.
 */
const withKeyHeld = (sessionId, followId, fn) => db.holdTx(async (c, alive) => {
  const { rows: [key] } = await c.query('SELECT * FROM polymarket_sessions WHERE id = $1 FOR SHARE', [sessionId]);
  const { rows: [follow] } = followId ? await c.query('SELECT * FROM polymarket_copy_follows WHERE id = $1 FOR SHARE', [followId]) : { rows: [null] };
  return fn(key || null, follow || null, alive);
});

/** Can this session sell to follow a trader's exit? A reason, or null. No region check: selling is never blocked. */
async function exitBlockedReason(sess) {
  if (sess.status !== 'active') return 'the key isn\'t active';
  if (new Date(sess.stop_at) <= new Date()) return 'past the user\'s stop date';
  if (Number(sess.valid_until) * 1000 <= Date.now() + 3600000) return 'Polymarket\'s 180 days are nearly up';
  return null;
}

/**
 * Signs `built` (an order orders.build made for the session's Deposit Wallet) with RektBull's key, wrapped for the
 * wallet and in the session envelope, and posts it with the key's own CLOB credentials. `onHash` gets the order's hash
 * first, to be kept before it's sent: its fills are matched to the account by it (polymarket/fills.js).
 * Returns Polymarket's answer: { success, orderID, status, makingAmount, takingAmount, errorMsg }.
 */
async function sendAsSession(built, onHash, beforePost) {
  const signer = await sessionSigner();
  const td = built.typed_data;
  const { EIP712Domain, ...types } = td.types;
  await onHash(ethers.TypedDataEncoder.hash(td.domain, { Order: orders.TYPES.Order }, built.order));
  const inner = await signer.signTypedData(td.domain, types, td.message);
  const signature = ethers.hexlify(orders.sessionEnvelope(env.polymarketSessionAddress, orders.wrapDepositWalletSignature(td, inner)));
  const c = await clobCredentials();
  return postOrder({ ...built.body, owner: c.key, order: { ...built.body.order, signature } }, beforePost);
}

/** Can this session trade right now? A reason, or null. */
async function blockedReason(sess) {
  if (sess.status !== 'active') return 'the key isn\'t active';
  // The automatic-trading emergency stop holds every buy the key makes: the AI's entries and automatic copies (PM-2).
  // Copied sales (exitBlockedReason) aren't held by it: a sale only ever takes the user out of what copying bought.
  if (await stops.isStopped('auto_trading')) return 'RektBull has paused automatic trading for now';
  if (new Date(sess.stop_at) <= new Date()) return 'past the user\'s stop date';
  if (Number(sess.valid_until) * 1000 <= Date.now() + 3600000) return 'Polymarket\'s 180 days are nearly up';
  // The manual list and the automatic one (compliance/regions.js): RektBull's servers send these orders.
  return require('../compliance/regions').placeBlocked(sess.country, ['polymarket', 'polymarket_auto']); // CA, or CA-ON
}

/**
 * Places one automated entry for one session from a researched forecast's
 * plan ({ side, assetId, priceLimit }). Returns the order row (filled,
 * unfilled, refused or failed), or null when nothing was attempted.
 */
async function place(sess, forecast, plan) {
  const s = fsettings();
  const why = await blockedReason(sess);
  if (why) return null;
  // Both pauses hold for the AI's entries too (audit B, finding 7): the Predictions desk's, and the automatic-trading stop.
  if (await services.isPaused('predictions') || await stops.isStopped('auto_trading')) return null;
  const proposals = require('../forecasts/proposals');
  if (!(await proposals.canPay(sess.account_id))) return null; // no AI credits left for the fee
  const id = crypto.randomUUID();
  // The 24-hour check and the insert under the session's lock: copies buy for the same session (audit B, finding 3).
  const row = await withSessionLock(sess.id, async c => {
    const room = Number(sess.max_day_usd) - await usedToday(sess.id, c);
    const amount = Math.floor(Math.min(Number(sess.max_order_usd), room) * 100) / 100;
    if (amount < s.auto_min_order_usd) return null;
    const { rows: [r] } = await c.query(`INSERT INTO polymarket_auto_orders (id, account_id, session_id, forecast_id, market, asset_id, outcome, amount_usd, price_limit)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (account_id, forecast_id) DO NOTHING RETURNING *`,
    [id, sess.account_id, sess.id, forecast.id, forecast.market, plan.assetId, plan.side, amount, plan.priceLimit]);
    return r || null;
  });
  if (!row) return null; // the day's limit is used up, or this forecast already traded for this user
  const amount = Number(row.amount_usd);
  const finish = async (status, extra = {}) => {
    const { rows: [u] } = await db.query(`UPDATE polymarket_auto_orders SET status = $2, clob_order_id = $3, filled_usd = $4, fee_usd = $5, fee_paid_from = $6, error = $7,
      unknown_at = CASE WHEN $2 = 'unknown' THEN now() END WHERE id = $1 RETURNING *`,
      [id, status, extra.order_id || null, extra.filled_usd ?? null, extra.fee_usd ?? null, extra.paid_from || null, extra.error ? String(extra.error).slice(0, 300) : null]);
    return u;
  };
  let sent = false; // the order is on its way: from here a lost answer leaves its outcome unknown, not failed
  let posting = false; // past the hold's last check: it goes out
  try {
    const { book, market } = await desk.context(plan.assetId, forecast.market);
    const aiB = require('./builders').ai(); // automatic entries carry the AI builder code
    const built = orders.build({ asset_id: plan.assetId, side: 'BUY', order_type: 'FAK', amount_usd: String(amount), max_slippage_pct: 3 }, {
      book, platformFee: market.platform_fee, builder: aiB.code, takerBps: aiB.takerBps, makerBps: aiB.makerBps,
      walletType: 'deposit', wallet: sess.wallet, signer: sess.wallet,
    });
    if (Number(built.summary.price) > plan.priceLimit) return finish('refused', { error: `The price is now ${built.summary.price}, past the forecast's limit of ${plan.priceLimit}: the edge is gone. Nothing was sent.` });
    // The key as it is now, held until the order is answered: one stopped since the entry was planned, or while it's
    // priced, signs nothing (OPEN_ITEMS 9). RektBull's key signs the Deposit Wallet's order; its hash is kept first.
    let blocked = null;
    await clobCredentials(); // before the hold: a stop never waits for them (withKeyHeld)
    const answer = await withKeyHeld(sess.id, null, async (key, _, alive) => {
      blocked = !key ? 'the key is gone' : (key.ai_entries ? await blockedReason(key) : 'you turned the AI\'s entries off');
      if (blocked) return null;
      // Signed and posted only while the key is still held (#216 review): a hold lost, and so maybe a stop gone through, sends nothing.
      // Checked before the hash is kept, again once it's kept (just before signing: a hold lost during that write signs
      // nothing), and just before posting.
      return sendAsSession(built, async hash => {
        await alive();
        sent = true;
        await db.query('UPDATE polymarket_auto_orders SET order_hash = $2 WHERE id = $1', [id, hash]);
        await alive();
      }, async () => { await alive(); posting = true; });
    });
    if (blocked) return finish('refused', { error: `Not sent: ${blocked}. Nothing was sent.` });
    if (!answer.success) return finish('failed', { error: `Polymarket refused it: ${answer.errorMsg || answer.error || 'no reason given'}` });
    // 'delayed' (a market's matching delay) or 'live': it may still fill, so it counts in full until reconcile() reads it.
    if (!finalAnswer(answer)) return finish('unknown', { order_id: answer.orderID, error: `Polymarket answered '${answer.status || 'nothing'}': it may still fill. RektBull is checking, and counts it at its full amount until then.` });
    // makingAmount: the pUSD paid for a BUY (six decimals), when Polymarket matched any of it.
    const filledUsd = answer.status === 'matched' ? Number(answer.makingAmount) / 1e6 : 0;
    if (!(filledUsd > 0)) return finish('unfilled', { order_id: answer.orderID, filled_usd: 0 });
    const fee = feeFor(filledUsd, s);
    // It filled: a failure to charge the fee from here on never turns the order into a failure.
    const paidFrom = await proposals.chargeCredits(sess.account_id, fee, `auto:${id}`, `Automated Polymarket buy: ${forecast.market}`)
      .catch(err => { logger.error('automation fee not charged on a filled Polymarket entry', { order: id, error: err.message }); return null; });
    logger.info('automated Polymarket entry filled', { account: sess.account_id, filled_usd: filledUsd, fee });
    return finish('filled', paidFrom ? { order_id: answer.orderID, filled_usd: filledUsd, fee_usd: fee, paid_from: paidFrom }
      : { order_id: answer.orderID, filled_usd: filledUsd, error: 'The automation fee couldn\'t be charged; nothing was taken for it.' });
  } catch (err) {
    if (sent && !(err instanceof db.HoldLost && !posting)) return finish('unknown', { error: `No answer from Polymarket (${err.message}): it may have filled. RektBull is checking, and counts it at its full amount until then.` });
    if (err instanceof db.HoldLost) return finish('failed', { error: `Not sent: ${err.message} just before it was sent. Nothing was sent.` });
    return finish('failed', { error: err.message });
  }
}

/** For a researched forecast: an automated entry for every active session that takes the AI's entries. */
async function fromForecast(forecast, plan) {
  if (whyOff() || !fsettings().polymarket_auto) return 0;
  const { rows } = await db.query(`SELECT * FROM polymarket_sessions WHERE status = 'active' AND ai_entries`);
  let filled = 0;
  for (const sess of rows) {
    const r = await place(sess, forecast, plan).catch(err => { logger.error('automated Polymarket entry failed', { error: err.message }); return null; });
    if (r?.status === 'filled') filled++;
  }
  return filled;
}

/**
 * The worker's side: a researched forecast's plan, written for the trade service to place (only it holds the key).
 * A plan not placed within the hour is dropped: the price it was made for is gone.
 */
async function queueForecast(forecast, plan) {
  if (whyOff() || !fsettings().polymarket_auto) return 0;
  await db.query('UPDATE ai_forecasts SET auto_plan = $2 WHERE id = $1 AND auto_plan IS NULL', [forecast.id, JSON.stringify(plan)]);
  return 1;
}

/** The trade service's side: places each queued plan once (claimed first, so two passes never place it twice). */
async function placePending() {
  if (whyOff()) return 0;
  await reconcile().catch(err => logger.warn('Polymarket reconcile failed', { error: err.message }));
  const { rows } = await db.query(`UPDATE ai_forecasts SET auto_done_at = now()
    WHERE id IN (SELECT id FROM ai_forecasts WHERE auto_plan IS NOT NULL AND auto_done_at IS NULL ORDER BY created_at LIMIT 5)
    RETURNING *, created_at > now() - interval '1 hour' AS fresh`);
  let filled = 0;
  for (const f of rows) {
    if (!f.fresh) continue;
    filled += await fromForecast(f, f.auto_plan).catch(err => { logger.error('automated Polymarket entries failed', { forecast: f.id, error: err.message }); return 0; });
  }
  return filled;
}

/** Ends sessions past their stop date (RektBull stops; the user can also end the key on Polymarket). */
async function tick() {
  await db.query(`UPDATE polymarket_sessions SET status = 'ended', ended_at = now() WHERE status = 'active' AND (stop_at <= now() OR valid_until * 1000 <= extract(epoch from now()) * 1000)`);
}

/** For the admin panel: whether it can run, and what it did in the last day. */
async function adminSummary() {
  const { rows: [a] } = await db.query(`SELECT COUNT(*)::int AS n FROM polymarket_sessions WHERE status = 'active'`);
  const { rows: [o] } = await db.query(`SELECT COUNT(*)::int AS n, COALESCE(SUM(filled_usd), 0)::float AS usd, COALESCE(SUM(fee_usd), 0)::float AS fees
    FROM polymarket_auto_orders WHERE status = 'filled' AND created_at > now() - interval '24 hours'`);
  return { why_off: whyOff(), active: a.n, filled_24h: o.n, filled_usd_24h: Math.round(o.usd * 100) / 100, fees_usd_24h: Math.round(o.fees * 100) / 100 };
}

function publicConfig() { return { enabled: !whyOff(), session_signer: env.polymarketSessionAddress || null }; }

module.exports = {
  AutoRefused, disclosures, overview, start, stop, setAiEntries, batchSettled, place, fromForecast, queueForecast, placePending, tick, publicConfig, adminSummary,
  feeFor, blockedReason, exitBlockedReason, usedToday, withSessionLock, withKeyHeld, clobCredentials, finalAnswer, reconcile, getOrder, outcomeOf, sendAsSession, whyOff, current, setSignerForTests, resetCredentials, MAX_STOP_DAYS,
};
