-- Referrals (docs/REFERRALS.md). One level: a referrer and the users who signed up with their code.
-- For 12 months from each sign-up, every fee RektBull earns from a referred user pays:
--   the referrer: 30% of it in cash, plus 10% in RektBull Points;
--   the referred user: 10% of it in cash, plus 20% in Points (instead of the usual 25% Points rebate).
-- Cash is owed in dollars and withdrawn by the user, to their own linked wallet, from RektBull's payout wallet
-- (SOL on Solana, USDT on BNB Chain, USDC on Base, USDT on Ethereum), within the limits below.

-- When each wallet was linked: a wallet linked in the last 48 hours can't receive a withdrawal.
ALTER TABLE accounts ADD COLUMN wallet_linked_at TIMESTAMPTZ;
ALTER TABLE accounts ADD COLUMN solana_linked_at TIMESTAMPTZ;
UPDATE accounts SET wallet_linked_at = created_at WHERE wallet IS NOT NULL;
UPDATE accounts SET solana_linked_at = created_at WHERE solana_wallet IS NOT NULL;

-- Each account's referral code. A partner rate (set in the admin panel, at most REFERRAL_PARTNER_MAX_BPS) replaces
-- the referrer's cash share; a frozen account earns nothing new and can't withdraw until it's unfrozen.
CREATE TABLE referral_codes (
  account_id     BIGINT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  code           TEXT NOT NULL UNIQUE CHECK (code ~ '^[a-z0-9][a-z0-9_-]{2,23}$'),
  custom         BOOLEAN NOT NULL DEFAULT false,  -- chosen by the user (once)
  partner_bps    INTEGER CHECK (partner_bps BETWEEN 0 AND 10000),
  frozen_at      TIMESTAMPTZ,
  frozen_reason  TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Who referred whom. Set once, within a few days of the account's creation and before its first fee; never changed.
CREATE TABLE referrals (
  referee_id   BIGINT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  referrer_id  BIGINT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE CHECK (referrer_id <> referee_id),
  code         TEXT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  ends_at      TIMESTAMPTZ NOT NULL               -- rewards stop for fees earned after this
);
CREATE INDEX referrals_referrer ON referrals (referrer_id, created_at DESC);

-- Cash earned: one row per fee and role, so a fee is never paid twice. Withdrawable from available_at.
CREATE TABLE referral_cash (
  id           BIGSERIAL PRIMARY KEY,
  account_id   BIGINT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  role         TEXT NOT NULL CHECK (role IN ('referrer', 'referee')),
  referee_id   BIGINT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  source       TEXT NOT NULL,          -- the fee's source (rewards/points.js SOURCES)
  ref          TEXT NOT NULL,          -- the fee's own reference
  fee_usd      NUMERIC(20, 6) NOT NULL,
  bps          INTEGER NOT NULL,
  amount_usd   NUMERIC(20, 6) NOT NULL CHECK (amount_usd > 0),
  available_at TIMESTAMPTZ NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (role, source, ref)
);
CREATE INDEX referral_cash_account ON referral_cash (account_id, created_at DESC);

-- Withdrawals: signed by the receiving wallet itself, paid from RektBull's payout wallet by the trade service.
--   unsigned  the message to sign was issued
--   review    over the review threshold, or from a flagged account: waits for the owner in the admin panel
--   queued    waiting to be sent (or for the payout wallet to be topped up)
--   sending   signed and recorded; being broadcast (only ever the same transaction again)
--   sent      confirmed onchain
--   failed    didn't happen onchain: the amount counts as available again
--   rejected  refused in review, or expired unsigned
CREATE TABLE referral_withdrawals (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id     BIGINT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  asset          TEXT NOT NULL,         -- sol, usdt_bsc, usdc_base, usdt_ethereum
  to_address     TEXT NOT NULL,         -- the account's own linked wallet
  amount_usd     NUMERIC(20, 6) NOT NULL CHECK (amount_usd > 0),
  message        TEXT NOT NULL,         -- what the receiving wallet signed
  signature      TEXT,
  status         TEXT NOT NULL DEFAULT 'unsigned' CHECK (status IN ('unsigned', 'review', 'queued', 'sending', 'sent', 'failed', 'rejected')),
  status_detail  TEXT,
  price_usd      NUMERIC,               -- the asset's price when sent (1 for the stablecoins)
  amount_raw     NUMERIC(78),           -- what was sent, in the asset's smallest units
  from_address   TEXT,                  -- RektBull's payout wallet
  tx_hash        TEXT,
  raw_tx         TEXT,                  -- the signed transaction, kept so only it is ever broadcast again
  last_valid_block_height BIGINT,       -- Solana: after this, a transaction not seen never lands
  reviewed_by    TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  requested_at   TIMESTAMPTZ,
  sent_at        TIMESTAMPTZ,
  finished_at    TIMESTAMPTZ
);
CREATE INDEX referral_withdrawals_account ON referral_withdrawals (account_id, created_at DESC);
CREATE INDEX referral_withdrawals_open ON referral_withdrawals (status) WHERE status IN ('queued', 'sending', 'review');
CREATE UNIQUE INDEX referral_withdrawals_tx ON referral_withdrawals (tx_hash) WHERE tx_hash IS NOT NULL;
