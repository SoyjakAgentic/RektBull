-- Referral audit fixes for the payout job (rewards/payouts.js):
--   F4: a SOL payout fails as "never landed" only after repeated empty answers, well past its blockhash's last height.
--   F6: a withdrawal that waits (an empty float, a price that couldn't be read) is tried again later, not every tick,
--       so it can't hold up the ones behind it.
--   F7: each EVM payout's nonce, kept here, so two payouts are never signed with the same one.
ALTER TABLE referral_withdrawals ADD COLUMN missing_checks INTEGER NOT NULL DEFAULT 0;
ALTER TABLE referral_withdrawals ADD COLUMN missing_since TIMESTAMPTZ;
ALTER TABLE referral_withdrawals ADD COLUMN next_try_at TIMESTAMPTZ;
ALTER TABLE referral_withdrawals ADD COLUMN nonce BIGINT;
CREATE INDEX referral_withdrawals_nonce ON referral_withdrawals (asset, from_address, nonce) WHERE nonce IS NOT NULL;
