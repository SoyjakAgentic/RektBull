-- Referral audit, F1, and its re-review (RR-A1, A2, A3): a Trade desk trade's fee counts (for Points and referral
-- cash) only when the chain shows it paid inside the wallet's own call, and each transaction it was counted from counts
-- once, for any product.
--   step_hashes: each step's own transaction, when the wallet sent the steps one by one ({ step: hash }).
--   fee_tx_hash / fee_paid_usd: the (first) transaction that showed the fee paid, and the part of the fee it showed.
ALTER TABLE trade_proposals ADD COLUMN step_hashes JSONB;
ALTER TABLE trade_proposals ADD COLUMN fee_tx_hash TEXT;
ALTER TABLE trade_proposals ADD COLUMN fee_paid_usd NUMERIC(20, 2);
-- One confirmed trade per wallet per transaction. Per wallet: two users' smart-wallet calls bundled in one transaction
-- each confirm their own, and a hash someone else reported for their own proposal can't block the real one.
CREATE UNIQUE INDEX trade_proposals_confirmed_tx ON trade_proposals (chain, tx_hash, lower(wallet)) WHERE status = 'confirmed';

-- Every transaction a fee was counted from, for any product (Trade desk trades, cross-chain swaps): one fee, counted once.
-- EVM hashes and wallets lower-case; Solana's as they are.
CREATE TABLE fee_txs (
  chain TEXT NOT NULL,
  tx_hash TEXT NOT NULL,
  wallet TEXT NOT NULL,
  product TEXT NOT NULL,
  ref TEXT NOT NULL,
  fee_usd NUMERIC(20, 2),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (chain, tx_hash, wallet)
);
