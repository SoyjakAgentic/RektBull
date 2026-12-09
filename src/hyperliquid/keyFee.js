/**
 * The agent-key fee: what each Hyperliquid automatic-trading approval costs (HL_AGENT_KEY_FEE_USD, $30 by default),
 * from Safety Pro AI credits (this period's allowance first, then a top-up), charged once, when the approval is made.
 * Only Hyperliquid has it: it pays for the approval's own agent key (docs/HYPERLIQUID.md, "The agent keys").
 *
 * - Checked before a key is made, and held before the approval goes to Hyperliquid (hold(): taken from the credits, in
 *   its own transaction, so nothing else can spend them meanwhile): without enough AI credits, nothing is sent.
 * - Kept with the grant, in the transaction that records it (settle()), once Hyperliquid accepted the approval. Given
 *   back (release()) if the approval or the grant doesn't go through, and by the trade service's pass (releaseStale())
 *   for one held by a service that stopped meanwhile: an approval that doesn't go through is never charged.
 * - Charged at the price the page showed: an approval sent from a page showing another price (or none) is refused.
 * - Each approval lasts at most 30 days and has its own key, so a new approval (renewing, or changing the limits) is
 *   charged again. It isn't refunded when the approval ends early: the key was made and is kept for it.
 */
const db = require('../config/db');
const env = require('../config/env');
const passes = require('../payments/passes');
const aiAllowance = require('../payments/aiAllowance');
const aiTopups = require('../payments/aiTopups');
const logger = require('../config/logger');

const usd = () => env.hlAgentKeyFeeUsd;

const WHY = 'It pays for the key that signs your automatic orders. RektBull makes that key for your account alone, inside '
  + 'a hardware security module (Google Cloud KMS), uses it for this approval only, never shares or reuses it, checks every '
  + 'signature it makes against Google\'s audit log each day, and destroys it afterwards. Each key costs RektBull money '
  + 'for as long as it exists, so each approval is charged. Only Hyperliquid automatic trading has this fee.';

/** What the page shows before the user approves. */
function terms() {
  const fee = usd();
  if (!(fee > 0)) return null;
  return {
    usd: fee,
    paid_with: 'Safety Pro AI credits (this period\'s allowance first, then a top-up)',
    when: 'Once, when you turn automatic trading on (each approval lasts up to 30 days; a new approval is charged again).',
    refund: 'Not refunded if you stop early: the key was made and is kept for that approval.',
    why: WHY,
  };
}

class KeyFeeRefused extends Error {
  constructor(message, status = 402, code = 'no_ai_credits') { super(message); this.status = status; this.code = code; }
}

/**
 * The AI credits an account can pay with now: { pass, period, allowance_usd, topup_usd, total_usd }. `period` is the
 * allowance period read, so a hold takes from (and gives back to) that same one even across its 30-day rollover.
 */
async function credits(accountId, c = db) {
  const pass = await passes.covering(accountId, 'token_report', c);
  if (!pass?.ai_allowance) return { pass: false, period: null, allowance_usd: 0, topup_usd: 0, total_usd: 0 };
  const period = aiAllowance.period(pass).key;
  const allowance = await aiAllowance.left(accountId, pass, c, period);
  const topup = Math.max(0, await aiTopups.balance(accountId, c));
  return { pass, period, allowance_usd: allowance, topup_usd: topup, total_usd: allowance + topup };
}

const short = n => `$${(Math.round(n * 100) / 100).toLocaleString('en-US', { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 })}`;

/** Why `have` (credits()) can't pay `fee`, or null when it can. */
function refusal(have, fee) {
  if (!have.pass) return new KeyFeeRefused(`Automatic trading costs ${short(fee)} of Safety Pro AI credits for each approval (up to 30 days). You need an active Safety Pro pass: get one on the Safety page. ${WHY}`);
  if (have.total_usd < fee) {
    return new KeyFeeRefused(`Automatic trading costs ${short(fee)} of Safety Pro AI credits for each approval (up to 30 days), and you have ${short(have.total_usd)}. Top up your AI credits on the Safety page first. ${WHY}`);
  }
  return null;
}

/** Refuses unless the account's AI credits cover the fee. */
async function check(accountId, c = db) {
  const fee = usd();
  if (!(fee > 0)) return;
  const err = refusal(await credits(accountId, c), fee);
  if (err) throw err;
}

const HOLD_MS = 60 * 60 * 1000; // a hold with no grant this long after it was made is given back (releaseStale)

/**
 * Takes the fee for the grant `grantId` from the account's AI credits before its approval goes to Hyperliquid, and
 * records the hold: { id, usd, allowance_usd, topup_usd }, or null when there is no fee. `shownUsd` is the price the page
 * showed the user: a different one (a page loaded before a change) is refused, and nothing is taken.
 */
async function hold(accountId, grantId, shownUsd) {
  const fee = usd();
  if (!(fee > 0)) return null;
  if (Number(shownUsd) !== fee) {
    throw new KeyFeeRefused(`Automatic trading now costs ${short(fee)} of Safety Pro AI credits for each approval (up to 30 days). Reload the page to see it before you approve.`, 409, 'fee_changed');
  }
  return db.tx(async c => {
    // One at a time for this account, so two approvals can't both take the same balance.
    await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`hl_key_fee:${accountId}`]);
    const have = await credits(accountId, c);
    const err = refusal(have, fee);
    if (err) throw err;
    const fromAllowance = Math.min(fee, have.allowance_usd);
    const fromTopup = Math.round((fee - fromAllowance) * 1e6) / 1e6;
    const allowancePeriod = fromAllowance > 0 ? have.period : null;
    if (fromAllowance > 0) await aiAllowance.charge(accountId, have.pass, fromAllowance, c, have.period);
    if (fromTopup > 0) await aiTopups.use(accountId, fromTopup, `hl_agent_key:${grantId}`, 'Hyperliquid automatic trading: the approval\'s own agent key', c);
    await c.query(
      `INSERT INTO hl_key_fee_holds (id, account_id, usd, allowance_usd, allowance_period, topup_usd) VALUES ($1, $2, $3, $4, $5, $6)`,
      [grantId, accountId, fee, fromAllowance, allowancePeriod, fromTopup]);
    return { id: grantId, usd: fee, allowance_usd: fromAllowance, topup_usd: fromTopup };
  });
}

/** Keeps a hold with its grant, in the transaction that records the grant: { usd, allowance_usd, topup_usd }. */
async function settle(c, held) {
  if (!held) return null;
  const { rows } = await c.query(`UPDATE hl_key_fee_holds SET status = 'paid', settled_at = now() WHERE id = $1 AND status = 'held' RETURNING id`, [held.id]);
  // Given back meanwhile (a grant an hour late): the grant isn't recorded, and the user approves again.
  if (!rows.length) throw new KeyFeeRefused('This approval took too long to record, and its fee was given back. Approve again.', 409, 'fee_returned');
  return { usd: held.usd, allowance_usd: held.allowance_usd, topup_usd: held.topup_usd };
}

/**
 * Gives back a hold whose approval or grant didn't go through. With `sweep` (releaseStale), a hold a grant is being
 * recorded with right now is skipped rather than waited for, and no other lock is waited on for more than 2 seconds.
 */
async function release(grantId, { sweep = false } = {}) {
  return db.tx(async c => {
    if (sweep) await c.query(`SET LOCAL lock_timeout = '2s'`);
    const { rows: [h] } = await c.query(
      `SELECT * FROM hl_key_fee_holds WHERE id = $1 AND status = 'held' FOR UPDATE${sweep ? ' SKIP LOCKED' : ''}`, [grantId]);
    if (!h) return false;
    if (Number(h.allowance_usd) > 0) await aiAllowance.refund(h.account_id, h.allowance_period, Number(h.allowance_usd), c);
    await c.query(`DELETE FROM ai_topups WHERE ref = $1 AND kind = 'use'`, [`hl_agent_key:${grantId}`]);
    await c.query(`UPDATE hl_key_fee_holds SET status = 'returned', settled_at = now() WHERE id = $1`, [grantId]);
    return true;
  });
}

/** The trade service's pass: gives back holds left by a service that stopped between holding and recording a grant. */
async function releaseStale() {
  const { rows } = await db.query(
    `SELECT h.id FROM hl_key_fee_holds h WHERE h.status = 'held' AND h.created_at < now() - make_interval(secs => $1)
     AND NOT EXISTS (SELECT 1 FROM hl_auto_grants g WHERE g.id = h.id) LIMIT 50`, [HOLD_MS / 1000]);
  for (const r of rows) {
    if (await release(r.id, { sweep: true })) logger.info('hyperliquid agent key fee given back: its approval was never recorded', { hold: r.id });
  }
}

module.exports = { usd, terms, credits, check, hold, settle, release, releaseStale, KeyFeeRefused, WHY, HOLD_MS };
