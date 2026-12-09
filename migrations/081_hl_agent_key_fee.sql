-- What each automatic-trading approval paid for its own agent key (src/hyperliquid/keyFee.js), in Safety Pro AI
-- credits: { allowance_usd, topup_usd }. NULL for approvals made before the fee.
ALTER TABLE hl_auto_grants
  ADD COLUMN key_fee_usd NUMERIC(12, 2),
  ADD COLUMN key_fee_paid JSONB;

-- A fee held while an approval goes to Hyperliquid (keyFee.hold): taken from the AI credits first, so nothing else
-- spends them meanwhile, then kept with the grant ('paid'), or given back ('returned') if the approval or the grant
-- doesn't go through, by the request itself or by the trade service's pass an hour later.
CREATE TABLE hl_key_fee_holds (
  id               UUID PRIMARY KEY, -- the grant's id, chosen before the approval is sent
  account_id       BIGINT NOT NULL REFERENCES accounts(id),
  usd              NUMERIC(12, 2) NOT NULL,
  allowance_usd    NUMERIC(14, 6) NOT NULL,
  allowance_period TEXT,
  topup_usd        NUMERIC(14, 6) NOT NULL,
  status           TEXT NOT NULL DEFAULT 'held' CHECK (status IN ('held', 'paid', 'returned')),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  settled_at       TIMESTAMPTZ
);
CREATE INDEX hl_key_fee_holds_held ON hl_key_fee_holds (created_at) WHERE status = 'held';
