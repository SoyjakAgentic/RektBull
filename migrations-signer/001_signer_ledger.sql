-- The signing service's own records (src/signer/ledger.js), in its own schema. In production this schema belongs to
-- the signing service's own database role (SIGNER_DATABASE_URL), which no other service holds: the trade service
-- can't change the terms a user signed, or what the signing service counted against their limits.
CREATE SCHEMA IF NOT EXISTS signer;

-- The latest terms each user signed for each agent (signer/terms.js). Only a later signing replaces them.
CREATE TABLE IF NOT EXISTS signer.hl_terms (
  agent        TEXT PRIMARY KEY,
  account      TEXT NOT NULL,
  terms        JSONB NOT NULL,
  chain_id     BIGINT NOT NULL,
  signature    TEXT NOT NULL,
  issued_at    BIGINT NOT NULL,
  received_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Every automatic open the signing service signed, by its client order id: what counts against the user's 24 hours.
-- filled_usd is read back from Hyperliquid (orderStatus) once the order can no longer change; until then the order
-- counts at its full notional.
CREATE TABLE IF NOT EXISTS signer.hl_opens (
  cloid         TEXT PRIMARY KEY,
  account       TEXT NOT NULL,
  agent         TEXT NOT NULL,
  coin          TEXT NOT NULL,
  notional_usd  NUMERIC NOT NULL,
  px_ref        NUMERIC NOT NULL,
  filled_usd    NUMERIC,
  expires_at    TIMESTAMPTZ NOT NULL,
  signed_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  settled_at    TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS hl_opens_account_signed ON signer.hl_opens (account, signed_at);

-- Every signature, with what was checked: the record the KMS audit log is matched against.
CREATE TABLE IF NOT EXISTS signer.hl_signatures (
  id         BIGSERIAL PRIMARY KEY,
  agent      TEXT NOT NULL,
  account    TEXT NOT NULL,
  digest     TEXT NOT NULL,
  kind       TEXT NOT NULL,
  action     JSONB NOT NULL,
  checks     JSONB,
  signed_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS hl_signatures_agent ON signer.hl_signatures (agent, signed_at);
