-- The referral audit's re-reviews (2 December 2026): fee proof per payment, and the payout job's stuck payouts.

-- Trade desk: a trade the RPC couldn't trace, confirmed on its calldata alone, is 'unverified': no position, no exits,
-- no fee (owner's decision). One confirmed trade per wallet per transaction: two users' calls bundled in one transaction
-- each confirm their own, and a hash someone else reported can't block the real one.
ALTER TABLE trade_proposals DROP CONSTRAINT trade_proposals_status_check;
ALTER TABLE trade_proposals ADD CONSTRAINT trade_proposals_status_check
  CHECK (status IN ('proposed', 'approved', 'submitted', 'confirmed', 'unverified', 'failed', 'expired', 'cancelled'));
DROP INDEX trade_proposals_fee_tx;
DROP INDEX trade_proposals_confirmed_tx;
CREATE UNIQUE INDEX trade_proposals_confirmed_tx ON trade_proposals (chain, tx_hash, lower(wallet)) WHERE status = 'confirmed';

-- Every payment a fee was counted from, for any product (Trade desk trades, cross-chain swaps): one payment, counted once,
-- whoever claims it. `payment` names it within its transaction: a log ('log:<frame path>:<n>'), a call carrying value
-- ('call:<frame path>'), the whole transaction for a plain transfer ('tx'), a quoted call ('lifi:<frame path>'), or a
-- Relay request ('relay:<id>', with tx_hash the request id). EVM hashes lower-case; Solana's as they are.
CREATE TABLE fee_txs (
  chain TEXT NOT NULL,
  tx_hash TEXT NOT NULL,
  payment TEXT NOT NULL,
  wallet TEXT NOT NULL,
  product TEXT NOT NULL,
  ref TEXT NOT NULL,
  fee_usd NUMERIC(20, 2),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (chain, tx_hash, payment)
);

-- Referral payouts: never failed for not being found (stuck_at: the owners alerted after 30 minutes). The owner can speed
-- one up (the same transfer at the same nonce with a higher fee; prior_hashes keeps what was signed before, any of which
-- may still be the one mined) or, once the chain shows it can never land, mark it never landed. A user can cancel a
-- queued or held withdrawal.
ALTER TABLE referral_withdrawals DROP COLUMN missing_checks;
ALTER TABLE referral_withdrawals DROP COLUMN missing_since;
ALTER TABLE referral_withdrawals ADD COLUMN stuck_at TIMESTAMPTZ;
ALTER TABLE referral_withdrawals ADD COLUMN speed_up_requested_at TIMESTAMPTZ;
ALTER TABLE referral_withdrawals ADD COLUMN prior_hashes JSONB NOT NULL DEFAULT '[]';
ALTER TABLE referral_withdrawals DROP CONSTRAINT referral_withdrawals_status_check;
ALTER TABLE referral_withdrawals ADD CONSTRAINT referral_withdrawals_status_check
  CHECK (status IN ('unsigned', 'review', 'queued', 'sending', 'sent', 'failed', 'rejected', 'cancelled'));

-- Cross-chain: Relay swaps are followed by their request id (two requests can share a deposit transaction), so only
-- LI.FI swaps hold their hash.
DROP INDEX crosschain_swaps_tx;
CREATE UNIQUE INDEX crosschain_swaps_tx ON crosschain_swaps (lower(tx_hash)) WHERE status = 'success' AND provider <> 'relay';
