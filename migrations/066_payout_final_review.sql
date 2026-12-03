-- The referral audit's final review (3 December 2026), payouts and sign-in.
-- FR-B1: every transaction signed for an EVM payout is kept, not only its hash, so each one is broadcast again until one
-- is mined (a speed-up the network won't take never stops the one before it).
ALTER TABLE referral_withdrawals ADD COLUMN prior_raw JSONB NOT NULL DEFAULT '[]';
-- FR-B2: the slot a SOL payout's blockhash was read at. It can't land before it, so "never landed" is checked from it
-- (a node whose ledger reaches back to it, and doesn't hold the transaction), not by reading the wallet's whole history.
ALTER TABLE referral_withdrawals ADD COLUMN sent_slot BIGINT;
-- FR-B7: two payouts on their way, or sent, can never share a nonce from the same wallet.
CREATE UNIQUE INDEX referral_withdrawals_one_nonce ON referral_withdrawals (asset, from_address, nonce)
  WHERE nonce IS NOT NULL AND status IN ('sending', 'sent');
-- FR-B4: the chain a smart wallet (EIP-1271/6492) was first proven on for this account. Its address may be someone
-- else's contract on another chain, so it signs in only on this one.
ALTER TABLE accounts ADD COLUMN contract_chain_id INTEGER;
