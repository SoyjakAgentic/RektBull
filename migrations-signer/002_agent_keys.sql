-- Agent keys the signing service made and keeps itself (src/signer/keystore.js): each one's private key sealed by Cloud
-- KMS under the wrap key (KMS_AGENT_WRAP_KEY), bound by its additional authenticated data to its venue, id and address,
-- so a sealed key moved onto another row doesn't open. Only the signing service's role reaches this schema, and only
-- its service account may use the wrap key: neither alone opens a key.
--
-- Shredding a key removes its sealed copy from this table for good (the row stays, with no key in it, so its id can
-- never be made again). A row asked to be shredded before it was made is kept empty in the same way.
CREATE TABLE IF NOT EXISTS signer.agent_keys (
  key_id            TEXT PRIMARY KEY,
  venue             TEXT NOT NULL CHECK (venue IN ('hyperliquid')),
  account_id        TEXT NOT NULL,
  address           TEXT UNIQUE,
  wrap_key_version  TEXT,
  sealed            BYTEA,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  shredded_at       TIMESTAMPTZ,
  shred_reason      TEXT,
  CHECK (
    (shredded_at IS NULL AND sealed IS NOT NULL AND address IS NOT NULL AND wrap_key_version IS NOT NULL)
    OR (shredded_at IS NOT NULL AND sealed IS NULL)
  )
);
