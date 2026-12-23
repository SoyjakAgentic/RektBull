-- GMX automatic trading (src/signer/gmx.js, docs/GMX.md "Automatic trading"): the signing service's records for GMX
-- subaccount keys, kept like Hyperliquid's.

-- Keys for GMX subaccounts are made and sealed the same way (signer/keystore.js), under the venue 'gmx'.
ALTER TABLE signer.agent_keys DROP CONSTRAINT agent_keys_venue_check;
ALTER TABLE signer.agent_keys ADD CONSTRAINT agent_keys_venue_check CHECK (venue IN ('hyperliquid', 'gmx'));

-- The latest terms each user signed for each GMX subaccount key (public/gmx-auto-core.js). Only a later signing
-- replaces them.
CREATE TABLE signer.gmx_terms (
  subaccount   TEXT PRIMARY KEY,
  account      TEXT NOT NULL,
  terms        JSONB NOT NULL,
  chain_id     BIGINT NOT NULL,
  signature    TEXT NOT NULL,
  issued_at    BIGINT NOT NULL,
  received_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Every automatic open signed: what counts against the user's 24 hours, at its full size (an open GMX cancels still
-- counts for its 24 hours: the signing service doesn't take anyone's word that it didn't fill).
CREATE TABLE signer.gmx_opens (
  tx_hash       TEXT PRIMARY KEY,
  account       TEXT NOT NULL,
  subaccount    TEXT NOT NULL,
  market        TEXT NOT NULL,
  size_usd      NUMERIC NOT NULL,
  nonce         BIGINT NOT NULL,
  signed_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX gmx_opens_account_signed ON signer.gmx_opens (account, signed_at);

-- Every GMX transaction signed, with what was checked.
CREATE TABLE signer.gmx_signatures (
  id          BIGSERIAL PRIMARY KEY,
  subaccount  TEXT NOT NULL,
  account     TEXT NOT NULL,
  tx_hash     TEXT NOT NULL,
  kind        TEXT NOT NULL,
  tx          JSONB NOT NULL,
  checks      JSONB,
  signed_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX gmx_signatures_subaccount ON signer.gmx_signatures (subaccount, signed_at);
