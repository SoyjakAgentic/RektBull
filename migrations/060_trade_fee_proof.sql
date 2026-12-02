-- Referral audit, F1: a Trade desk trade's fee counts (for Points and referral cash) only when the chain shows it was
-- paid, and one transaction confirms one trade.
--   step_hashes: each step's own transaction, when the wallet sent the steps one by one ({ step: hash }).
--   fee_tx_hash / fee_paid_usd: the transaction that showed the fee paid, and the part of the fee it showed.
ALTER TABLE trade_proposals ADD COLUMN step_hashes JSONB;
ALTER TABLE trade_proposals ADD COLUMN fee_tx_hash TEXT;
ALTER TABLE trade_proposals ADD COLUMN fee_paid_usd NUMERIC(20, 2);
-- Only confirmed trades: a hash someone else reported for their own proposal can't keep the real trade from confirming.
CREATE UNIQUE INDEX trade_proposals_confirmed_tx ON trade_proposals (chain, tx_hash) WHERE status = 'confirmed';
CREATE UNIQUE INDEX trade_proposals_fee_tx ON trade_proposals (chain, fee_tx_hash) WHERE fee_tx_hash IS NOT NULL;
