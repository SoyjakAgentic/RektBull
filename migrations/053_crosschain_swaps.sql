-- Cross-chain swaps (docs/CROSSCHAIN.md): each checked quote the user was given, what their wallet sent, how it
-- ended, and RektBull's fee on it (0.5% by default). The fee counts as earned only once the swap succeeded.
-- Relay's fee builds up as a balance at Relay that the fee wallet claims; LI.FI's is paid onchain at execution.

CREATE TABLE crosschain_swaps (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id       BIGINT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  provider         TEXT NOT NULL CHECK (provider IN ('relay', 'lifi')),
  why              TEXT NOT NULL,                  -- why this provider (Relay first; LI.FI only when Relay couldn't, or gave less)
  from_chain       TEXT NOT NULL,
  to_chain         TEXT NOT NULL,
  from_token       TEXT NOT NULL,
  to_token         TEXT NOT NULL,
  from_symbol      TEXT,
  to_symbol        TEXT,
  sender           TEXT NOT NULL,                  -- the user's wallet on the origin chain
  recipient        TEXT NOT NULL,                  -- the user's own wallet on the destination chain, never anyone else's
  amount_in        NUMERIC(78) NOT NULL,           -- smallest units
  amount_in_usd    NUMERIC,
  expected_out     NUMERIC(78) NOT NULL,
  min_out          NUMERIC(78) NOT NULL,
  out_decimals     SMALLINT,
  -- RektBull's fee: what the quote showed. For LI.FI, fee_amount is RektBull's share (feeSplit.integratorFee).
  fee_bps          INTEGER NOT NULL,
  fee_amount       NUMERIC(78) NOT NULL,
  fee_token        TEXT NOT NULL,
  fee_symbol       TEXT,
  fee_chain        TEXT NOT NULL,
  fee_usd          NUMERIC,
  provider_fee_usd NUMERIC,                        -- what Relay or LI.FI (and its bridge) charge, from the quote
  request_id       TEXT,                           -- Relay's requestId
  calls            JSONB NOT NULL,                 -- the checked transactions the wallet was given
  checks           JSONB NOT NULL,
  status           TEXT NOT NULL DEFAULT 'quoted' CHECK (status IN ('quoted', 'submitted', 'success', 'refunded', 'failed', 'expired')),
  tx_hash          TEXT,                           -- the origin transaction (or Solana signature)
  dest_tx_hash     TEXT,
  status_detail    TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  submitted_at     TIMESTAMPTZ,
  finished_at      TIMESTAMPTZ,
  checked_at       TIMESTAMPTZ
);
CREATE INDEX crosschain_swaps_account ON crosschain_swaps (account_id, created_at DESC);
CREATE INDEX crosschain_swaps_open ON crosschain_swaps (status) WHERE status = 'submitted';
CREATE UNIQUE INDEX crosschain_swaps_tx ON crosschain_swaps (tx_hash) WHERE tx_hash IS NOT NULL;

-- A claim of Relay's fee balance, started from the admin panel: Relay's message for the fee wallet to sign. The
-- recipient is always the fee wallet itself; nothing here can send it anywhere else.
CREATE TABLE relay_fee_claims (
  request_id   TEXT PRIMARY KEY,
  chain_id     BIGINT NOT NULL,
  currency     TEXT NOT NULL,
  recipient    TEXT NOT NULL,
  message      TEXT NOT NULL,
  post_body    JSONB NOT NULL,
  started_by   TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'started' CHECK (status IN ('started', 'sent', 'failed')),
  detail       TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at      TIMESTAMPTZ
);
