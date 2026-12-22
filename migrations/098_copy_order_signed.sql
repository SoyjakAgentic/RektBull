-- When a Polymarket copy order was signed, set just before it's posted (#206 review). Its hash is kept before signing
-- (to read it back from Polymarket if the answer is lost), so the hash alone doesn't say it was signed: the Health tab
-- counts copy orders that may have been sent by this.
ALTER TABLE polymarket_copy_orders ADD COLUMN signed_at TIMESTAMPTZ;
