-- What each automatic-trading approval paid for its own agent key (src/hyperliquid/keyFee.js), in Safety Pro AI
-- credits: { allowance_usd, topup_usd }. NULL for approvals made before the fee.
ALTER TABLE hl_auto_grants
  ADD COLUMN key_fee_usd NUMERIC(12, 2),
  ADD COLUMN key_fee_paid JSONB;
