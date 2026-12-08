/**
 * The agent-key fee: what each Hyperliquid automatic-trading approval costs (HL_AGENT_KEY_FEE_USD, $30 by default),
 * from Safety Pro AI credits (this period's allowance first, then a top-up), charged once, when the approval is made.
 * Only Hyperliquid has it: it pays for the approval's own agent key (docs/HYPERLIQUID.md, "The agent keys").
 *
 * - Checked before a key is made and before the approval goes to Hyperliquid: without enough AI credits, nothing is
 *   sent and nothing is charged.
 * - Charged in the same database transaction that records the grant, after Hyperliquid accepted the approval, so an
 *   approval that doesn't go through is never charged.
 * - Each approval lasts at most 30 days and has its own key, so a new approval (renewing, or changing the limits) is
 *   charged again. It isn't refunded when the approval ends early: the key was made and is kept for it.
 */
const db = require('../config/db');
const env = require('../config/env');
const passes = require('../payments/passes');
const aiAllowance = require('../payments/aiAllowance');
const aiTopups = require('../payments/aiTopups');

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
  constructor(message) { super(message); this.status = 402; this.code = 'no_ai_credits'; }
}

/** The AI credits an account can pay with now: { pass, allowance_usd, topup_usd, total_usd }. */
async function credits(accountId, c = db) {
  const pass = await passes.covering(accountId, 'token_report');
  if (!pass?.ai_allowance) return { pass: false, allowance_usd: 0, topup_usd: 0, total_usd: 0 };
  const allowance = await aiAllowance.left(accountId, pass, c);
  const topup = Math.max(0, await aiTopups.balance(accountId, c));
  return { pass, allowance_usd: allowance, topup_usd: topup, total_usd: allowance + topup };
}

const short = n => `$${(Math.round(n * 100) / 100).toLocaleString('en-US', { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 })}`;

/** Refuses unless the account's AI credits cover the fee. */
async function check(accountId, c = db) {
  const fee = usd();
  if (!(fee > 0)) return;
  const have = await credits(accountId, c);
  if (!have.pass) throw new KeyFeeRefused(`Automatic trading costs ${short(fee)} of Safety Pro AI credits for each approval (up to 30 days). You need an active Safety Pro pass: get one on the Safety page. ${WHY}`);
  if (have.total_usd < fee) {
    throw new KeyFeeRefused(`Automatic trading costs ${short(fee)} of Safety Pro AI credits for each approval (up to 30 days), and you have ${short(have.total_usd)}. Top up your AI credits on the Safety page first. ${WHY}`);
  }
}

/**
 * Charges the fee for a grant inside the transaction that records it: { usd, allowance_usd, topup_usd }, or null when
 * there is no fee. Refuses (and so rolls the grant back) when the credits no longer cover it.
 */
async function charge(c, accountId, grantId) {
  const fee = usd();
  if (!(fee > 0)) return null;
  // One charge at a time for this account's AI credits, so two approvals can't both spend the same balance.
  await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`hl_key_fee:${accountId}`]);
  const have = await credits(accountId, c);
  if (!have.pass || have.total_usd < fee) await check(accountId, c);
  const fromAllowance = Math.min(fee, have.allowance_usd);
  const fromTopup = Math.round((fee - fromAllowance) * 1e6) / 1e6;
  if (fromAllowance > 0) await aiAllowance.charge(accountId, have.pass, fromAllowance, c);
  if (fromTopup > 0) await aiTopups.use(accountId, fromTopup, `hl_agent_key:${grantId}`, 'Hyperliquid automatic trading: the approval\'s own agent key', c);
  return { usd: fee, allowance_usd: fromAllowance, topup_usd: fromTopup };
}

module.exports = { usd, terms, credits, check, charge, KeyFeeRefused, WHY };
