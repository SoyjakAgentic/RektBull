-- The agent-key fee is gone (the owner's call, 21 December 2026): each approval's agent key is kept sealed under the
-- signing service's KMS wrap key (HL_AGENT_KEY_STORAGE=envelope), which costs RektBull nothing per key, so automatic
-- trading on Hyperliquid no longer charges AI credits for it. Its hold table and the grant's record of it go with it.
DROP TABLE hl_key_fee_holds;
ALTER TABLE hl_auto_grants
  DROP COLUMN key_fee_usd,
  DROP COLUMN key_fee_paid;
