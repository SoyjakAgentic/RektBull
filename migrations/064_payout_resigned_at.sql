-- The referral audit's third review (2 December 2026).
-- Payouts (RR3-B3): a payout keeps `sent_at` as when it was first signed (the daily limit counts from it); a Speed up
-- records when it was signed again here, and the stuck timer starts from that.
ALTER TABLE referral_withdrawals ADD COLUMN resigned_at TIMESTAMPTZ;
-- Fee proof (RR3-A4): a trace that fails for a passing reason is asked again until it has failed TRACE_TRIES times over
-- TRACE_RETRY_MINUTES from its first failure (not from when the trade was sent); and the confirmation job takes the trades
-- it checked least recently first, so many waiting trades can't keep one from being looked at.
ALTER TABLE trade_proposals ADD COLUMN checked_at TIMESTAMPTZ;
ALTER TABLE trade_proposals ADD COLUMN trace_failed_at TIMESTAMPTZ;
ALTER TABLE trade_proposals ADD COLUMN trace_failures INTEGER NOT NULL DEFAULT 0;
ALTER TABLE crosschain_swaps ADD COLUMN trace_failed_at TIMESTAMPTZ;
ALTER TABLE crosschain_swaps ADD COLUMN trace_failures INTEGER NOT NULL DEFAULT 0;
