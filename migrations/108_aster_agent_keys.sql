-- One Aster key per automatic-trading grant (docs/ASTER.md, "The keys"), as on Hyperliquid (079, 087).
--
-- Each key is made by the signing service and kept there only sealed under its KMS wrap key (signer/keystore.js, venue
-- 'aster'); this table holds its id and its public address, never the key. A key belongs to one account for good: it
-- is never handed to another account, never approved twice, and shredded once its grant ends (or after 24 hours if it
-- was never approved).
CREATE TABLE aster_agent_keys (
  id              UUID PRIMARY KEY,
  account_id      BIGINT NOT NULL REFERENCES accounts(id),
  key_id          TEXT NOT NULL UNIQUE CHECK (key_id ~ '^aster-agent-[0-9a-f]{32}$'), -- the signing service's id for it
  address         TEXT UNIQUE,               -- the key's public address, which the user approves (lowercase)
  status          TEXT NOT NULL DEFAULT 'requested'
                  CHECK (status IN ('requested', 'ready', 'granted', 'ended', 'unused', 'failed')),
  grant_id        UUID UNIQUE REFERENCES aster_auto_grants(id),
  tries           INTEGER NOT NULL DEFAULT 0,
  error           TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  ready_at        TIMESTAMPTZ,
  granted_at      TIMESTAMPTZ,
  ended_at        TIMESTAMPTZ,
  disabled_at     TIMESTAMPTZ,               -- when the signing service shredded it (it signs nothing after)
  reads_until     TIMESTAMPTZ,               -- an ended grant's key: the signing service lets it only read until then
  retire_tried_at TIMESTAMPTZ
);
CREATE INDEX aster_agent_keys_account ON aster_agent_keys (account_id, created_at DESC);
CREATE INDEX aster_agent_keys_open ON aster_agent_keys (created_at) WHERE status IN ('requested', 'ready');
CREATE INDEX aster_agent_keys_to_shred ON aster_agent_keys (ended_at) WHERE disabled_at IS NULL AND status IN ('ended', 'unused', 'failed');

-- The grant's own key, and the terms the user's wallet signed for it (public/aster-core.js): the limits and market risks
-- the signing service enforces. terms_delivered_at: when the signing service took these terms.
ALTER TABLE aster_auto_grants
  ADD COLUMN agent_key_id UUID NOT NULL REFERENCES aster_agent_keys(id),
  ADD COLUMN terms JSONB NOT NULL,
  ADD COLUMN terms_chain_id INTEGER NOT NULL,
  ADD COLUMN terms_signature TEXT NOT NULL,
  ADD COLUMN terms_delivered_at TIMESTAMPTZ;
CREATE UNIQUE INDEX aster_auto_grants_agent_key ON aster_auto_grants (agent_key_id);
