/**
 * Automatic trading on GMX (docs/GMX.md, "Automatic trading"; OPEN_ITEMS 8, approved by the owner 13 December 2026):
 * copies of followed GMX traders, opened and closed for the user without their wallet signing each one.
 *
 * The permission is GMX's own subaccounts. For each grant the signing service makes a key (signer/gmx.js, sealed under
 * its KMS wrap key); the user's wallet signs terms for it (public/gmx-auto-core.js: per trade, 24 hours, leverage,
 * markets, thin markets, until when), then sends one transaction to GMX's SubaccountRouter that adds the key as its
 * subaccount, sets GMX's expiry for it (the terms' end) and its most order actions, sets how much GMX tops it up from
 * the user's WETH after each action, and sends it a little ETH for gas and GMX's execution fees.
 *
 * What GMX enforces: the key only places, changes and cancels orders for that account, whose receiver is the account;
 * collateral only from the account, through its own approval to GMX's Router; until the expiry; at most the count. What
 * the signing service enforces, not onchain: the terms, the price band, the fee receiver, no callback and no swap. The
 * page says so, and that the most a user can lose is the margin in their GMX positions plus the USDC and WETH they
 * approved to GMX's Router.
 *
 * This file, in the trade service, decides what to ask for (the copies) and sends what the signing service signed:
 *   - an open copies a followed trader's new position (gmx/copy.js signals), with the follow's collateral, at the
 *     trader's leverage capped by the follow's and the terms', never once the price has moved more than the follow's
 *     max_drift_pct against the user since the trader's entry, and only within STALE_MS of the signal;
 *   - once it executes, the follow's stop-loss is placed (a StopLossDecrease GMX cancels when the position closes);
 *   - a close copies the trader's close: at most what the copy opened, less whatever reduced that position since (the
 *     user's own closes, its stop-loss, a liquidation, read from GMX's indexer once it has caught up), so the user's own
 *     position is never closed; then the copy's stop-loss is cancelled;
 *   - when a grant ends, the key's leftover ETH is sent back to the user's wallet and the key is shredded.
 * GMX's keepers execute a market order in full or cancel it; each is read back from GMX's events onchain. A signed
 * transaction is only ever sent again as it is, never signed afresh at the same nonce.
 */
const crypto = require('crypto');
const { ethers } = require('ethers');
const db = require('../config/db');
const env = require('../config/env');
const logger = require('../config/logger');
const services = require('../admin/services');
const rpc = require('../providers/rpc');
const gmx = require('../providers/gmx');
const G = require('../../public/gmx-auto-core.js');
const C = require('./constants');
const { RISK_LINE } = require('../lib/risk'); // the line after every "most you can lose"
const S = require('./subaccount');
const chain = require('./chain');
const markets = require('./markets');
const orders = require('./orders');

const DAY = 86400000;
const MAX_DAYS = S.GRANT_CAPS.maxDays;
const STALE_MS = 2 * 60 * 1000; // an open not sent within this of its signal isn't sent: the price has moved since
const CLOSE_WAIT_MS = 30 * 60 * 1000; // a close keeps trying this long
const REBROADCAST_MS = 60 * 1000;
const NEVER_MINED_MS = 15 * 60 * 1000; // unmined this long (its nonce still free): no longer holds up retiring an ended key
const EXECUTION_WAIT_MS = DAY; // GMX's keepers normally execute in seconds; past this, GMX is asked whether it still holds the order
const PENDING_MS = DAY; // a grant prepared and never approved ends after a day
const INDEXER_LAG_BLOCKS = 40; // about 10 seconds of Arbitrum blocks
const LOGS_ONLY_BLOCKS = 10000; // about 40 minutes of Arbitrum blocks: read from the chain's own logs alone when the indexer is behind
const SIGNING_MS = 5 * 60 * 1000; // a request unanswered this long can't sign any more (the signing service signs within a minute of its claim)
const STOP_HOLD_MS = 5 * 60 * 1000; // a copy's stop-loss waiting this long holds up the account's new opens
// A copy's stop-loss whose transaction can never place it (refused onchain, or its nonce taken by another) is signed
// again, as a new intent, at most this many times; then the user is told to set one, and no new copy is opened for
// STOP_GAVE_UP_HOLD_MS unless that copy is closed first (#260 review).
const STOP_ATTEMPTS = 3;
const STOP_GAVE_UP_HOLD_MS = 24 * 60 * 60 * 1000;
const STOP_UNRESOLVED_MS = 60 * 60 * 1000; // a stop-loss whose taken nonce can't be resolved this long after it was sent: the user is told
const LOCK_ID = 727071; // one trade service sends at a time (each lock's number is its own: test/advisoryLocks.test.js)
const ACCOUNT_LOCK_ID = 727072;
const GAS_HEADROOM = 13n; // tenths: the gas estimate times 1.3
const STOP_SLIP_BPS = 200n; // a stop-loss fills at most 2% past its trigger (the signing service allows 3)
const DUST_WEI = 10n ** 12n;

// GMX's EventEmitter logs an order's life as EventLog2: [signature, its name's hash, the order's key, the account].
const DATA = '(((string,address)[],(string,address[])[]),((string,uint256)[],(string,uint256[])[]),((string,int256)[],(string,int256[])[]),((string,bool)[],(string,bool[])[]),((string,bytes32)[],(string,bytes32[])[]),((string,bytes)[],(string,bytes[])[]),((string,string)[],(string,string[])[]))';
const EVENT_LOG2 = ethers.id(`EventLog2(address,string,string,bytes32,bytes32,${DATA})`);
const EVENT_LOG1 = ethers.id(`EventLog1(address,string,string,bytes32,${DATA})`);
const EV = { created: ethers.id('OrderCreated'), executed: ethers.id('OrderExecuted'), cancelled: ethers.id('OrderCancelled'), decrease: ethers.id('PositionDecrease') };
const coder = ethers.AbiCoder.defaultAbiCoder();
const pad32 = a => ethers.zeroPadValue(a, 32).toLowerCase();

class AutoRefused extends Error {
  constructor(message, status = 422, code = 'auto_refused') { super(message); this.status = status; this.code = code; }
}
const no = (m, status, code) => { throw new AutoRefused(m, status, code); };
const isAddress = a => /^0x[0-9a-f]{40}$/.test(String(a || ''));
const signer = () => require('../signer/client');
const signerPolicy = () => require('../signer/gmx');
const usd30 = v => C.toNumber(v, 30);
const eth = wei => Number(wei) / 1e18;

function whyOff() {
  if (!env.gmxEnabled) return 'GMX perps aren\'t switched on on this server yet.';
  if (!env.gmxAutoEnabled) return 'Automatic trading on GMX isn\'t switched on yet.';
  if (!env.gmxAutoUiFeeReceiver) return 'Automatic trading on GMX isn\'t set up yet (its fee receiver).';
  if (env.gmxAutoUiFeeReceiver === env.gmxUiFeeReceiver) return 'Automatic trading on GMX isn\'t set up yet (its fee receiver must be its own).';
  return null;
}

function status() {
  const off = whyOff();
  return {
    enabled: !off, why_off: off, max_days: MAX_DAYS, max_leverage: env.gmxAutoMaxLeverage, fee_pct: env.gmxAutoUiFeeTenthsBps / 1000,
    how: 'RektBull makes a key for this approval alone. Your wallet signs your limits for it, then adds it on GMX as a subaccount of your account, until the end date you choose, with a most number of orders. The key then places your copies on GMX: opens, closes and stop-losses, and nothing else.',
    gmx_enforces: 'GMX\'s own contracts let the key place, change and cancel orders only for your account, paying only your wallet; take collateral only from your wallet, up to the USDC you approved to GMX\'s Router; only until the end date; and at most the number of orders you set. You can remove the key on GMX at any time.',
    not_onchain: 'Your per-trade amount, your 24-hour amount, your leverage cap and your markets are enforced by RektBull\'s signing service, not onchain and not by GMX.',
    most_you_can_lose: `The most you can lose is the margin in your GMX positions plus the USDC and WETH you approved to GMX's Router. ${RISK_LINE}`,
    fee: `Automatic orders carry RektBull's automatic-order fee on GMX, ${env.gmxAutoUiFeeTenthsBps / 1000}% of each order's size, opens and closes, taken by GMX when the order executes (it can't depend on profit: GMX fixes it per receiver).`,
    gas: 'The approval sends the key a little ETH for gas and GMX\'s execution fees (GMX refunds what an order doesn\'t use to your wallet). GMX tops the key up from your WETH after each order, up to the amount you set, while you approve that WETH to GMX\'s Router. When the approval ends, the key\'s leftover ETH is sent back to your wallet.',
    copies: 'Only traders you follow and chose to copy automatically are copied: which trades are copied, and when, is RektBull\'s rule, not GMX\'s.',
    thin_markets: thinNotice(),
    source: C.SOURCE,
  };
}

/** The one market risk a user may opt into, in the terms they sign: the page shows this before it's taken. */
const thinNotice = () => ({
  label: 'Thin markets',
  notice: `Markets where GMX has less than $${env.gmxAutoMinLiquidityUsd.toLocaleString('en-US')} of liquidity left on the copy's side. Off unless you tick it. A big order there moves GMX's price impact and fees against you more, and GMX may refuse or cap a position when its pool fills up; your stop-loss can fill well past its price.`,
});

/* ── the grant ── */

function checkLimits(b = {}) {
  const n = (k, d) => (b[k] === undefined || b[k] === null || b[k] === '' ? d : Number(b[k]));
  const trade = n('max_trade_usd');
  if (!(Number.isInteger(trade) && trade >= 10 && trade <= 1e6)) no('max_trade_usd must be a whole number of dollars from 10 to 1,000,000.', 400, 'bad_request');
  const day = n('max_day_usd');
  if (!(Number.isInteger(day) && day >= trade && day <= 1e7)) no('max_day_usd must be at least max_trade_usd and at most 10,000,000.', 400, 'bad_request');
  const lev = n('max_leverage', 5);
  if (!(Number.isInteger(lev) && lev >= 1 && lev <= env.gmxAutoMaxLeverage)) no(`max_leverage must be a whole number from 1 to ${env.gmxAutoMaxLeverage}.`, 400, 'bad_request');
  let list = b.markets ?? null;
  if (list !== null) {
    if (!Array.isArray(list) || !list.length || list.length > 50) no('markets must be a list of up to 50 GMX market addresses, or null for any.', 400, 'bad_request');
    list = [...new Set(list.map(m => String(m).toLowerCase()))].sort();
    if (!list.every(isAddress)) no('markets must be GMX market addresses.', 400, 'bad_request');
  }
  const thin = b.thin_markets === true;
  if (thin && b.accept_risks !== true) no(`Thin markets are a risk you take only knowingly: ${thinNotice().notice} Send accept_risks: true with them.`, 400, 'risk_not_accepted');
  const days = n('days', 7);
  if (!(Number.isInteger(days) && days >= 1 && days <= MAX_DAYS)) no(`days must be a whole number from 1 to ${MAX_DAYS}.`, 400, 'bad_request');
  const count = n('max_orders', 200);
  if (!(Number.isInteger(count) && count >= 1 && count <= S.GRANT_CAPS.maxCount)) no(`max_orders must be 1 to ${S.GRANT_CAPS.maxCount.toLocaleString('en-US')}.`, 400, 'bad_request');
  const float = n('float_eth', 0.003);
  if (!(float >= 0.0005 && float <= S.GRANT_CAPS.maxFloatEth)) no(`float_eth must be 0.0005 to ${S.GRANT_CAPS.maxFloatEth} ETH.`, 400, 'bad_request');
  const topUp = n('top_up_eth', 0.0005);
  if (!(topUp >= 0 && topUp <= S.GRANT_CAPS.maxTopUpEth)) no(`top_up_eth must be 0 to ${S.GRANT_CAPS.maxTopUpEth} ETH.`, 400, 'bad_request');
  return { trade, day, lev, list, thin, days, count, floatWei: ethers.parseEther(float.toFixed(6)), topUpWei: ethers.parseEther(topUp.toFixed(6)) };
}

/** The terms of a grant, as its row holds them, issued now (or at `issuedAt`). */
const termsOf = (g, issuedAt = Date.now()) => G.message({
  venue: G.VENUE, account: g.wallet, subaccount: g.subaccount, validUntil: new Date(g.valid_until).getTime(),
  maxTradeUsd: Number(g.max_trade_usd), maxDayUsd: Number(g.max_day_usd), maxLeverage: Number(g.max_leverage),
  markets: g.markets || [], thinMarkets: g.thin_markets, issuedAt,
});

/** The one transaction the user's wallet sends to approve the key on GMX: { to, data, value } (wei, as a string). */
function approval(g) {
  const sub = ethers.getAddress(g.subaccount);
  const calls = [
    S.ROUTER.encodeFunctionData('sendNativeToken', [sub, BigInt(g.float_wei)]),
    S.ROUTER.encodeFunctionData('addSubaccount', [sub]),
    S.ROUTER.encodeFunctionData('setSubaccountExpiresAt', [sub, S.ORDER_ACTION, Math.floor(new Date(g.valid_until).getTime() / 1000)]),
    S.ROUTER.encodeFunctionData('setMaxAllowedSubaccountActionCount', [sub, S.ORDER_ACTION, Number(g.max_count)]),
    S.ROUTER.encodeFunctionData('setSubaccountAutoTopUpAmount', [sub, BigInt(g.top_up_wei)]),
  ];
  return { chain_id: C.CHAIN_ID, to: ethers.getAddress(S.SUBACCOUNT_ROUTER), data: S.ROUTER.encodeFunctionData('multicall', [calls]), value: String(g.float_wei) };
}
/** What the user's wallet sends to end it on GMX at once. */
const removal = g => ({ chain_id: C.CHAIN_ID, to: ethers.getAddress(S.SUBACCOUNT_ROUTER), data: S.ROUTER.encodeFunctionData('removeSubaccount', [ethers.getAddress(g.subaccount)]), value: '0' });

const present = g => g && ({
  id: g.id, status: g.status, subaccount: g.subaccount, valid_until: g.valid_until, max_trade_usd: Number(g.max_trade_usd),
  max_day_usd: Number(g.max_day_usd), max_leverage: g.max_leverage, markets: g.markets, thin_markets: g.thin_markets,
  max_orders: g.max_count, float_eth: eth(g.float_wei), top_up_eth: eth(g.top_up_wei), terms_signed: !!g.terms_issued_at,
  end_reason: g.end_reason, created_at: g.created_at, activated_at: g.activated_at, ended_at: g.ended_at, swept: !!g.swept_at,
});

async function liveGrant(accountId) {
  const { rows: [g] } = await db.query(`SELECT * FROM gmx_auto_grants WHERE account_id = $1 AND status IN ('pending', 'active')`, [accountId]);
  return g || null;
}

/**
 * Starts a grant: the signing service makes its key, and the user is given the terms to sign (then signTerms() gives
 * the approval to send). A grant prepared before and never approved is replaced. place: where the user is now (region
 * blocks).
 */
async function prepare(account, body = {}, { place = null } = {}) {
  const off = whyOff();
  if (off) no(off, 503, 'not_enabled');
  if (await services.isPaused('gmx_auto') || await services.isPaused('gmx')) no('New approvals for automatic GMX trading are paused by RektBull for now.', 503, 'paused');
  if (!isAddress(String(account.wallet || '').toLowerCase())) no('Link an EVM wallet first: it\'s your GMX account.', 409, 'no_wallet');
  const where = require('../compliance/regions').placeBlocked(place, ['gmx', 'gmx_auto']);
  if (where) no(where, 451, 'region_blocked');
  const l = checkLimits(body);
  const wallet = account.wallet.toLowerCase();
  const prior = await liveGrant(account.id);
  if (prior?.status === 'active') no('Automatic GMX trading is already on. Stop it first to change it.', 409, 'already_active');
  // Only a grant still pending is replaced: one that was turned on meanwhile stays on.
  if (prior && !(await end(prior, 'replaced by a new approval', db, { onlyPending: true }))) no('Automatic GMX trading is already on. Stop it first to change it.', 409, 'already_active');
  const keyId = `gmx-sub-${crypto.randomBytes(16).toString('hex')}`;
  const id = crypto.randomUUID();
  const validUntil = new Date(Date.now() + l.days * DAY);
  await db.query(
    `INSERT INTO gmx_auto_grants (id, account_id, wallet, key_id, valid_until, max_trade_usd, max_day_usd, max_leverage, markets, thin_markets, max_count, float_wei, top_up_wei, country, seen_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, now())`,
    [id, account.id, wallet, keyId, validUntil, l.trade, l.day, l.lev, l.list, l.thin, l.count, l.floatWei.toString(), l.topUpWei.toString(), place]);
  const made = await signer().gmxMakeKey({ key_id: keyId, account_id: String(account.id) });
  const sub = String(made.address || '').toLowerCase();
  if (!isAddress(sub) || sub === wallet) no('The signing service didn\'t give a usable key.', 503, 'signer_unavailable');
  const { rows: [g] } = await db.query('UPDATE gmx_auto_grants SET subaccount = $2 WHERE id = $1 RETURNING *', [id, sub]);
  const terms = termsOf(g);
  // No approval yet: it sends the key the user's ETH, which only the signed terms let the signing service send back.
  // signTerms() gives it, once they're stored (GX2-8).
  return { grant: present(g), terms, typed_data: G.typedData(terms, C.CHAIN_ID), status: status() };
}

/**
 * The terms the user's wallet signed for a prepared grant: checked here against the grant (only its own, signed by its
 * wallet), then sent to the signing service, which checks them again and keeps them. The approval is sent after.
 */
async function signTerms(account, body = {}) {
  const g = await liveGrant(account.id);
  if (!g || g.status !== 'pending' || g.id !== body.grant_id) no('No approval is waiting for your signature: start again.', 409, 'no_pending_grant');
  if (String(account.wallet || '').toLowerCase() !== g.wallet) no('Your linked wallet changed: start again with this one.', 409, 'wallet_changed');
  const issuedAt = Number(body.issued_at);
  if (!(Number.isSafeInteger(issuedAt) && Math.abs(Date.now() - issuedAt) < 10 * 60 * 1000)) no('Those terms are over 10 minutes old: sign them again.', 422, 'stale_terms');
  const terms = termsOf(g, issuedAt);
  let who;
  try { who = G.recover(terms, C.CHAIN_ID, body.signature); } catch { no('The signature couldn\'t be read.', 400, 'bad_request'); }
  if (who !== g.wallet) no('Those terms aren\'t signed by your linked wallet.', 403, 'wrong_signer');
  await signer().gmxSendTerms({ terms, chain_id: C.CHAIN_ID, signature: body.signature });
  // Never older terms over newer ones (two signatures sent close together, answered out of order): the signing service
  // keeps only the newest, and so does this row, or the key's orders would name terms it no longer holds.
  const { rows: [r] } = await db.query(
    `UPDATE gmx_auto_grants SET terms = $2, terms_issued_at = $3 WHERE id = $1 AND status = 'pending' AND (terms_issued_at IS NULL OR terms_issued_at < $3) RETURNING *`,
    [g.id, JSON.stringify(terms), issuedAt]);
  if (!r) no('Newer terms are already signed for this approval, or it ended: use those, or start again.', 409, 'older_terms');
  return { grant: present(r), approval: approval(r) };
}

/**
 * Turns a grant on once GMX shows the approval: the key in the account's list, GMX's expiry no later than the terms' end,
 * and orders left. Before that, it waits (the page asks again once the wallet's transaction is in).
 */
async function activate(account, body = {}) {
  const g = await liveGrant(account.id);
  if (!g || g.id !== body.grant_id) no('No such approval.', 404, 'not_found');
  if (g.status === 'active') return { grant: present(g) };
  if (!g.terms_issued_at) no('Sign your terms first.', 409, 'no_terms');
  if (String(account.wallet || '').toLowerCase() !== g.wallet) no('Your linked wallet changed: start again with this one.', 409, 'wallet_changed');
  const st = await S.status(g.wallet, g.subaccount).catch(err => no(`GMX couldn't be read just now (${err.message}). Try again in a moment.`, 503, 'gmx_unreadable'));
  const why = S.whyNot(st);
  if (why) no(`Not on yet: ${why}. Once your wallet's approval is in, try again.`, 409, 'not_approved_yet');
  if (st.expires_at * 1000 > new Date(g.valid_until).getTime() + 3600000) no('GMX lets the key trade past your end date: approve it again from this page.', 409, 'expiry_past_terms');
  const { rows: [r] } = await db.query(`UPDATE gmx_auto_grants SET status = 'active', activated_at = now() WHERE id = $1 AND status = 'pending' RETURNING *`, [g.id]);
  const now = r || (await db.query('SELECT * FROM gmx_auto_grants WHERE id = $1', [g.id])).rows[0];
  if (now.status !== 'active') no('This approval was replaced or ended meanwhile: start again from this page.', 409, 'not_found');
  return { grant: present(now), gmx: { expires_at: st.expires_at, max_orders: st.max_count, orders_used: st.count, top_up_eth: eth(st.top_up) } };
}

/**
 * Ends a grant here: no new open or close is sent under it (those queued are failed), its key's ETH goes back and the
 * key is shredded (cleanup()). Copies already open stay open in the user's wallet, with their stop-losses on GMX, which
 * GMX's keepers execute without the key: a copy still being opened gets its stop-loss once it executes, and a copy still
 * being closed has its stop-loss cancelled, with the key while it's kept (execute()). A row claimed before (its nonce
 * read) may be signed and on its way already: it's left for execute() to ask the signing service, never failed as
 * unsent (GX2-1).
 */
async function end(g, reason, q = db, { onlyPending = false } = {}) {
  const { rows: [r] } = await q.query(
    `UPDATE gmx_auto_grants SET status = 'ended', end_reason = $2, ended_at = now() WHERE id = $1 AND ${onlyPending ? `status = 'pending'` : `status <> 'ended'`} RETURNING *`, [g.id, reason]);
  if (r) {
    // charged cleared as fail() does: an unsent close closed nothing of its copy, so the copy's stop-loss stays wanted.
    await q.query(`UPDATE gmx_auto_intents SET status = 'failed', error = $2, charged = NULL, finished_at = now() WHERE grant_id = $1 AND status = 'queued' AND nonce IS NULL AND kind IN ('open', 'close')`,
      [g.id, `Not sent: automatic GMX trading ended (${reason}). Close copies on the GMX page when you choose.`]);
  }
  return r || null;
}

/** Stops automatic GMX trading. Never refused. Returns the transaction that removes the key on GMX at once. */
async function stop(account) {
  const g = await liveGrant(account.id);
  if (!g) return { stopped: false, note: 'Automatic GMX trading wasn\'t on.' };
  // Under the account's lock, as sending is: an order being sent now is sent before this returns, and nothing after.
  await withAccount(account.id, () => end(g, 'stopped by the user'));
  return {
    stopped: true, remove: g.subaccount ? removal(g) : null,
    note: 'No new copies are opened or closed for you. Copies already open stay open in your wallet, with their stop-losses on GMX: close them on the GMX page when you choose. A copy still being opened gets its stop-loss, and a copy still being closed has its stop-loss cancelled, while the key is kept (each tried for up to 30 minutes: if one can\'t be placed by then, you\'re told to set it on the GMX page). Send the removal to end the key on GMX at once (then those can\'t be placed). The key\'s leftover ETH is sent back to your wallet.',
  };
}

/* ── the queue (from gmx/copy.js) ── */

/**
 * Queues the automatic copies of these signals (gmx/copy.js compare): an open for each follow that copies automatically
 * under an active grant; a close for each open copy of the position the trader closed. Opens aren't queued while paused,
 * in a blocked region, or for a market RektBull's page doesn't trade.
 */
async function queueSignals(signals) {
  if (whyOff() || !signals.length) return [];
  const out = [];
  const leaders = [...new Set(signals.map(s => s.leader))];
  const { rows: follows } = await db.query(
    `SELECT f.*, g.id AS grant_id, g.wallet AS grant_wallet, g.country, g.max_leverage AS grant_leverage, g.max_trade_usd AS grant_trade, a.wallet AS account_wallet
     FROM gmx_copy_follows f JOIN gmx_auto_grants g ON g.account_id = f.account_id AND g.status = 'active' JOIN accounts a ON a.id = f.account_id
     WHERE f.leader = ANY($1) AND f.status = 'active' AND f.automatic`, [leaders]);
  if (!follows.length) return [];
  const pausedOpens = await services.isPaused('gmx_auto') || await services.isPaused('gmx_copy') || await services.isPaused('gmx');
  for (const s of signals) {
    for (const f of follows.filter(x => x.leader === s.leader)) {
      if (lower(f.account_wallet) !== f.grant_wallet) continue; // the account's wallet changed: the grant ends on its next pass
      if (s.kind === 'open') {
        if (pausedOpens || !s.symbol) continue;
        if (Number(s.opened_at) < Math.floor(new Date(f.created_at).getTime() / 1000)) continue; // from before the follow
        if (require('../compliance/regions').placeBlocked(f.country, ['gmx', 'gmx_auto'])) continue;
        // At the trader's leverage, capped: never copied when it couldn't be read, rather than at the user's ceiling.
        if (!(Number(s.leverage) > 0)) continue;
        const lev = Math.min(Number(s.leverage), Number(f.max_leverage), Number(f.grant_leverage), env.gmxAutoMaxLeverage);
        const collateral = Number(f.collateral_usdc);
        const size = Math.min(collateral * Math.max(1, lev), Number(f.grant_trade));
        const { rows } = await db.query(
          `INSERT INTO gmx_auto_intents (id, account_id, grant_id, market, is_long, kind, size_usd, collateral_usdc, leverage, stop_loss_pct, source, follow_id, signal_id)
           VALUES ($1, $2, $3, $4, $5, 'open', $6, $7, $8, $9, 'copy', $10, $11) ON CONFLICT DO NOTHING RETURNING *`,
          [crypto.randomUUID(), f.account_id, f.grant_id, s.market, s.is_long, Math.round(size * 100) / 100, collateral, Math.round((size / collateral) * 100) / 100, f.stop_loss_pct, f.id, s.id]);
        out.push(...rows);
      } else {
        // Each copy of that position under this follow, not yet closed: its close, sized when it's sent. A trader holds one
        // position per market, collateral and side, so a copy's close is the first close signal after its open signal.
        const { rows: opens } = await db.query(
          `SELECT o.* FROM gmx_auto_intents o JOIN gmx_copy_signals os ON os.id = o.signal_id
           WHERE o.follow_id = $1 AND o.kind = 'open' AND o.status = 'done' AND os.market = $2 AND os.is_long = $3 AND os.collateral_token = $4 AND os.id < $5
             AND NOT EXISTS (SELECT 1 FROM gmx_copy_signals x WHERE x.leader = os.leader AND x.kind = 'close' AND x.market = os.market AND x.is_long = os.is_long
                               AND x.collateral_token = os.collateral_token AND x.id > os.id AND x.id < $5)
             AND NOT EXISTS (SELECT 1 FROM gmx_auto_intents c WHERE c.close_of = o.id AND c.kind = 'close' AND c.status IN ('queued', 'sending', 'sent', 'done'))`,
          [f.id, s.market, s.is_long, s.collateral_token, s.id]);
        for (const o of opens) {
          const { rows } = await db.query(
            `INSERT INTO gmx_auto_intents (id, account_id, grant_id, market, is_long, kind, size_usd, source, follow_id, signal_id, close_of)
             VALUES ($1, $2, $3, $4, $5, 'close', $6, 'copy', $7, $8, $9) ON CONFLICT DO NOTHING RETURNING *`,
            [crypto.randomUUID(), o.account_id, o.grant_id, o.market, o.is_long, o.filled_usd || o.size_usd, f.id, s.id, o.id]);
          out.push(...rows);
        }
      }
    }
  }
  return out;
}
const lower = a => String(a || '').toLowerCase();

/** Queues the automatic copies of these traders' signals of the last hour (opens only while fresh). Idempotent. */
async function queueRecent(leaders) {
  if (whyOff() || !leaders.length) return [];
  const { rows: any } = await db.query(
    `SELECT 1 FROM gmx_copy_follows f JOIN gmx_auto_grants g ON g.account_id = f.account_id AND g.status = 'active'
     WHERE f.leader = ANY($1) AND f.status = 'active' AND f.automatic LIMIT 1`, [leaders]);
  if (!any.length) return [];
  const { rows } = await db.query(
    `SELECT * FROM gmx_copy_signals WHERE leader = ANY($1) AND seen_at > now() - interval '1 hour'
       AND (kind = 'close' OR seen_at > now() - ($2 || ' milliseconds')::interval) ORDER BY id`, [leaders, String(STALE_MS)]);
  return queueSignals(rows);
}

/**
 * Queues a copy of a followed Hyperliquid trader onto GMX (gmx/hlCopy.js, docs/GMX.md "Copying Hyperliquid traders"),
 * under the account's active grant: { kind: 'open', hl_follow_id, coin, market, is_long, size_usd, leverage,
 * stop_loss_pct, entry_px } at the follow's trade size and leverage, capped by the terms; or { kind: 'close', close_of }
 * of one copy, sized when it's sent (leftOfCopy). inTx: { before(c), after(c, row) }, run in the same transaction (the
 * Hyperliquid read's fence, and the copy's record). Refused with AutoRefused.
 */
async function queueHl(accountId, o, { inTx } = {}) {
  const off = whyOff();
  if (off) no(off, 503, 'not_enabled');
  if (o.kind === 'open' && (await services.isPaused('gmx_auto') || await services.isPaused('gmx') || await services.isPaused('perps_copy'))) {
    no('Copying onto GMX is paused by RektBull for now: nothing was opened.', 503, 'paused');
  }
  return db.tx(async c => {
    if (inTx?.before) await inTx.before(c);
    const { rows: [g] } = await c.query(
      `SELECT g.*, a.wallet AS account_wallet FROM gmx_auto_grants g JOIN accounts a ON a.id = g.account_id WHERE g.account_id = $1 AND g.status = 'active' FOR SHARE OF g`, [accountId]);
    if (!g) no('Automatic GMX trading isn\'t on: approve it on the GMX page first.', 409, 'no_grant');
    if (lower(g.account_wallet) !== g.wallet) no('Your linked wallet changed, so automatic GMX trading for the old one ends.', 409, 'wallet_changed');
    let row;
    if (o.kind === 'open') {
      const where = require('../compliance/regions').placeBlocked(g.country, ['gmx', 'gmx_auto']);
      if (where) no(where, 451, 'region_blocked');
      if (!isAddress(o.market)) no('No GMX market to copy into.', 422, 'no_market');
      if (g.markets?.length && !g.markets.includes(o.market)) no('That GMX market isn\'t one your terms allow.', 422, 'market_not_allowed');
      // At the trader's leverage, capped by the follow's (the caller's) and the terms'.
      const lev = Math.max(1, Math.min(Number(o.leverage) || 1, Number(g.max_leverage), env.gmxAutoMaxLeverage));
      const size = Math.min(Number(o.size_usd), Number(g.max_trade_usd));
      if (!(size > 0)) no('The copy has no size.', 422, 'too_small');
      const collateral = Math.round((size / lev) * 100) / 100;
      ({ rows: [row] } = await c.query(
        `INSERT INTO gmx_auto_intents (id, account_id, grant_id, market, is_long, kind, size_usd, collateral_usdc, leverage, stop_loss_pct, source, hl_follow_id, hl_coin, leader_entry_px)
         VALUES ($1, $2, $3, $4, $5, 'open', $6, $7, $8, $9, 'hl_copy', $10, $11, $12) RETURNING *`,
        [crypto.randomUUID(), g.account_id, g.id, o.market, o.is_long, Math.round(size * 100) / 100, collateral, Math.round((size / collateral) * 100) / 100,
          o.stop_loss_pct || null, o.hl_follow_id, o.coin, o.entry_px]));
    } else {
      const { rows: [open] } = await c.query(`SELECT * FROM gmx_auto_intents WHERE id = $1 AND account_id = $2 AND kind = 'open'`, [o.close_of, accountId]);
      if (!open) no('That copy isn\'t one of yours.', 404, 'not_found');
      // Under the grant now on: a copy opened under an earlier one is closed with this one's key, in the same account.
      if (open.grant_id !== g.id) {
        const { rows: [was] } = await c.query('SELECT wallet FROM gmx_auto_grants WHERE id = $1', [open.grant_id]);
        if (was?.wallet !== g.wallet) no('That copy was opened in another wallet\'s GMX account: close it there.', 409, 'wallet_changed');
      }
      ({ rows: [row] } = await c.query(
        `INSERT INTO gmx_auto_intents (id, account_id, grant_id, market, is_long, kind, size_usd, source, hl_follow_id, hl_coin, close_of)
         VALUES ($1, $2, $3, $4, $5, 'close', $6, 'hl_copy', $7, $8, $9) RETURNING *`,
        [crypto.randomUUID(), accountId, g.id, open.market, open.is_long, open.filled_usd || open.size_usd, open.hl_follow_id, open.hl_coin, open.id]));
    }
    if (inTx?.after) await inTx.after(c, row);
    return row;
  });
}

/* ── sending ── */

async function fail(row, message, status = 'failed', { gaveUp = false, unresolved = false } = {}) {
  // A claimed row whose earlier request went unanswered within SIGNING_MS isn't given up yet: that request may still be
  // signed and sent (the signing service keeps it up to a minute after its claim), and a row failed then would never be
  // read back, leaving its position without its stop-loss or close. It waits, and is decided once that can't happen.
  const { rows: [done] } = await db.query(
    `UPDATE gmx_auto_intents SET status = $2, error = $3, charged = NULL, finished_at = now(), stop_gave_up_at = CASE WHEN $5 THEN now() ELSE stop_gave_up_at END,
        stop_unresolved = stop_unresolved OR $6
      WHERE id = $1 AND status IN ('queued', 'sending', 'sent')
        AND NOT (status IN ('queued', 'sending') AND nonce IS NOT NULL AND COALESCE(unanswered_at > now() - ($4 || ' milliseconds')::interval, false)) RETURNING id`,
    [row.id, status, message, String(SIGNING_MS), gaveUp, unresolved]); // a stop-loss given up on and its hold in one write (#265 review)
  if (!done) {
    const { rows: [unsure] } = await db.query(`SELECT 1 FROM gmx_auto_intents WHERE id = $1 AND status IN ('queued', 'sending') AND nonce IS NOT NULL AND unanswered_at > now() - ($2 || ' milliseconds')::interval`, [row.id, String(SIGNING_MS)]);
    if (unsure) return later(row, `Waiting: an earlier request to sign it went unanswered and may still be signed, so it isn't given up yet (${message}).`);
  }
  return { id: row.id, status, error: message };
}
async function later(row, why) {
  await db.query(`UPDATE gmx_auto_intents SET status = 'queued', error = $2, tried_at = now() WHERE id = $1 AND status IN ('queued', 'sending')`, [row.id, why]);
  return { id: row.id, status: 'queued', error: why };
}

/** The gas fields for the key's next transaction: its next nonce, a capped fee, and a limit from the chain's own estimate. */
async function gasFor(sub, call) {
  const [nonce, price] = await Promise.all([
    rpc.evmRpc(C.CHAIN, 'eth_getTransactionCount', [sub, 'pending']),
    rpc.evmRpc(C.CHAIN, 'eth_gasPrice', []),
  ]);
  const est = BigInt(await rpc.evmRpc(C.CHAIN, 'eth_estimateGas', [{ from: sub, to: call.to, data: call.data, value: ethers.toQuantity(call.value) }]));
  const limit = (est * GAS_HEADROOM) / 10n;
  const maxFee = BigInt(price) * 2n < env.gmxAutoMaxGasPriceWei ? BigInt(price) * 2n : env.gmxAutoMaxGasPriceWei;
  if (limit > BigInt(env.gmxAutoMaxGasLimit)) throw new AutoRefused(`GMX would need ${limit} gas, over this server's ${env.gmxAutoMaxGasLimit}.`);
  return { nonce: Number(BigInt(nonce)), max_fee_per_gas: maxFee.toString(), max_priority_fee_per_gas: '0', gas_limit: Number(limit) };
}

/**
 * What reduced this position since `fromBlock`, by anything but the account's other automatic copies (the user, this
 * copy's stop-loss, a liquidation), in dollars: each executed decrease's actual size (not the order's asked size, which
 * a close-all gives as the largest number). From GMX's indexer up to the block it has read, and from the chain's own
 * PositionDecrease events after it, so the sum covers the position as read now. `exclude`: order keys of the account's
 * other copies' closes and stop-losses, whose reductions are theirs. While the indexer is far behind the chain (or can't
 * be read), a position changed within LOGS_ONLY_BLOCKS is read from the chain's logs alone (GX2-4); older than that, it
 * waits.
 */
async function reducedSince(wallet, market, isLong, fromBlock, { exclude = [], head } = {}) {
  const q = `query($a: String!, $m: String!, $c: String!, $l: Boolean!, $b: Int!) {
    squidStatus { height }
    positionChanges(limit: 1000, orderBy: block_ASC, where: { account_eq: $a, market_eq: $m, collateralToken_eq: $c, isLong_eq: $l, type_eq: decrease, block_gte: $b }) { id orderKey sizeDeltaUsd block }
  }`;
  // The position read at a block before the copy executed (a node behind the one that gave its receipt): nothing since
  // can be counted against it, so it waits for a read that has the copy in it.
  if (!(Number(head) >= Number(fromBlock))) return { wait: 'the node read the position at a block before the copy executed' };
  let r = null; let unread = null;
  try {
    r = await gmx.squid(q, { a: ethers.getAddress(wallet), m: ethers.getAddress(market), c: ethers.getAddress(C.ADDRESSES.usdc), l: isLong, b: Number(fromBlock) });
  } catch (err) { unread = err; }
  let height = Number(r?.squidStatus?.height);
  let list = r?.positionChanges || [];
  if (unread || !(height >= head - INDEXER_LAG_BLOCKS)) {
    if (!(head - Number(fromBlock) <= LOGS_ONLY_BLOCKS)) return { wait: unread ? `GMX's indexer couldn't be read (${String(unread.message).slice(0, 100)})` : 'GMX\'s indexer hasn\'t caught up with the chain yet' };
    height = Number(fromBlock) - 1; // nothing from the indexer: every block since from the chain's own logs
    list = [];
  }
  if (list.length >= 1000) return { wait: 'more decreases of this position than RektBull reads at once' };
  // Up to `head` only, the block the position was read at: a decrease after it isn't in that read either.
  const changes = list.filter(t => Number(t.block) <= Math.min(height, head)).map(t => ({ id: `squid:${t.id}`, key: lower(t.orderKey), usd: usd30(BigInt(t.sizeDeltaUsd || 0)) }));
  // The blocks the indexer hasn't read yet, from GMX's EventEmitter itself.
  const from = Math.max(height + 1, Number(fromBlock));
  if (from <= head) {
    const logs = await rpc.evmRpc(C.CHAIN, 'eth_getLogs', [{ address: C.ADDRESSES.eventEmitter, fromBlock: ethers.toQuantity(from), toBlock: ethers.toQuantity(head), topics: [EVENT_LOG1, EV.decrease, pad32(wallet)] }]);
    for (const l of logs || []) {
      if (l.removed || lower(l.address) !== C.ADDRESSES.eventEmitter) continue;
      const d = positionDecrease(l);
      if (!d) return { wait: 'a decrease of this position couldn\'t be read from the chain' };
      if (d.market !== lower(market) || d.collateral !== C.ADDRESSES.usdc || d.isLong !== isLong) continue;
      changes.push({ id: `log:${l.transactionHash}:${Number(BigInt(l.logIndex ?? 0))}`, key: d.orderKey, usd: d.usd });
    }
  }
  const skip = new Set(exclude.map(lower));
  const seen = new Set();
  // One entry per executed decrease: by its order key (each GMX order executes once), so the indexer's record of one and
  // the chain's event for it are never both counted, in this read or across copies' reads.
  const kept = changes.map(c => ({ ...c, id: c.key || c.id })).filter(c => !seen.has(c.id) && seen.add(c.id) && !skip.has(c.key));
  return { usd: kept.reduce((a, c) => a + c.usd, 0), changes: kept };
}

/** A PositionDecrease EventLog1's fields (GMX's PositionEventUtils), or null if it can't be read. */
function positionDecrease(log) {
  try {
    const [, , d] = coder.decode(['address', 'string', DATA], log.data);
    const get = (items, k) => (items.find(i => i[0] === k) || [])[1];
    const usd = get(d[1][0], 'sizeDeltaUsd');
    const isLong = get(d[3][0], 'isLong');
    const orderKey = get(d[4][0], 'orderKey');
    if (usd === undefined || isLong === undefined || !orderKey) return null;
    return { market: lower(get(d[0][0], 'market')), collateral: lower(get(d[0][0], 'collateralToken')), isLong, orderKey: lower(orderKey), usd: usd30(BigInt(usd)) };
  } catch { return null; }
}

/**
 * A copy's stop-loss move, in percent: the row's, never past where GMX liquidates the copy first (its leverage, this
 * market's minimum collateral factor and a margin for GMX's fees), so brought in to just before it (GX2-7); refused
 * (AutoRefused, `status`) when GMX's liquidation would come within a 0.1% move. null for a copy with none.
 */
function stopFor(row, s, status = 422) {
  if (row.stop_loss_pct === null || row.stop_loss_pct === undefined) return null;
  const stopPct = Number(row.stop_loss_pct);
  const room = orders.stopRoomPct(s, row.leverage);
  if (room === null || stopPct <= room) return stopPct;
  if (!(room >= 0.1)) throw new AutoRefused(`GMX would liquidate this copy (${Number(row.leverage)}×) within a ${Math.max(room, 0).toFixed(2)}% move, before any stop-loss.`, status, 'stop_past_liquidation');
  return Math.floor(room * 100) / 100;
}

/** The order request for a row, as the signing service takes it (and the calldata it will build, to estimate its gas). */
async function request(row, g) {
  const m = await markets.market(row.market, { fresh: true });
  if (!m || m.min_price === null) throw new AutoRefused(`GMX's price for this market couldn't be read just now.`, 503, 'no_price');
  const s = await chain.settings({ market: m.market, uiFeeReceiver: env.gmxAutoUiFeeReceiver });
  const band = BigInt(Math.floor(env.gmxAutoPriceBandBps / 2));
  const base = { account: g.wallet, subaccount: g.subaccount, key_id: g.key_id, terms_issued_at: Number(g.terms_issued_at), intent: intentId(row), purpose: (row.source === 'hl_copy' ? `hl_copy:${row.hl_follow_id}` : `copy:${row.follow_id || ''}`).slice(0, 60) };
  const ex = kind => orders.executionFee(s, kind).fee;
  const fee = ex(row.kind === 'open' ? 'increase' : 'decrease');
  if (fee > env.gmxAutoMaxExecutionFeeWei) throw new AutoRefused('GMX\'s execution fee is over this server\'s cap just now.', 503, 'fee_high');
  if (row.kind === 'open') {
    // A copy with a stop-loss that GMX's liquidation would always come first at its leverage in this market isn't
    // opened: it could never be protected (GX2-7, and the #260 review).
    stopFor(row, s);
    const price = row.is_long ? m.max_price : m.min_price;
    const collateral = BigInt(Math.round(Number(row.collateral_usdc) * 1e6));
    const sizeUsd = Number(row.size_usd);
    if (BigInt(Math.round(sizeUsd * 1e6)) * 10n ** 24n < s.MIN_POSITION_SIZE_USD) throw new AutoRefused('The copy is under GMX\'s smallest position.', 422, 'too_small');
    const o = { market: m.market, is_long: row.is_long, size_usd: sizeUsd.toFixed(2), collateral_usdc: collateral.toString(), acceptable_price: orders.acceptable(price, row.is_long, band).toString(), execution_fee: fee.toString() };
    return { m, req: { ...base, kind: 'open', open: o }, params: { increase: true, sizeUsd: BigInt(Math.round(sizeUsd * 1e6)) * 10n ** 24n, collateral, acceptablePrice: BigInt(o.acceptable_price), fee } };
  }
  if (row.kind === 'close') {
    const price = row.is_long ? m.min_price : m.max_price;
    const o = { market: m.market, is_long: row.is_long, size_usd: Number(row.size_usd).toFixed(6), acceptable_price: orders.acceptable(price, !row.is_long, band).toString(), execution_fee: fee.toString(), position_increased_at: row.position_increased_at };
    return { m, req: { ...base, kind: 'close', close: o }, params: { increase: false, sizeUsd: units30(o.size_usd), collateral: 0n, acceptablePrice: BigInt(o.acceptable_price), fee } };
  }
  if (row.kind === 'stop') {
    // GMX raised this market's minimum collateral since the copy opened, so that its liquidation comes first: it waits
    // (and holds new opens, STOP_HOLD_MS) rather than giving the stop-loss up; once the position is closed, it's failed.
    const stopPct = stopFor(row, s, 503);
    const pct = BigInt(Math.round(stopPct * 100)); // basis points
    const ref = row.is_long ? m.min_price : m.max_price;
    const trigger = row.is_long ? (ref * (10000n - pct)) / 10000n : (ref * (10000n + pct)) / 10000n;
    const acceptablePrice = orders.acceptable(trigger, !row.is_long, STOP_SLIP_BPS);
    const o = { market: m.market, is_long: row.is_long, size_usd: Number(row.size_usd).toFixed(6), trigger_price: trigger.toString(), acceptable_price: acceptablePrice.toString(), execution_fee: fee.toString(), position_increased_at: row.position_increased_at };
    return { m, req: { ...base, kind: 'stop', stop: o }, params: { increase: false, sizeUsd: units30(o.size_usd), collateral: 0n, acceptablePrice, fee, trigger } };
  }
  // With the transaction that created it: the signing service cancels only an order one of its own created.
  return { m, req: { ...base, kind: 'cancel', cancel: { order_key: row.order_key, order_tx: row.order_tx } }, params: null };
}
const units30 = d => { const [w, f = ''] = String(d).split('.'); return BigInt(w + f.slice(0, 30).padEnd(30, '0')); };

/**
 * What's left of the copy a close or stop-loss is for: what it opened less whatever else reduced that position since
 * (reducedSince), capped by the position. { size } | { none: why } | { wait: why }. The account's other copies' exits
 * of the position are theirs, not this copy's: left out by their order keys (one still being placed has none yet, so
 * it waits for that). This copy's own other close, on its way or done, leaves this one nothing: { twin } for a close,
 * a wait for a stop-loss (GX2-6).
 */
async function leftOfCopy(row, g, { atLeast = 0 } = {}) {
  const { rows: [open] } = await db.query('SELECT * FROM gmx_auto_intents WHERE id = $1', [row.close_of]);
  const { rows: [twin] } = await db.query(
    `SELECT status FROM gmx_auto_intents WHERE close_of = $1 AND kind = 'close' AND id <> $2 AND status IN ('sending', 'sent', 'done') LIMIT 1`, [open.id, row.id]);
  if (twin && row.kind === 'close') return { twin: twin.status, open };
  if (twin && twin.status !== 'done') return { wait: 'the copy is being closed', open };
  // The position and its reductions are read at one block, so neither can include a decrease the other misses.
  const head = Number(BigInt(await rpc.evmRpc(C.CHAIN, 'eth_blockNumber', [])));
  // A node behind the one that gave the open's receipt: its read doesn't have the copy in it (not even an empty
  // position means anything there), so it waits for one that does (#260 review).
  if (!(head >= Number(open.exec_block))) return { wait: 'the node read the position at a block before the copy executed', open };
  // A placed stop-loss is read at its own block at least, or a close before it could be missed (#265 review 11).
  if (!(head >= Number(atLeast))) return { wait: 'the node read the position at a block before the stop-loss was placed', open };
  const pos = (await chain.positions(g.wallet, { block: head })).find(p => p.market === row.market && p.is_long === row.is_long && p.collateral_token === C.ADDRESSES.usdc);
  // Nothing of the copy left, and nothing counted as its: the copy is closed all the same (#265 review 5).
  if (!pos || pos.size_usd <= 0n) return { none: 'the position is already closed', open, charged: [] };
  const { rows: others } = await db.query(
    `SELECT order_key, status FROM gmx_auto_intents WHERE account_id = $1 AND market = $2 AND is_long = $3 AND kind IN ('close', 'stop') AND close_of <> $4
       AND (order_key IS NOT NULL OR status = 'sent')`, [row.account_id, row.market, row.is_long, open.id]);
  if (others.some(o => !o.order_key)) return { wait: 'another copy\'s order for this position is still being placed' };
  const red = await reducedSince(g.wallet, row.market, row.is_long, Number(open.exec_block), { exclude: others.map(o => o.order_key), head });
  if (red.wait) return { wait: red.wait };
  // A stop-loss of this position whose order no row knows may own one GMX held (#265 review 7): being signed or sent,
  // given up on unresolved, or mined with no order logged (failed so, though GMX may hold it). One that executed is that
  // copy's reduction, not this one's. An executed decrease whose order no row knows is looked up, back to before the
  // first of them was made (one older than all of them is none of theirs): created by one of the account's keys, it's
  // matched to the stop-loss sent at that key's nonce (below) (#265 review 11).
  const { rows: [lost] } = await db.query(
    `SELECT min(created_at) AS at FROM gmx_auto_intents WHERE account_id = $1 AND market = $2 AND is_long = $3 AND kind = 'stop' AND order_key IS NULL
       AND (status IN ('sending', 'sent') OR (status = 'queued' AND nonce IS NOT NULL) OR (status = 'failed' AND (mined_block IS NOT NULL OR stop_unresolved)))`,
    [row.account_id, row.market, row.is_long]);
  // This copy's own unresolved stop-loss among them too: each decrease is still matched by the transaction that made it,
  // so another copy's is never counted as this one's (#265 review 9).
  if (lost?.at) {
    const { rows: known } = await db.query(`SELECT lower(order_key) AS k FROM gmx_auto_intents WHERE account_id = $1 AND order_key IS NOT NULL`, [row.account_id]);
    const { rows: subs } = await db.query(`SELECT lower(subaccount) AS s FROM gmx_auto_grants WHERE account_id = $1 AND subaccount IS NOT NULL`, [row.account_id]);
    // The stop-losses of this position whose order no row knows, by the key and nonce that sent them: a decrease is
    // another copy's only when the transaction that created it is one of that copy's own (the key alone is shared by
    // every copy of the account: #265 review 8).
    const { rows: unkeyed } = await db.query(
      `SELECT i.close_of = $4 AS own, i.nonce, lower(g.subaccount) AS s FROM gmx_auto_intents i JOIN gmx_auto_grants g ON g.id = i.grant_id
        WHERE i.account_id = $1 AND i.market = $2 AND i.is_long = $3 AND i.kind = 'stop' AND i.order_key IS NULL AND i.nonce IS NOT NULL`,
      [row.account_id, row.market, row.is_long, open.id]);
    const back = Math.ceil((Date.now() - new Date(lost.at).getTime()) / 250) + 240;
    const theirs = new Set();
    for (const c of red.changes) {
      if (!c.key || known.some(x => x.k === c.key)) continue;
      let by;
      try { by = await chain.createdBy(g.wallet, c.key, { fromBlock: Math.max(0, head - back), toBlock: head }); } catch (err) { return { wait: `who created a decrease of this position couldn't be read (${String(err.message).slice(0, 100)})` }; }
      // Not created since the first of them by one of the account's keys: counted, as any other reduction.
      if (!by || !subs.some(x => x.s === by.from)) continue;
      const sent = unkeyed.find(x => x.s === by.from && Number(x.nonce) === by.nonce);
      if (sent && !sent.own) theirs.add(c.id);
      else if (!sent) return { wait: 'a decrease of this position made by one of the account\'s keys can\'t be matched to a copy yet' };
    }
    red.changes = red.changes.filter(c => !theirs.has(c.id));
  }
  // A reduction that isn't another copy's own order (by hand, a liquidation) is counted as copies' at most once in all:
  // what other copies' closes, and the read-backs that cancelled their placed stop-losses (#265 review 12), already
  // counted as theirs is left out here, or two copies would each take the same cut and close too little between them
  // (and cancel their stop-losses with copied exposure still open). A copy's close and its stop-loss's read-back count
  // the same cut as that copy's once: the larger of the two.
  const { rows: closes } = await db.query(
    `SELECT close_of, charged FROM gmx_auto_intents WHERE account_id = $1 AND market = $2 AND is_long = $3 AND kind IN ('close', 'stop') AND close_of <> $4 AND charged IS NOT NULL`,
    [row.account_id, row.market, row.is_long, open.id]);
  const byCopy = new Map();
  for (const r of closes) {
    const m = byCopy.get(r.close_of) || new Map();
    for (const c of r.charged || []) m.set(c.key, Math.max(m.get(c.key) || 0, Number(c.usd)));
    byCopy.set(r.close_of, m);
  }
  const taken = new Map();
  for (const m of byCopy.values()) for (const [k, usd] of m) taken.set(k, (taken.get(k) || 0) + usd);
  let left = Number(open.filled_usd);
  const charged = [];
  for (const c of red.changes) {
    const take = Math.min(Math.max(c.usd - (taken.get(c.id) || 0), 0), Math.max(left, 0));
    if (take > 0) { charged.push({ key: c.id, usd: take }); left -= take; }
  }
  if (!(left > 0.01)) return { none: 'what the copy opened was already closed (by its stop-loss, by you, or by GMX), so what\'s held now is your own', open, charged };
  return { size: Math.floor(Math.min(usd30(pos.size_usd), left) * 1e6) / 1e6, open, charged, increased_at: pos.increased_at };
}

/** Why the wallet can't fund an open's collateral (null when it can): its USDC, and what it approved to GMX's Router. */
async function fundsShort(row, g, built) {
  const w = await chain.wallet(g.wallet);
  const need = BigInt(built.req.open.collateral_usdc);
  if (w.usdc < need) return `Not sent: your wallet has ${Number(w.usdc) / 1e6} USDC, under the copy's ${Number(need) / 1e6}.`;
  if (w.allowance < need) return `Not sent: your wallet approved ${Number(w.allowance) / 1e6} USDC to GMX's Router, under the copy's ${Number(need) / 1e6}. Approve more on the GMX page.`;
  return null;
}

/**
 * An open copying a Hyperliquid trader: still copied onto GMX, and the trader read now on Hyperliquid still holding that
 * side of that coin (a close the watcher hasn't seen yet is never copied as an open). { result } to stop with, or {}.
 */
async function hlOpenChecks(row) {
  const { rows: [f] } = await db.query(`SELECT * FROM hl_copy_follows WHERE id = $1`, [row.hl_follow_id]);
  if (!f || f.status !== 'active' || f.venue !== 'gmx') return { result: await fail(row, 'Not sent: you stopped copying this trader onto GMX.') };
  let held;
  try {
    held = (await require('../hyperliquid/copy')._positionsOf(f.leader)).some(p => p.coin === row.hl_coin && p.side === (row.is_long ? 'long' : 'short'));
  } catch (err) {
    return { result: await later(row, `Waiting: the trader's positions couldn't be read from Hyperliquid (${String(err.message).slice(0, 100)}).`) };
  }
  if (!held) return { result: await fail(row, 'Not sent: the trader no longer holds that position on Hyperliquid.') };
  return {};
}

/** The signing service's name for a row: it signs one transaction per intent, so asking again never signs a second. */
const intentId = row => (Number(row.attempt) > 0 ? `gmx:${row.id}:${row.attempt}` : `gmx:${row.id}`); // a stop-loss signed again: its attempt's own

/**
 * For a row the signing service may have signed already (claimed before, its answer lost): the transaction it signed,
 * recorded as sent. true when it did, false when it signed nothing for it; an error when it couldn't be asked.
 */
async function recover(row, g) {
  try {
    const had = await signer().gmxIntent({ subaccount: g.subaccount, intent: intentId(row) });
    await db.query(`UPDATE gmx_auto_intents SET status = 'sent', tx_hash = $2, sent_at = now(), error = NULL WHERE id = $1 AND status IN ('queued', 'sending')`, [row.id, had.tx_hash]);
    return true;
  } catch (err) {
    if (err.refused && err.code === 'unknown_intent') return false;
    throw err;
  }
}

const GRANT_SQL = 'SELECT g.*, a.wallet AS account_wallet FROM gmx_auto_grants g JOIN accounts a ON a.id = g.account_id';

/**
 * The grant whose key sends a row (GX2-3): its own while it's on. Once that grant has ended, a close, stop-loss or
 * cancel (orders that need no terms in force) goes under the account's grant now on, in the same wallet; with none on,
 * a stop-loss or the cancel of one still goes with the ended grant's key while it's kept (not shredded, its ETH not
 * being sent back), as long as GMX lists it (the signing service checks). { row, g } | { result } to stop with.
 */
async function grantFor(row, g) {
  if (g.status === 'active') return { row, g };
  if (row.kind === 'open') return { result: await fail(row, 'Not sent: automatic GMX trading isn\'t on.') };
  // A row claimed under this key (a nonce read for it) stays with it: the signing service signs one transaction per
  // intent for each key, and a request of the old key's may still be signing after the trade service stopped waiting
  // for it ("signed nothing" from recover isn't "never will"), so under another key it could be signed twice. Asked
  // again on this key, it's answered with what it signed (#260 review).
  const claimed = row.nonce !== null && row.nonce !== undefined;
  if (!claimed) {
    const { rows: [now] } = await db.query(`${GRANT_SQL} WHERE g.account_id = $1 AND g.status = 'active'`, [row.account_id]);
    if (now && now.wallet === g.wallet && now.subaccount && now.terms_issued_at) {
      const { rows: [moved] } = await db.query(`UPDATE gmx_auto_intents SET grant_id = $2 WHERE id = $1 AND status = 'queued' AND nonce IS NULL RETURNING *`, [row.id, now.id]);
      if (!moved) return { result: { id: row.id, status: 'skipped' } };
      return { row: moved, g: now };
    }
    if (row.kind === 'close') return { result: await fail(row, 'Not sent: automatic GMX trading isn\'t on.') };
  }
  if (g.shredded_at || g.sweep_tx || g.swept_at || !g.subaccount || !g.terms_issued_at) {
    return { result: await fail(row, {
      stop: 'Not placed: automatic GMX trading ended and its key was retired. Set a stop-loss on the GMX page.',
      cancel: 'Not sent: automatic GMX trading ended and its key was retired. Cancel the stop-loss on the GMX page.',
      close: 'Not sent: automatic GMX trading ended and its key was retired. Close it on the GMX page.',
    }[row.kind]) };
  }
  return { row, g };
}

/**
 * Whether another of the key's transactions holds this nonce (GX2-2): signed and unmined there, which the node's pending
 * count doesn't take in when the node hasn't got it (the signing service answered sent: false); claimed and not read
 * back; or being signed. That one is sent again first (as signed), and this one waits: the key never signs two at one
 * nonce. Only an open no longer pushed (its signal stale, or its grant ended) may be replaced, as readBack leaves it.
 */
async function nonceHeld(row, g, nonce) {
  const { rows } = await db.query(
    `SELECT i.*, gg.status AS grant_status FROM gmx_auto_intents i JOIN gmx_auto_grants gg ON gg.id = i.grant_id
      WHERE gg.subaccount = $1 AND i.id <> $2 AND i.nonce >= $3
        AND (i.status = 'sending' OR (i.status = 'queued' AND i.nonce IS NOT NULL) OR (i.status = 'sent' AND i.mined_block IS NULL))
      ORDER BY i.nonce`, [g.subaccount, row.id, nonce]);
  for (const r of rows) {
    if (r.status === 'sent' && r.kind === 'open' && !(r.grant_status === 'active' && Date.now() - new Date(r.created_at).getTime() <= STALE_MS)) continue;
    if (r.status === 'sent') await rebroadcast(g.subaccount, r.tx_hash);
    return `an earlier transaction of the key (nonce ${r.nonce}) isn't in the node's pool yet, so it's sent again first`;
  }
  return null;
}

/** Sends one queued row: checks what only the trade service decides, then asks the signing service (which sends it). */
async function execute(row) {
  let { rows: [g] } = await db.query(`${GRANT_SQL} WHERE g.id = $1`, [row.grant_id]);
  // Claimed before (a nonce read for it) and back in the queue: what the signing service signed for it, if anything, is
  // read first, before any check that could fail a row that's already on its way to the chain.
  if (row.nonce !== null && row.nonce !== undefined && g.subaccount) {
    try {
      if (await recover(row, g)) return { id: row.id, status: 'sent' };
    } catch (err) {
      return later(row, `Waiting: ${err.message}`);
    }
    // Nothing signed for it. While its unanswered request could still be signing, it keeps its claim (and a close under a
    // grant that ended waits rather than being signed afresh: stopping sends no new close). Once that request can't be
    // signing any more (SIGNING_MS, as for a row left 'sending'), the claim is given back, so it never holds the key's
    // other orders for good, and it goes on as an unclaimed row: moved to the grant now on, or failed as unsent (#260 review).
    if (row.unanswered_at && Date.now() - new Date(row.unanswered_at).getTime() < SIGNING_MS) {
      if (row.kind === 'close' && g.status !== 'active') return later(row, 'Waiting: an earlier request to sign it went unanswered, and it may still be signed.');
    } else {
      const { rows: [freed] } = await db.query(`UPDATE gmx_auto_intents SET nonce = NULL, unanswered_at = NULL WHERE id = $1 AND status = 'queued' RETURNING *`, [row.id]);
      if (!freed) return { id: row.id, status: 'skipped' };
      row = freed;
    }
  }
  const age = Date.now() - new Date(row.created_at).getTime();
  if (lower(g.account_wallet) !== g.wallet) {
    await end(g, 'the account\'s linked wallet changed');
    return fail(row, 'Not sent: your linked wallet changed, so automatic GMX trading for the old one ended.');
  }
  const k = await grantFor(row, g);
  if (k.result) return k.result;
  ({ row, g } = k);
  if (row.kind === 'open') {
    if (age > STALE_MS) return fail(row, 'Not sent: it waited too long, and the price has moved since.');
    if (await services.isPaused('gmx_auto') || await services.isPaused('gmx')) return fail(row, 'Not sent: automatic GMX opens are paused by RektBull for now.');
    // Each copy trading's own pause too, checked again here: an open queued before it was paused isn't sent (GX2-9).
    if (row.source === 'hl_copy' && await services.isPaused('perps_copy')) return fail(row, 'Not sent: copying onto GMX is paused by RektBull for now.');
    if (row.source === 'copy' && await services.isPaused('gmx_copy')) return fail(row, 'Not sent: copying GMX traders is paused by RektBull for now.');
    const where = require('../compliance/regions').placeBlocked(g.country, ['gmx', 'gmx_auto']);
    if (where) return fail(row, `Not sent: ${where}`);
    // No new copy while an earlier one's stop-loss can't be placed (GX2-4): waiting (past its first few minutes), being
    // placed again after a transaction of it couldn't land (at any age), or given up on that, for a day; in each case
    // only while copying hasn't closed that copy (#260 and #265 reviews).
    const { rows: [unprotected] } = await db.query(
      `SELECT 1 FROM gmx_auto_intents s WHERE s.account_id = $1 AND s.kind = 'stop' AND (
         (s.status = 'queued' AND (s.attempt > 0 OR s.created_at < now() - ($2 || ' milliseconds')::interval))
         OR (s.status = 'sending' AND s.attempt > 0)
         OR (s.status = 'sent' AND s.attempt > 0 AND s.sent_at > now() - ($4 || ' milliseconds')::interval)
         OR (s.status = 'failed' AND s.stop_gave_up_at > now() - ($3 || ' milliseconds')::interval))
       AND NOT EXISTS (SELECT 1 FROM gmx_auto_intents c WHERE c.close_of = s.close_of AND c.kind = 'close' AND (c.status = 'done' OR (c.status = 'failed' AND c.charged IS NOT NULL))) LIMIT 1`,
      [row.account_id, String(STOP_HOLD_MS), String(STOP_GAVE_UP_HOLD_MS), String(STOP_UNRESOLVED_MS + STOP_GAVE_UP_HOLD_MS)]);
    if (unprotected) return fail(row, 'Not sent: an earlier copy\'s stop-loss couldn\'t be placed yet, so no new copy is opened until it is.');
  } else if (age > CLOSE_WAIT_MS && (row.kind === 'close' || (['stop', 'cancel'].includes(row.kind) && g.status !== 'active'))) {
    // A copy's stop-loss keeps trying while its grant is on (it's never given up while the copy is open: once the
    // position is closed, it's failed as not needed); with the key of a grant that ended, a stop-loss or a cancel gives
    // up so the key can be retired (GX2-4; a cancel the signing service refuses, GMX's permission for the key expired,
    // would otherwise keep it for good: #260 review).
    const todo = { stop: 'Set a stop-loss', cancel: 'Cancel the stop-loss', close: 'Close it' }[row.kind];
    return fail(row, `Not ${row.kind === 'stop' ? 'placed' : 'sent'}: it couldn't be sent within ${CLOSE_WAIT_MS / 60000} minutes (${row.error || 'see above'}). ${todo} on the GMX page.`);
  }

  let built;
  try {
    if (row.kind === 'open' && row.source === 'hl_copy') {
      const ok = await hlOpenChecks(row);
      if (ok.result) return ok.result;
      built = await request(row, g);
      const entry = Number(row.leader_entry_px);
      if (entry > 0 && built.m.price) {
        const against = row.is_long ? built.m.price / entry - 1 : 1 - built.m.price / entry;
        if (against * 10000 > env.hlCopyMaxDriftBps) return fail(row, `Not sent: GMX's price has moved ${(against * 100).toFixed(2)}% against you since the trader's entry on Hyperliquid (${entry}), over ${env.hlCopyMaxDriftBps / 100}%.`);
      }
      const short = await fundsShort(row, g, built);
      if (short) return fail(row, short);
    } else if (row.kind === 'open') {
      const { rows: [sig] } = await db.query('SELECT * FROM gmx_copy_signals WHERE id = $1', [row.signal_id]);
      if (!sig || Date.now() - new Date(sig.seen_at).getTime() > STALE_MS) return fail(row, 'Not sent: the trader\'s open was seen too long ago, and the price has moved since.');
      // The trader already closed that position: nothing to copy any more.
      const { rows: [gone] } = await db.query(
        `SELECT 1 FROM gmx_copy_signals WHERE leader = $1 AND kind = 'close' AND market = $2 AND is_long = $3 AND collateral_token = $4 AND id > $5 LIMIT 1`,
        [sig.leader, sig.market, sig.is_long, sig.collateral_token, sig.id]);
      if (gone) return fail(row, 'Not sent: the trader closed that position before it was sent.');
      // And the trader read now, onchain, as a one-tap copy is: a close the feed hasn't recorded yet (or missed) is never
      // copied as an open. Unread, it waits (until the open is too old).
      let held;
      try {
        held = (await chain.positions(sig.leader)).some(p => p.market === sig.market && p.collateral_token === sig.collateral_token && p.is_long === sig.is_long && p.size_usd > 0n);
      } catch (err) {
        return later(row, `Waiting: the trader's positions couldn't be read from GMX's contracts (${String(err.message).slice(0, 100)}).`);
      }
      if (!held) return fail(row, 'Not sent: the trader no longer holds that position.');
      built = await request(row, g);
      const { rows: [still] } = await db.query(`SELECT 1 FROM gmx_copy_follows WHERE id = $1 AND status = 'active' AND automatic`, [row.follow_id]);
      if (!still) return fail(row, 'Not sent: you stopped copying this trader automatically.');
      const { rows: [f] } = await db.query('SELECT max_drift_pct FROM gmx_copy_follows WHERE id = $1', [row.follow_id]);
      const entry = Number(sig?.entry_price);
      if (entry > 0 && built.m.price) {
        const against = row.is_long ? built.m.price / entry - 1 : 1 - built.m.price / entry;
        if (against * 100 > Number(f.max_drift_pct)) return fail(row, `Not sent: the price has moved ${(against * 100).toFixed(2)}% against you since the trader's entry, over your ${Number(f.max_drift_pct)}%.`);
      }
      const short = await fundsShort(row, g, built);
      if (short) return fail(row, short);
    } else if (row.kind === 'close' || row.kind === 'stop') {
      if (row.kind === 'stop' && await copyClosed(row.close_of)) return fail(row, 'Not placed: the copy was already closed.');
      // A close, and a stop-loss too (placed after its copy executes), only of what's left of the copy: never sized on
      // a position the user holds of their own after closing the copy by hand.
      const c = await leftOfCopy(row, g);
      if (c.wait) return later(row, `Waiting: ${c.wait}.`);
      if (c.twin) return fail(row, `Not sent: this copy is already ${c.twin === 'done' ? 'closed' : 'being closed'}.`);
      if (c.none) {
        if (row.kind === 'stop') return fail(row, `Not placed: ${c.none}.`);
        // Final, with what it counted as the copy's kept (so no other copy counts it too), and the stop-loss cancelled.
        await db.tx(async q => {
          await cancelStopOf(c.open, q);
          await q.query(`UPDATE gmx_auto_intents SET status = 'failed', error = $2, charged = $3, finished_at = now() WHERE id = $1 AND status = 'queued'`,
            [row.id, `Nothing to close: ${c.none}.`, JSON.stringify(c.charged)]);
        });
        return { id: row.id, status: 'failed', error: `Nothing to close: ${c.none}.` };
      }
      await db.query('UPDATE gmx_auto_intents SET size_usd = $2, charged = $3 WHERE id = $1', [row.id, c.size, row.kind === 'close' ? JSON.stringify(c.charged) : null]);
      // With the position's last increase it was sized on: the signing service signs it only on that same position.
      built = await request({ ...row, size_usd: c.size, leverage: c.open.leverage, position_increased_at: c.increased_at }, g);
    } else if (row.kind === 'cancel') {
      // GMX cancels a stop-loss itself once the position is closed, and an executed one is gone too: nothing to do then.
      const live = (await chain.orders(g.wallet, { key: row.order_key })).some(o => lower(o.key) === lower(row.order_key));
      if (!live) {
        await db.query(`UPDATE gmx_auto_intents SET status = 'done', error = 'Already gone on GMX.', finished_at = now() WHERE id = $1 AND status = 'queued'`, [row.id]);
        return { id: row.id, status: 'done' };
      }
      built = await request(row, g);
    } else {
      built = await request(row, g);
    }
  } catch (err) {
    if (err instanceof AutoRefused && err.status < 500) return fail(row, `Not sent: ${err.message}`);
    return later(row, `Waiting: ${err.message}`);
  }

  let gas;
  try {
    const call = built.params ? { to: S.SUBACCOUNT_ROUTER, data: signerPolicy().orderCall(g.wallet, signerPolicy().orderParams({ account: g.wallet, receiverFee: env.gmxAutoUiFeeReceiver, market: row.market, isLong: row.is_long, ...built.params }), built.params.fee), value: built.params.fee }
      : { to: S.SUBACCOUNT_ROUTER, data: S.ROUTER.encodeFunctionData('cancelOrder', [row.order_key]), value: 0n };
    gas = await gasFor(g.subaccount, call);
  } catch (err) {
    // GMX's own simulation refused it (or the chain couldn't be read): nothing signed.
    if (row.kind === 'open') return fail(row, `Not sent: GMX would refuse it (${String(err.message).slice(0, 160)}).`);
    return later(row, `Waiting: GMX would refuse it just now (${String(err.message).slice(0, 160)}).`);
  }

  const held = await nonceHeld(row, g, gas.nonce);
  if (held) return later(row, `Waiting: ${held}.`);
  // Claimed before, its answer never came, within SIGNING_MS: that request may still be signing, so the row keeps its
  // claim on the key (a claim older than that was given back above).
  const unsure = row.nonce !== null && row.nonce !== undefined;
  const { rows: [claimed] } = await db.query(`UPDATE gmx_auto_intents SET status = 'sending', nonce = $2, tried_at = clock_timestamp() WHERE id = $1 AND status = 'queued' RETURNING id, tried_at`, [row.id, gas.nonce]);
  if (!claimed) return { id: row.id, status: 'skipped' };
  let signed;
  try {
    // When it was claimed, by the database's clock: the signing service signs it only within a minute of that, so a
    // request still working when its claim is given back (SIGNING_MS on) can't sign (#260 review).
    signed = await signer().gmxSign({ ...built.req, gas, requested_at: new Date(claimed.tried_at).toISOString() });
  } catch (err) {
    if (err.refused && row.kind === 'open') return fail(row, `Not sent: RektBull's signing service refused it: ${err.message}`);
    // A refusal is an answer: nothing was signed for it. With no earlier claim left unanswered, no request for it is
    // still signing either, so its nonce is given back: a stop-loss the signing service keeps refusing never holds the
    // key's other closes, stop-losses and cancels behind it (#260 review). intent_reused names one signed before.
    if (err.refused && err.code !== 'intent_reused' && !unsure) {
      await db.query(`UPDATE gmx_auto_intents SET status = 'queued', nonce = NULL, error = $2, tried_at = now() WHERE id = $1 AND status = 'sending'`, [row.id, `Waiting: ${err.message}`]);
      return { id: row.id, status: 'queued', error: `Waiting: ${err.message}` };
    }
    // No answer: the request may still be signing, from now until SIGNING_MS on.
    if (!err.refused) await db.query('UPDATE gmx_auto_intents SET unanswered_at = now() WHERE id = $1', [row.id]);
    return later(row, `Waiting: ${err.message}`);
  }
  // The signing service sent it already (it keeps what it signs: this service never holds a signed transaction).
  await db.query(`UPDATE gmx_auto_intents SET status = 'sent', tx_hash = $2, sent_at = now(), error = NULL WHERE id = $1`, [row.id, signed.tx_hash]);
  return { id: row.id, status: 'sent', tx_hash: signed.tx_hash };
}

/** Asks the signing service to send a transaction it signed again (as signed); a refusal or failure is only logged. */
async function rebroadcast(subaccount, txHash) {
  try {
    await signer().gmxRebroadcast({ subaccount, tx_hash: txHash });
  } catch (err) {
    logger.warn('gmx auto: not sent again; read back next pass', { tx: txHash, error: err.message });
  }
}

/** The order's key from its transaction's receipt (OrderCreated for the account), or null. */
function createdKey(receipt, wallet) {
  return chain.createdKeys(receipt, wallet)[0] || null;
}
/** Why GMX cancelled an order (its event's reason), or null. */
function reasonOf(log) {
  try {
    const [, , d] = coder.decode(['address', 'string', DATA], log.data);
    const items = d[6][0];
    return (items.find(i => i[0] === 'reason') || [])[1] || null;
  } catch { return null; }
}

/** Reads back a sent row: mined, then (for an open or a close) executed or cancelled by GMX's keepers. */
async function readBack(row) {
  const { rows: [g] } = await db.query('SELECT * FROM gmx_auto_grants WHERE id = $1', [row.grant_id]);
  let receipt;
  let used = null;
  try {
    receipt = await rpc.evmRpc(C.CHAIN, 'eth_getTransactionReceipt', [row.tx_hash]);
    if (!receipt) used = Number(BigInt(await rpc.evmRpc(C.CHAIN, 'eth_getTransactionCount', [g.subaccount, 'latest'])));
  } catch (err) {
    if (row.kind === 'stop') return stopUnknown(row); // its wait to be signed again starts over (#265 review)
    throw err;
  }
  const age = Date.now() - new Date(row.sent_at).getTime();
  if (!receipt) {
    if (used > Number(row.nonce)) {
      // Its nonce is used, and not by it (no receipt): it can never be mined. A stop-loss is signed again only once that's
      // certain (#265 review), so it's never placed twice: takenNonce.
      if (row.kind === 'stop') return takenNonce(row, g);
      if (age > REBROADCAST_MS) return fail(row, 'Not sent: another transaction of the key took its place.');
      return { id: row.id, status: 'sent' };
    }
    // Not mined, and its nonce still free: it can still be mined, so it stays in flight, however old (it ends when it's
    // mined or the key's nonce is taken by another). Sent again as signed, except an open once the grant has ended or
    // its signal is stale: that one is left to land or be replaced, never pushed.
    const pushOpen = row.kind !== 'open' || (g.status === 'active' && Date.now() - new Date(row.created_at).getTime() <= STALE_MS);
    if (age > REBROADCAST_MS && pushOpen) await rebroadcast(g.subaccount, row.tx_hash);
    // A stop-loss's nonce free again on a read after one that showed it used (an endpoint behind), or still unmined after
    // STOP_UNRESOLVED_MS: its wait to be signed again starts over, and once late, the user is told (#265 review).
    if (row.kind === 'stop' && (row.nonce_gone_at || age > STOP_UNRESOLVED_MS)) return stopUnknown(row);
    return { id: row.id, status: 'sent' };
  }
  if (Number(receipt.status) !== 1) return row.kind === 'stop' ? stopAgain(row, 'its transaction was refused onchain', g) : fail(row, 'Not sent: the transaction was refused onchain.');
  const block = Number(BigInt(receipt.blockNumber));
  if (row.mined_block === null || row.mined_block === undefined) await db.query('UPDATE gmx_auto_intents SET mined_block = $2 WHERE id = $1 AND mined_block IS NULL', [row.id, block]);
  if (row.kind === 'cancel') {
    await db.query(`UPDATE gmx_auto_intents SET status = 'done', exec_block = $2, finished_at = now() WHERE id = $1`, [row.id, block]);
    return { id: row.id, status: 'done' };
  }
  const key = row.order_key || createdKey(receipt, g.wallet);
  if (!key) return fail(row, 'Not placed: GMX logged no order for it.');
  if (row.kind === 'stop') return placedStop(row, key, block, row.tx_hash); // resting: placed is done; its key in the same write
  if (!row.order_key) await db.query('UPDATE gmx_auto_intents SET order_key = $2 WHERE id = $1', [row.id, key]);
  const logs = await rpc.evmRpc(C.CHAIN, 'eth_getLogs', [{ address: C.ADDRESSES.eventEmitter, fromBlock: ethers.toQuantity(block), toBlock: 'latest', topics: [EVENT_LOG2, [EV.executed, EV.cancelled], key] }]);
  const done = (logs || []).find(l => l.topics[1] === EV.executed);
  const cancelled = (logs || []).find(l => l.topics[1] === EV.cancelled);
  if (done) {
    const execBlock = Number(BigInt(done.blockNumber));
    // Done and what follows from it (the copy's stop-loss, or the cancel of it) in one transaction: never one without the other.
    await db.tx(async c => {
      const { rows: [r] } = await c.query(
        `UPDATE gmx_auto_intents SET status = 'done', filled_usd = size_usd, exec_block = $2, finished_at = now() WHERE id = $1 AND status = 'sent' RETURNING *`, [row.id, execBlock]);
      if (r) await afterDone(r, c);
    });
    return { id: row.id, status: 'done' };
  }
  if (cancelled) return fail(row, `GMX cancelled it${reasonOf(cancelled) ? ` (${reasonOf(cancelled)})` : ''}: nothing changed.`, 'cancelled');
  // Not executed for a long while: still in flight as long as GMX holds the order (its keepers can still execute it).
  if (age > EXECUTION_WAIT_MS && !(await chain.orders(g.wallet, { key })).some(o => lower(o.key) === key)) {
    return fail(row, 'GMX neither executed nor cancelled it, and no longer holds it: see it on the GMX page.');
  }
  return { id: row.id, status: 'sent' };
}

/**
 * A stop-loss whose nonce is used with no receipt for it: which transaction used it is established before it's signed
 * again, so it's never placed twice (#265 review). Its receipt is read again (mined after the first read: read back as
 * such next pass). Then GMX's own orders for the account: a stop-loss there of the key's own (the automatic fee receiver,
 * this market, USDC and side) that no row tracks is this one's, landed: recorded as placed. With another stop-loss of the
 * account there whose order isn't known (still being read back, or mined with no order logged, failed so though GMX may
 * hold it), or more than one such order, or GMX unread, which is whose can't be told: it waits (it's never adopted wrong). With none,
 * it's signed again only once that has held NEVER_MINED_MS (nonce_gone_at: a node behind would show its receipt by then).
 */
/**
 * A stop-loss placed: done, with its order's key, in one write; if its copy closed meanwhile (the close found the
 * stop-loss still being placed, so it had nothing to cancel), its cancel is queued in that same write: never a stop-loss
 * left on what the user holds of their own.
 */
async function placedStop(row, key, block, tx) {
  await db.tx(async c => {
    const { rows: [r] } = await c.query(
      `UPDATE gmx_auto_intents SET status = 'done', order_key = $2, order_tx = $4, exec_block = COALESCE($3, exec_block), nonce_gone_at = NULL, finished_at = now(),
         error = CASE WHEN error LIKE 'Not known yet:%' THEN NULL ELSE error END WHERE id = $1 AND status = 'sent' RETURNING *`,
      [row.id, lower(key), block ?? null, lower(tx)]);
    if (r && await copyClosed(r.close_of, c)) await cancelStopOf({ id: r.close_of }, c);
  });
  return { id: row.id, status: 'done' };
}

/**
 * A sent stop-loss whose transaction couldn't be told mined or not this pass (the chain couldn't be read, or a read was
 * behind another): its wait to be signed again (nonce_gone_at) starts over, so it's only signed again after
 * NEVER_MINED_MS of reads that all agree. It's never forgotten while its transaction could still land: once
 * STOP_UNRESOLVED_MS has passed since it was sent, the user is told so, and it's still read back (#265 review).
 */
async function stopUnknown(row) {
  const late = Date.now() - new Date(row.sent_at).getTime() > STOP_UNRESOLVED_MS;
  const note = `Not known yet: whether its stop-loss is placed hasn't been told from GMX within ${STOP_UNRESOLVED_MS / 60000} minutes of sending it (its transaction isn't seen mined, or GMX's chain couldn't be read). RektBull keeps reading it back. Check the GMX page: if it shows no automatic stop-loss for this position, set one.`;
  await db.query(`UPDATE gmx_auto_intents SET nonce_gone_at = NULL, error = CASE WHEN $2 THEN $3 ELSE error END WHERE id = $1 AND status = 'sent'`, [row.id, late, note]);
  return { id: row.id, status: 'sent' };
}

async function takenNonce(row, g) {
  const sent = { id: row.id, status: 'sent' };
  // Not resolved by this pass (a read failed or was behind, or whose order it is can't be told): the wait before it's
  // signed again starts over, so it's only ever signed again after NEVER_MINED_MS of reads that all say the same. And it
  // never holds copies up for good: STOP_UNRESOLVED_MS after it was sent, the user is told (#265 review).
  const unsure = async () => {
    await db.query('UPDATE gmx_auto_intents SET nonce_gone_at = NULL WHERE id = $1 AND status = \'sent\'', [row.id]);
    if (Date.now() - new Date(row.sent_at).getTime() <= STOP_UNRESOLVED_MS) return sent;
    // Its nonce is taken, so it can't land later: given up, still owning any stop-loss GMX holds it might have placed.
    return fail(row, `Not known: whether its stop-loss was placed couldn't be told from GMX within ${STOP_UNRESOLVED_MS / 60000} minutes, so RektBull doesn't track or cancel it. Check the GMX page: if it shows no automatic stop-loss for this position, set one; if it does, cancel it yourself when you close. No new copy is opened for ${STOP_GAVE_UP_HOLD_MS / 3600000} hours, unless copying closes this one first.`, 'failed', { gaveUp: true, unresolved: true });
  };
  // Its own transaction was seen mined before (a write after that read was interrupted): never signed again. With its
  // order's key, it's placed; without, it waits for the receipt (#265 review).
  if (row.order_key) return placedStop(row, row.order_key, row.mined_block, row.tx_hash);
  if (row.mined_block !== null && row.mined_block !== undefined) return unsure();
  let held; let at;
  try {
    if (await rpc.evmRpc(C.CHAIN, 'eth_getTransactionReceipt', [row.tx_hash])) return sent;
    // GMX's orders as of one block whose count already shows the nonce used: an order the transaction that used it made
    // is among them (or GMX has since executed or cancelled it), whichever endpoint answers (#265 review).
    at = Number(BigInt(await rpc.evmRpc(C.CHAIN, 'eth_blockNumber', [])));
    const used = Number(BigInt(await rpc.evmRpc(C.CHAIN, 'eth_getTransactionCount', [g.subaccount, ethers.toQuantity(at)])));
    if (!(used > Number(row.nonce))) return unsure();
    held = await chain.orders(g.wallet, { block: at });
  } catch { return unsure(); }
  // Any stop-loss of that position GMX holds that GMX last changed since this row was made (one it placed is no older),
  // whatever receiver it names (one set before a change of GMX_AUTO_UI_FEE_RECEIVER is still the key's, and one naming
  // what's now also the manual receiver too): which of them, if any, is this one's is told only by who created it, below
  // (#265 review 7, review 10).
  const since = Math.floor(new Date(row.created_at).getTime() / 1000) - 60;
  const mine = held.filter(o => o.order_type === C.ORDER_TYPE.StopLossDecrease && o.market === lower(row.market) && o.is_long === row.is_long
    && o.collateral_token === lower(C.ADDRESSES.usdc) && !(Number(o.updated_at) < since));
  if (mine.length) {
    const { rows: known } = await db.query(
      `SELECT lower(order_key) AS k FROM gmx_auto_intents WHERE order_key IS NOT NULL AND account_id = $1 AND kind IN ('stop', 'cancel')`, [row.account_id]);
    const lost = mine.filter(o => !known.some(x => x.k === lower(o.key)));
    if (lost.length) {
      // Any other stop-loss of the account there whose order isn't known could own it: one being signed or sent (the
      // signing service sends before the trade service records it), one still being read back, one mined that GMX
      // logged no order for (failed so, though GMX may hold it after all), or one given up on unresolved, for as long as
      // it's so: its ownership doesn't end with its day's hold on new copies (#265 review).
      const { rows: [other] } = await db.query(
        `SELECT 1 FROM gmx_auto_intents WHERE account_id = $1 AND kind = 'stop' AND id <> $2 AND market = $3 AND is_long = $4 AND order_key IS NULL
           AND (status IN ('sending', 'sent') OR (status = 'queued' AND nonce IS NOT NULL)
             OR (status = 'failed' AND (mined_block IS NOT NULL OR stop_unresolved))) LIMIT 1`,
        [row.account_id, row.id, row.market, row.is_long]);
      // Only an order the transaction that took this one's nonce created, signed by the key: one the user placed
      // themselves naming the automatic receiver (on another site) is never taken as the copy's (#265 review 5). Each
      // one is looked up: the one this nonce created is this one's, whatever else GMX holds (#265 review 7).
      // Arbitrum makes at most four blocks a second: this reaches back past when the row was made, so before its first
      // signing (a later send moves sent_at, not the block that may hold its order) (#265 review 6).
      const back = Math.ceil((Date.now() - new Date(row.created_at).getTime()) / 250) + 240;
      const found = [];
      for (const o of lost) {
        let by;
        try { by = await chain.createdBy(g.wallet, o.key, { fromBlock: Math.max(0, at - back), toBlock: at }); } catch { return unsure(); }
        // With the block its creation log is in: read back against its copy from there, with no receipt needed (#265 review 12).
        if (by && by.from === lower(g.subaccount) && by.nonce === Number(row.nonce)) return placedStop(row, o.key, by.block, by.tx_hash);
        found.push(by);
      }
      // Another copy's that could own one (can't tell which), or one whose creation log isn't found (no proof it isn't
      // this one's: never signed again on that, only on proof another made each, #265 review 6).
      if (other || found.some(by => !by)) return unsure();
    }
  }
  const { rows: [r] } = await db.query(
    `UPDATE gmx_auto_intents SET nonce_gone_at = COALESCE(nonce_gone_at, now()) WHERE id = $1 RETURNING nonce_gone_at < now() - ($2 || ' milliseconds')::interval AS long`,
    [row.id, String(NEVER_MINED_MS)]);
  return r?.long ? stopAgain(row, 'another transaction of the key took its place', g) : sent;
}

/**
 * A copy's stop-loss whose transaction can never place it (refused onchain, or its nonce taken by another: neither
 * created an order, so there's never a second one): queued again to be built and signed afresh, as its next attempt's
 * intent, while the copy is open (#260 review). After STOP_ATTEMPTS, the user is told to set one.
 */
async function stopAgain(row, why, g) {
  if (await copyClosed(row.close_of)) return fail(row, 'Not placed: the copy was already closed.');
  if (Number(row.attempt) >= STOP_ATTEMPTS) {
    // Given up with its day's hold on new copies only while there's still something of the copy to protect: closed
    // meanwhile (by the user, or GMX), it fails without the hold; a read that fails or waits leaves it for the next pass
    // (#265 review 7).
    let left;
    try { left = await leftOfCopy(row, g); } catch { return { id: row.id, status: 'sent' }; }
    if (left.none) return fail(row, `Not placed: ${why}, ${STOP_ATTEMPTS + 1} times, and nothing of the copy is left to protect (${left.none}).`);
    if (!left.size) return { id: row.id, status: 'sent' };
    return fail(row, `Not placed: ${why}, ${STOP_ATTEMPTS + 1} times. Set a stop-loss on the GMX page: no new copy is opened for ${STOP_GAVE_UP_HOLD_MS / 3600000} hours, unless copying closes this one first (when the trader closes, or you stop copying with a close).`, 'failed', { gaveUp: true });
  }
  const error = `Waiting: placed again, as ${why}.`;
  const { rows: [r] } = await db.query(
    `UPDATE gmx_auto_intents SET status = 'queued', attempt = attempt + 1, nonce = NULL, tx_hash = NULL, order_key = NULL, order_tx = NULL, mined_block = NULL,
       sent_at = NULL, unanswered_at = NULL, nonce_gone_at = NULL, error = $2, tried_at = now() WHERE id = $1 AND status = 'sent' RETURNING id`, [row.id, error]);
  return r ? { id: row.id, status: 'queued', error } : { id: row.id, status: 'skipped' };
}

/** After an open executes, its stop-loss is queued; after a close, the copy's stop-loss is cancelled. */
async function afterDone(r, q = db) {
  if (r.kind === 'open' && Number(r.stop_loss_pct) > 0) {
    await q.query(
      `INSERT INTO gmx_auto_intents (id, account_id, grant_id, market, is_long, kind, size_usd, stop_loss_pct, source, follow_id, hl_follow_id, hl_coin, close_of)
       VALUES ($1, $2, $3, $4, $5, 'stop', $6, $7, $8, $9, $10, $11, $12) ON CONFLICT DO NOTHING`,
      [crypto.randomUUID(), r.account_id, r.grant_id, r.market, r.is_long, r.filled_usd, r.stop_loss_pct, r.source, r.follow_id, r.hl_follow_id, r.hl_coin, r.id]);
  }
  if (r.kind === 'open' && r.source === 'hl_copy' && Number(r.filled_usd) > 0) {
    // The Hyperliquid trader closed (or the user stopped copying with a close) while this was on its way: closed now.
    const { rows: [t] } = await q.query(`SELECT id FROM hl_copy_trades WHERE gmx_open_intent = $1 AND status = 'open' AND close_wanted_at IS NOT NULL FOR UPDATE`, [r.id]);
    if (t) {
      const { rows: [c] } = await q.query(
        `INSERT INTO gmx_auto_intents (id, account_id, grant_id, market, is_long, kind, size_usd, source, hl_follow_id, hl_coin, close_of)
         VALUES ($1, $2, $3, $4, $5, 'close', $6, 'hl_copy', $7, $8, $9) RETURNING id`,
        [crypto.randomUUID(), r.account_id, r.grant_id, r.market, r.is_long, r.filled_usd, r.hl_follow_id, r.hl_coin, r.id]);
      await q.query(`UPDATE hl_copy_trades SET status = 'closed', gmx_close_intent = $2, reason = 'Closed as soon as it executed: the trader had closed.', closed_at = now() WHERE id = $1`, [t.id, c.id]);
    }
  }
  if (r.kind === 'close') {
    const { rows: [open] } = await q.query('SELECT * FROM gmx_auto_intents WHERE id = $1', [r.close_of]);
    if (open) await cancelStopOf(open, q);
  }
}
/**
 * A placed stop-loss, read back against its copy once (#265 review 11): GMX cancels a stop-loss when its position closes,
 * but not one mined after the user closed the position by hand and opened it again (the signing service's check of the
 * position is at signing). Nothing of the copy left (or the copy closed): its cancel is queued. A read at the stop-loss's
 * own block at least that can't tell leaves it for the next pass.
 */
async function checkPlaced(row) {
  const done = () => db.query('UPDATE gmx_auto_intents SET position_checked_at = now() WHERE id = $1', [row.id]);
  if (await copyClosed(row.close_of)) { await done(); return { id: row.id, status: 'checked' }; }
  const { rows: [g] } = await db.query('SELECT * FROM gmx_auto_grants WHERE id = $1', [row.grant_id]);
  let block = row.exec_block;
  if (block === null || block === undefined) {
    const receipt = row.order_tx && await rpc.evmRpc(C.CHAIN, 'eth_getTransactionReceipt', [row.order_tx]);
    if (!receipt?.blockNumber) return { id: row.id, status: 'unchecked' };
    block = Number(BigInt(receipt.blockNumber));
  }
  const c = await leftOfCopy(row, g, { atLeast: Number(block) });
  if (c.wait) return { id: row.id, status: 'unchecked', why: c.wait };
  if (c.none || c.twin === 'done') {
    // What it counted as the copy's kept with the cancel, in one write, so no other copy counts that cut too and cancels
    // its own stop-loss with copied exposure still open (#265 review 12).
    await db.tx(async q => {
      await cancelStopOf({ id: row.close_of }, q);
      await q.query('UPDATE gmx_auto_intents SET position_checked_at = now(), charged = $2 WHERE id = $1', [row.id, JSON.stringify(c.charged || [])]);
    });
    return { id: row.id, status: 'cancelling', why: c.none };
  }
  await done();
  return { id: row.id, status: 'checked' };
}
/** Whether a copy is closed: its close executed, or found nothing of the copy left to close. */
async function copyClosed(openId, q = db) {
  const { rows: [r] } = await q.query(
    `SELECT 1 FROM gmx_auto_intents WHERE close_of = $1 AND kind = 'close' AND (status = 'done' OR (status = 'failed' AND charged IS NOT NULL)) LIMIT 1`, [openId]);
  return !!r;
}
async function cancelStopOf(open, q = db) {
  const { rows: stops } = await q.query(`SELECT * FROM gmx_auto_intents WHERE close_of = $1 AND kind = 'stop' AND status = 'done' AND order_key IS NOT NULL`, [open.id]);
  for (const s of stops) {
    await q.query(
      `INSERT INTO gmx_auto_intents (id, account_id, grant_id, market, is_long, kind, size_usd, source, follow_id, hl_follow_id, hl_coin, close_of, order_key, order_tx)
       VALUES ($1, $2, $3, $4, $5, 'cancel', $6, $7, $8, $9, $10, $11, $12, $13) ON CONFLICT DO NOTHING`,
      [crypto.randomUUID(), s.account_id, s.grant_id, s.market, s.is_long, s.size_usd, s.source, s.follow_id, s.hl_follow_id, s.hl_coin, s.id, s.order_key, s.order_tx]);
  }
}

/* ── ending grants ── */

/**
 * Grants that ended (stopped, expired, replaced, never approved): once nothing of theirs is still being sent, the key's
 * leftover ETH goes back to the user's wallet (signed by the signing service, only ever to that wallet), then the key is
 * shredded.
 */
async function cleanup() {
  await db.query(`UPDATE gmx_auto_grants SET status = 'ended', end_reason = 'expired', ended_at = now() WHERE status = 'active' AND valid_until < now()`);
  await db.query(`UPDATE gmx_auto_grants SET status = 'ended', end_reason = 'never approved', ended_at = now() WHERE status = 'pending' AND created_at < now() - ($1 || ' milliseconds')::interval`, [String(PENDING_MS)]);
  // In flight: being signed, mined and awaiting GMX's keepers, or sent not long ago. One sent long ago and never mined
  // doesn't hold the key up: the sweep, at the key's next nonce, either lands after it or takes its place. Also held up
  // by a row claimed before and back in the queue (it may be signed already: GX2-1), and by a stop-loss or the cancel of
  // one still to be sent with this key (GX2-3), for as long as those keep trying.
  const { rows } = await db.query(
    `SELECT g.* FROM gmx_auto_grants g WHERE g.status = 'ended' AND g.shredded_at IS NULL AND g.sweep_error IS NULL
       AND NOT EXISTS (SELECT 1 FROM gmx_auto_intents i WHERE i.grant_id = g.id
                         AND (i.status = 'sending' OR (i.status = 'sent' AND (i.mined_block IS NOT NULL OR i.sent_at > now() - ($1 || ' milliseconds')::interval))
                              OR (i.status = 'queued' AND (i.nonce IS NOT NULL OR (i.kind IN ('stop', 'cancel') AND i.created_at > now() - ($2 || ' milliseconds')::interval)))))
     ORDER BY g.retire_tried_at NULLS FIRST, g.ended_at LIMIT 10`, [String(NEVER_MINED_MS), String(CLOSE_WAIT_MS)]);
  for (const g of rows) {
    try {
      // The least recently tried first: one that keeps failing (a node that won't answer for it) never holds others up.
      await db.query('UPDATE gmx_auto_grants SET retire_tried_at = now() WHERE id = $1', [g.id]);
      if (!g.subaccount) { await shred(g); continue; }
      if (g.sweep_tx && !g.swept_at) {
        const rc = await rpc.evmRpc(C.CHAIN, 'eth_getTransactionReceipt', [g.sweep_tx]);
        if (rc && Number(rc.status) !== 1) {
          // Refused onchain: the key is kept (it still holds the ETH) and the owner told; never tried again by itself.
          await db.query('UPDATE gmx_auto_grants SET sweep_error = $2 WHERE id = $1', [g.id, `The sweep ${g.sweep_tx} was refused onchain.`]);
          logger.error('gmx auto: an ended key\'s sweep was refused onchain; the key is kept for the owner to look at', { grant: g.id, tx: g.sweep_tx });
          continue;
        }
        if (!rc) {
          const used = Number(BigInt(await rpc.evmRpc(C.CHAIN, 'eth_getTransactionCount', [g.subaccount, 'latest'])));
          const age = Date.now() - new Date(g.sweep_sent_at).getTime();
          // Its nonce taken by another of the key's transactions, or long unmined: a new sweep, at the key's next nonce
          // (only ever to the same wallet, so whichever lands, the other can only fail).
          if (used > Number(g.sweep_nonce) || age > NEVER_MINED_MS) {
            await db.query('UPDATE gmx_auto_grants SET sweep_tx = NULL, sweep_nonce = NULL, sweep_sent_at = NULL WHERE id = $1 AND sweep_tx = $2', [g.id, g.sweep_tx]);
          } else if (age > REBROADCAST_MS) {
            await rebroadcast(g.subaccount, g.sweep_tx); // the next pass reads it again
          }
          continue;
        }
        // Mined. What's left is read at its block (nothing else of the key's is in flight): a sweep pays less than its
        // fee cap, so a residue over a sweep's cost is swept too, in the next pass.
        const balance = BigInt(await rpc.evmRpc(C.CHAIN, 'eth_getBalance', [g.subaccount, rc.blockNumber]));
        await db.query('UPDATE gmx_auto_grants SET swept_at = now(), sweep_tx = NULL, sweep_nonce = NULL, sweep_sent_at = NULL WHERE id = $1 AND sweep_tx = $2', [g.id, g.sweep_tx]);
        if (balance > DUST_WEI) continue;
        await shred(g);
        continue;
      }
      if (!g.sweep_tx && !g.terms_issued_at) {
        // No terms were ever signed, so the signing service can't send the key's ETH anywhere. A key holding some (an
        // approval sent without them) is kept for the owner, never shredded with the user's ETH on it (GX2-8).
        const balance = BigInt(await rpc.evmRpc(C.CHAIN, 'eth_getBalance', [g.subaccount, 'latest']));
        if (balance > DUST_WEI) {
          await db.query('UPDATE gmx_auto_grants SET sweep_error = $2 WHERE id = $1', [g.id, `The key holds ${eth(balance)} ETH, but no terms were signed for it, so it can't be sent back: kept for the owner.`]);
          logger.error('gmx auto: an ended key holds ETH but has no signed terms, so it can\'t be swept; kept for the owner to look at', { grant: g.id, wei: balance.toString() });
          continue;
        }
      }
      if (!g.sweep_tx && g.terms_issued_at) {
        const balance = BigInt(await rpc.evmRpc(C.CHAIN, 'eth_getBalance', [g.subaccount, 'latest']));
        // Nothing worth sending back: shredded without asking the chain for a transfer's gas, which a key with nothing
        // to pay it can't be estimated for.
        if (balance <= DUST_WEI) { await shred(g); continue; }
        // Arbitrum's gas for a transfer is more than 21,000 (it carries the L1 data cost): GMX's chain is asked.
        const gas = await gasFor(g.subaccount, { to: g.wallet, data: '0x', value: 1n });
        // Anything of the key's still unmined (a stuck open) is replaced by the sweep, at its nonce and the fee cap: the
        // grant's end never waits behind it, and it can't land after.
        const mined = Number(BigInt(await rpc.evmRpc(C.CHAIN, 'eth_getTransactionCount', [g.subaccount, 'latest'])));
        const stuck = mined < gas.nonce;
        if (stuck) Object.assign(gas, { nonce: mined, max_fee_per_gas: env.gmxAutoMaxGasPriceWei.toString(), max_priority_fee_per_gas: '1' });
        const cost = BigInt(gas.gas_limit) * BigInt(gas.max_fee_per_gas);
        if (stuck && balance <= cost + DUST_WEI) {
          // Too little ETH to replace what's stuck at the fee cap: the key is kept (it still holds the user's ETH), and
          // tried again each pass, until what's stuck lands or drops and the sweep needs only today's fee.
          logger.warn('gmx auto: an ended key can\'t pay to replace its stuck transaction yet; kept, tried again next pass', { grant: g.id, nonce: mined });
          continue;
        }
        if (balance > cost + DUST_WEI) {
          const signed = await signer().gmxSign({ kind: 'sweep', account: g.wallet, subaccount: g.subaccount, key_id: g.key_id, terms_issued_at: Number(g.terms_issued_at), purpose: 'sweep', gas, sweep: { value: (balance - cost).toString() } });
          // Sent by the signing service; its hash kept here, so it's asked to send it again (as signed) until it's mined.
          await db.query('UPDATE gmx_auto_grants SET sweep_tx = $2, sweep_nonce = $3, sweep_sent_at = now() WHERE id = $1', [g.id, signed.tx_hash, gas.nonce]);
          continue; // shredded once it's mined
        }
      }
      await shred(g);
    } catch (err) {
      logger.warn('gmx auto: an ended grant\'s key wasn\'t retired yet; tried again next pass', { grant: g.id, error: err.message });
    }
  }
}
async function shred(g) {
  await signer().gmxShredKey({ key_id: g.key_id, account_id: String(g.account_id), reason: g.end_reason || 'ended' });
  await db.query('UPDATE gmx_auto_grants SET shredded_at = now() WHERE id = $1', [g.id]);
}

/* ── the pass ── */

/** One pass in the trade service: read back what was sent, send what's queued, retire ended grants. One at a time. */
async function tick() {
  if (!env.databaseUrl || !env.gmxEnabled) return [];
  const client = await db.getPool().connect();
  const out = [];
  try {
    const { rows: [l] } = await client.query('SELECT pg_try_advisory_lock($1) AS ok', [LOCK_ID]);
    if (!l.ok) return [];
    try {
      // The least recently read first, so rows still waiting on the chain don't keep newer ones from being read.
      const { rows: sent } = await db.query(
        `UPDATE gmx_auto_intents SET read_at = now() WHERE id IN (SELECT id FROM gmx_auto_intents WHERE status = 'sent' ORDER BY read_at NULLS FIRST, sent_at LIMIT 50) RETURNING *`);
      for (const r of sent) out.push(await readBack(r).catch(err => ({ id: r.id, error: err.message })));
      // Placed stop-losses not yet read back against their copies (#265 review 11), the least recently tried first.
      const { rows: placed } = await db.query(
        `UPDATE gmx_auto_intents SET read_at = now() WHERE id IN (SELECT id FROM gmx_auto_intents WHERE kind = 'stop' AND status = 'done' AND order_key IS NOT NULL
           AND position_checked_at IS NULL ORDER BY read_at NULLS FIRST, finished_at LIMIT 20) RETURNING *`);
      for (const r of placed) out.push(await withAccount(r.account_id, () => checkPlaced(r)).catch(err => ({ id: r.id, error: err.message })));
      // A row left 'sending' (the service stopped between claiming it and recording what was signed): the signing service
      // is asked what it signed for it (signed and sent already, it's read back as sent); when it signed nothing, it's
      // failed, never signed afresh.
      const { rows: stuck } = await db.query(
        `SELECT i.*, g.subaccount FROM gmx_auto_intents i JOIN gmx_auto_grants g ON g.id = i.grant_id
          WHERE i.status = 'sending' AND i.tried_at < now() - interval '5 minutes' LIMIT 20`);
      for (const r of stuck) {
        try {
          if (r.subaccount && await recover(r, r)) continue;
          // A stop-loss is still needed (its copy may be open): queued again under the same intent, which the signing
          // service signed nothing for, to be built and signed afresh, with its give-up and hold as any other's
          // (#265 review 7). Anything else is failed, never signed afresh.
          if (r.kind === 'stop') {
            await db.query(`UPDATE gmx_auto_intents SET status = 'queued', unanswered_at = NULL, tried_at = now(), error = 'Waiting: the trade service stopped while it was being signed; placed again.' WHERE id = $1 AND status = 'sending'`, [r.id]);
            continue;
          }
          await db.query(`UPDATE gmx_auto_intents SET status = 'failed', error = 'Not sent: the trade service stopped while it was being signed.', charged = NULL, finished_at = now()
                          WHERE id = $1 AND status = 'sending'`, [r.id]);
        } catch (err) {
          logger.warn('gmx auto: what was signed for a row left sending couldn\'t be read; asked again next pass', { id: r.id, error: err.message });
        }
      }
      // Off for its fee receivers (unset, or the same as the user's own): no new order is sent, but queued cancels of
      // the copies' own stop-losses still are (the signing service checks them without the receivers), so a copy closed
      // meanwhile never leaves its stop-loss resting on the user's position (#265 review 9).
      const off = whyOff();
      if (!off || env.gmxAutoEnabled) {
        const { rows: queued } = await db.query(
          `SELECT * FROM gmx_auto_intents WHERE status = 'queued' AND (tried_at IS NULL OR tried_at < now() - interval '15 seconds') ${off ? "AND kind = 'cancel'" : ''}
            ORDER BY tried_at NULLS FIRST, created_at LIMIT 20`);
        for (const r of queued) out.push(await withAccount(r.account_id, () => execute(r)).catch(err => ({ id: r.id, error: err.message })));
      }
      await cleanup();
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]);
    }
  } finally {
    client.release();
  }
  return out;
}
const withAccount = (accountId, fn) => db.tx(async c => {
  await c.query('SELECT pg_advisory_xact_lock($1, $2)', [ACCOUNT_LOCK_ID, Number(accountId)]);
  return fn();
});

/** The account's grant and recent automatic orders, for the GMX page. place: where the user is now. */
async function overview(account, { place } = {}) {
  if (place !== undefined) await db.query(`UPDATE gmx_auto_grants SET country = $2, seen_at = now() WHERE account_id = $1 AND status = 'active'`, [account.id, place]);
  const g = await liveGrant(account.id);
  const { rows } = await db.query(
    `SELECT id, kind, market, is_long, size_usd, source, hl_coin, status, error, tx_hash, order_key, created_at, finished_at FROM gmx_auto_intents WHERE account_id = $1 ORDER BY created_at DESC LIMIT 30`, [account.id]);
  return {
    status: status(), grant: present(g), remove: g?.subaccount ? removal(g) : null, funds: g ? await funds(g.wallet) : null,
    orders: rows.map(r => ({ ...r, size_usd: Number(r.size_usd), side: r.is_long ? 'long' : 'short' })),
  };
}

/** What the wallet holds and approved to GMX's Router, read now: USDC (collateral) and WETH (the key's top-ups). */
async function funds(wallet) {
  try {
    const [w, x] = await Promise.all([chain.wallet(wallet), chain.weth(wallet)]);
    return { usdc: Number(w.usdc) / 1e6, usdc_approved: Number(w.allowance) / 1e6, weth: eth(x.balance), weth_approved: eth(x.allowance), eth: eth(w.eth) };
  } catch (err) {
    return { error: `Your wallet's USDC and WETH couldn't be read from Arbitrum just now (${err.message}).` };
  }
}

const MAX_USDC_APPROVAL = 10_000_000;
const MAX_WETH_APPROVAL = 1;
/**
 * The approvals the user's wallet sends to GMX's Router for automatic trading, for exactly the amounts they choose
 * (never unlimited): USDC, the copies' collateral; WETH, what GMX tops the key up from. An amount left out isn't changed;
 * 0 takes that approval away. Nothing here is sent: the page's wallet sends it.
 */
function allowances(account, body = {}) {
  const calls = [];
  const amount = (k, max) => {
    const v = body[k];
    if (v === undefined || v === null || v === '') return null;
    const n = Number(v);
    if (!(Number.isFinite(n) && n >= 0 && n <= max)) no(`${k} must be 0 to ${max.toLocaleString('en-US')}.`, 400, 'bad_request');
    return n;
  };
  const usdc = amount('usdc', MAX_USDC_APPROVAL);
  const weth = amount('weth', MAX_WETH_APPROVAL);
  // 6 decimals, cut rather than rounded, so an approval is never for more than was asked (#259 review).
  // Cut to 6 decimals from the number's own digits: toFixed would round first (0.0050009999999 → 0.005001).
  const six = n => { const s = /e/i.test(String(n)) ? n.toFixed(20) : String(n); return s.includes('.') ? s.slice(0, s.indexOf('.') + 7) : s; };
  if (usdc === null && weth === null) no('Say how much USDC, WETH or both to approve to GMX\'s Router.', 400, 'bad_request');
  if (usdc !== null) {
    calls.push({ to: C.ADDRESSES.usdc, data: C.ERC20.encodeFunctionData('approve', [C.ADDRESSES.router, ethers.parseUnits(six(usdc), 6)]), value: '0x0',
      label: usdc ? `Let GMX's Router move up to ${usdc} USDC from your wallet, for your automatic copies' collateral` : 'Take away GMX\'s Router\'s USDC approval' });
  }
  if (weth !== null) {
    calls.push({ to: C.ADDRESSES.weth, data: C.ERC20.encodeFunctionData('approve', [C.ADDRESSES.router, ethers.parseUnits(six(weth), 18)]), value: '0x0',
      label: weth ? `Let GMX's Router move up to ${weth} WETH from your wallet, for topping the key's gas up` : 'Take away GMX\'s Router\'s WETH approval' });
  }
  return { chain_id: C.CHAIN_HEX, atomic: false, calls, wallet: account.wallet };
}

module.exports = {
  status, whyOff, prepare, signTerms, activate, stop, overview, funds, allowances, queueSignals, queueRecent, queueHl, liveGrant, tick, execute, readBack, cleanup, end,
  approval, AutoRefused, _internals: { checkLimits, createdKey, reasonOf, reducedSince, leftOfCopy, positionDecrease, EVENT_LOG1, EVENT_LOG2, EV, pad32, DATA },
};
