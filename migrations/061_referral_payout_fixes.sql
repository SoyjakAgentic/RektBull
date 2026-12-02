-- Referral audit fixes for the payout job (rewards/payouts.js), and its re-review:
--   F4, RR-B5: a payout that can't be found onchain is never failed automatically (a lagging or pruned RPC node could
--       make a paid one look unpaid, and it would be paid twice). After 30 minutes the owners are alerted (stuck_at),
--       and the owner marks it "never landed" from the admin panel after checking an explorer.
--   F6: a withdrawal that waits (an empty float, a price that couldn't be read) is tried again later, not every tick,
--       so it can't hold up the ones behind it.
--   F7, RR-B4: each EVM payout's nonce, kept here, so two payouts are never signed with the same one.
--   RR-B6: a user can cancel their own queued or held withdrawal ('cancelled': its amount is available again).
ALTER TABLE referral_withdrawals ADD COLUMN stuck_at TIMESTAMPTZ;
ALTER TABLE referral_withdrawals ADD COLUMN next_try_at TIMESTAMPTZ;
ALTER TABLE referral_withdrawals ADD COLUMN nonce BIGINT;
CREATE INDEX referral_withdrawals_nonce ON referral_withdrawals (asset, from_address, nonce) WHERE nonce IS NOT NULL;
ALTER TABLE referral_withdrawals DROP CONSTRAINT referral_withdrawals_status_check;
ALTER TABLE referral_withdrawals ADD CONSTRAINT referral_withdrawals_status_check
  CHECK (status IN ('unsigned', 'review', 'queued', 'sending', 'sent', 'failed', 'rejected', 'cancelled'));
