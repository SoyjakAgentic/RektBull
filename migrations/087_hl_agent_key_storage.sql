-- Where each Hyperliquid agent key is kept (docs/HYPERLIQUID.md, "The agent keys"), fixed when it's asked for, from
-- HL_AGENT_KEY_STORAGE:
--   - envelope: made by the signing service and kept there, sealed under its KMS wrap key (src/signer/keystore.js);
--     key_version stays empty, and disabled_at is when the signing service shredded it;
--   - hsm: made by the trade service in Cloud KMS on the agent key ring, where it never leaves an HSM; disabled_at is
--     when its KMS version was disabled.
-- A key keeps its storage for good: moving Hyperliquid onto HSM keys changes only the keys made after.
ALTER TABLE hl_agent_keys ADD COLUMN storage TEXT NOT NULL CHECK (storage IN ('envelope', 'hsm'));
ALTER TABLE hl_agent_keys ADD CONSTRAINT hl_agent_keys_version_is_hsm CHECK (storage = 'hsm' OR key_version IS NULL);
