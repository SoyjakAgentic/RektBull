-- When retiring a Hyperliquid agent key last failed (hyperliquid/agentKeys.js retire): a key the signing service or KMS
-- refused goes to the back of the next pass's batch, so keys that keep being refused (an id never made, while the
-- signing service's day is full) never hold up the shredding of keys that were made.
ALTER TABLE hl_agent_keys ADD COLUMN retire_tried_at TIMESTAMPTZ;
