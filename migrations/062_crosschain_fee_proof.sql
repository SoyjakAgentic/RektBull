-- Referral audit re-review (RR-A4, A5): a cross-chain swap's fee counts only when the chain shows the sender's own
-- wallet ran the quoted call (fee_counted), and a transaction hash is held only by a swap that succeeded with it, so
-- someone who reports another user's hash first can't block that user's swap.
ALTER TABLE crosschain_swaps ADD COLUMN fee_counted BOOLEAN NOT NULL DEFAULT false;
DROP INDEX crosschain_swaps_tx;
CREATE UNIQUE INDEX crosschain_swaps_tx ON crosschain_swaps (lower(tx_hash)) WHERE status = 'success';
-- A Relay swap's fee is counted once per Relay request (fee_txs, under 'relay:<request id>'): Relay's status, and so its
-- fee, is read by the request's id, whatever hash was reported.
