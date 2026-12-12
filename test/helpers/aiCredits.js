/** Gives an account a Safety Pro pass and `usd` of AI top-up credits ($200: several approvals): what Hyperliquid's agent-key fee is paid from. */
async function giveAiCredits(db, accountId, usd = 200) {
  await db.query(`INSERT INTO passes (account_id, product, starts_at, ends_at) VALUES ($1, 'pro_30d', now(), now() + interval '30 days')`, [accountId]);
  if (usd > 0) await db.query(`INSERT INTO ai_topups (account_id, usd, kind, paid_with, ref, note) VALUES ($1, $2, 'topup', 'credits', $3, 'test')`, [accountId, usd, `test:${accountId}:${Date.now()}:${Math.random()}`]);
}
module.exports = { giveAiCredits };
