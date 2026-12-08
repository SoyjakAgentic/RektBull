-- One Hyperliquid agent key per automatic-trading grant (docs/HYPERLIQUID.md, "The agent keys").
--
-- Hyperliquid trades an agent's orders on the one account that approved it, and an agent order names no account, so
-- each grant needs its own agent address. Each key is made inside Cloud KMS (HSM, secp256k1) by the trade service, on
-- the key ring KMS_HL_AGENT_KEY_RING, and never leaves it. A key belongs to one account for good: it is never handed to
-- another account, never reused for a second grant, disabled once its grant ends (or after 24 hours if it was never
-- approved), and only the owner destroys it.
CREATE TABLE hl_agent_keys (
  id           UUID PRIMARY KEY,
  account_id   BIGINT NOT NULL REFERENCES accounts(id),
  key_id       TEXT NOT NULL UNIQUE,      -- the KMS key's id on the ring (hl-agent-<id>), fixed when it's asked for
  key_version  TEXT UNIQUE,               -- …/cryptoKeyVersions/1, once KMS has made it
  address      TEXT UNIQUE,               -- the key's public address, which the user approves (lowercase)
  status       TEXT NOT NULL DEFAULT 'requested'
               CHECK (status IN ('requested', 'ready', 'granted', 'ended', 'unused', 'failed')),
  grant_id     UUID UNIQUE REFERENCES hl_auto_grants(id),
  tries        INTEGER NOT NULL DEFAULT 0,
  error        TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  ready_at     TIMESTAMPTZ,
  granted_at   TIMESTAMPTZ,
  ended_at     TIMESTAMPTZ,
  disabled_at  TIMESTAMPTZ               -- when its KMS version was disabled (it signs nothing after)
);
CREATE INDEX hl_agent_keys_account ON hl_agent_keys (account_id, created_at DESC);
CREATE INDEX hl_agent_keys_open ON hl_agent_keys (created_at) WHERE status IN ('requested', 'ready');
CREATE INDEX hl_agent_keys_to_disable ON hl_agent_keys (ended_at) WHERE disabled_at IS NULL AND status IN ('ended', 'unused');

-- The grant's own key. Grants made with the old shared key have none, and are ended (the user approves again).
ALTER TABLE hl_auto_grants ADD COLUMN agent_key_id UUID REFERENCES hl_agent_keys(id);

-- Daily reconciliation of KMS's audit log against key_signatures (src/hyperliquid/agentKeyAudit.js).
CREATE INDEX key_signatures_signer_time ON key_signatures (signer, created_at);
CREATE TABLE kms_audit_runs (
  day          DATE PRIMARY KEY,          -- the UTC day checked
  checked_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  kms_count    INTEGER NOT NULL,
  logged_count INTEGER NOT NULL,
  kms_by_key   JSONB NOT NULL DEFAULT '{}', -- KMS's signatures that day, per key version (summed over the days before)
  unmatched    JSONB NOT NULL DEFAULT '[]', -- keys with more signatures in KMS's audit log than RektBull logged
  error        TEXT,
  notified_at  TIMESTAMPTZ               -- when the owners were alerted of what was unmatched (retried until then)
);
