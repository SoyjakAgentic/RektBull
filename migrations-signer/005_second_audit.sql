-- The signing service's second audit (docs/HYPERLIQUID.md, "The signing service").

-- Every Hyperliquid order this service signed, by its client order id (SG2-3): a cancel is signed only for one of
-- these, so automatic trading never cancels an order the user placed themselves (their own stop-loss above all), as on
-- Aster (signer.aster_orders) and GMX (only the key's own orders).
CREATE TABLE signer.hl_orders (
  account      TEXT NOT NULL,
  cloid        TEXT NOT NULL,
  agent        TEXT NOT NULL,
  asset        INTEGER NOT NULL,
  reduce_only  BOOLEAN NOT NULL,
  signed_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account, cloid)
);

-- Hyperliquid HSM key versions that ended (SG2-7): told by the trade service before it disables one, or seen here not
-- enabled in KMS. Never removed: a version once ended never signs again, even if KMS shows it enabled later.
CREATE TABLE signer.hl_key_ends (
  key_version  TEXT PRIMARY KEY,
  why          TEXT NOT NULL,
  ended_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- GMX (SG2-6): this service sends every transaction it signs itself, at once, and keeps it here; the trade service gets
-- only its hash. It's sent again only from here: an open only under the terms it was signed for, while they're in
-- force, for a few minutes. When newer terms arrive, an open still not mined is replaced at its nonce by a transfer of
-- nothing to the account (best effort: one whose replacement the key's ETH can't pay is logged for the owner).
ALTER TABLE signer.gmx_signatures ADD COLUMN raw TEXT, ADD COLUMN sent_hash TEXT, ADD COLUMN nonce BIGINT, ADD COLUMN terms_issued_at BIGINT;
CREATE INDEX gmx_signatures_sent_hash ON signer.gmx_signatures (subaccount, sent_hash); -- the same transaction signed twice is the same hash
-- Each order, stop-loss and cancel names the trade service's intent it's for, and is signed once for it: asked again (its
-- answer lost on the way back), this service answers with what it signed, never a second transaction at the next nonce.
ALTER TABLE signer.gmx_signatures ADD COLUMN intent TEXT;
CREATE UNIQUE INDEX gmx_signatures_intent ON signer.gmx_signatures (subaccount, intent) WHERE intent IS NOT NULL;

-- The daily KMS check (hyperliquid/agentKeyAudit.js; SG2-4) counts the signatures in this service's own records, which
-- no other service's database role can write, through a read-only role of its own (rektbull_kms_audit, docs/DEPLOY.md),
-- instead of the public key_signatures log that every service writes. Each use of an agent key: by its signer's address,
-- and for an HSM key its KMS version (a sealed key is opened with one Decrypt on the wrap key per signature).
ALTER TABLE signer.hl_signatures ADD COLUMN key_version TEXT; -- an HSM key's version (null: a sealed key)
CREATE VIEW signer.key_uses AS
  SELECT agent AS signer, key_version, signed_at FROM signer.hl_signatures
  UNION ALL SELECT agent, NULL, signed_at FROM signer.aster_signatures
  UNION ALL SELECT subaccount, NULL, signed_at FROM signer.gmx_signatures;
-- When this service first made a key: the check runs from that day on.
CREATE VIEW signer.key_start AS SELECT min(created_at) AS at FROM signer.agent_keys;

-- The check's role reads only these two views (they run with their owner's rights; deploy/db-grants.sql).
