-- The referral audit's final review (3 December 2026).
-- FR-A2: one row per fee credited, naming the account it went to. RektBull Points and referral cash are paid for a
-- fee only when this row is new, so a fee is credited once, to one account, whichever account it's offered to next
-- (rewards/points.js). Fees credited before this table existed are entered from their Points and cash rows.
CREATE TABLE fee_credits (
  source      TEXT NOT NULL,
  ref         TEXT NOT NULL,
  account_id  BIGINT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  fee_usd     NUMERIC(20, 6) NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (source, ref)
);
CREATE INDEX fee_credits_account ON fee_credits (account_id);
INSERT INTO fee_credits (source, ref, account_id, fee_usd, created_at)
  SELECT source, ref, account_id, COALESCE(fee_usd, 0), created_at FROM reward_points WHERE kind = 'rebate' AND source <> 'referral'
  ON CONFLICT DO NOTHING;
INSERT INTO fee_credits (source, ref, account_id, fee_usd, created_at)
  SELECT DISTINCT ON (source, ref) source, ref, referee_id, fee_usd, created_at FROM referral_cash ORDER BY source, ref, created_at
  ON CONFLICT DO NOTHING;

-- FR-A1: an automatic Polymarket entry keeps the hash of the order RektBull's Session Key signed for the user's Deposit
-- Wallet, so its fills are matched to the account by that hash (polymarket/fills.js).
ALTER TABLE polymarket_auto_orders ADD COLUMN order_hash TEXT;
CREATE INDEX polymarket_auto_orders_hash ON polymarket_auto_orders (lower(order_hash));
