-- Referral withdrawal limits per account (docs/REFERRALS.md, "Withdrawals"), set by the owner in the admin panel:
-- a custom daily limit, or none at all. With neither set, a partner (a partner rate is set) has no daily limit, and
-- anyone else has the admin panel's default. Over the limit, a withdrawal waits for the owner's review; it isn't refused.
ALTER TABLE referral_codes ADD COLUMN daily_limit_usd NUMERIC CHECK (daily_limit_usd IS NULL OR daily_limit_usd > 0);
ALTER TABLE referral_codes ADD COLUMN no_daily_limit BOOLEAN NOT NULL DEFAULT false;
