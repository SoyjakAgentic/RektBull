-- Direct top-ups (src/payments/directTopups.js, docs/PAYMENTS.md): USDT/USDC sent from the account's own signed-in
-- wallet straight to one treasury address, so nothing has to be swept. Each one starts as an intent with a tagged
-- amount (a few millionths of a dollar on top, unique among those waiting), and is credited once the transfer is
-- found onchain from the account's own wallet, for exactly that amount, to the treasury.
CREATE TABLE direct_topups (
  id            UUID PRIMARY KEY,
  account_id    BIGINT NOT NULL REFERENCES accounts(id),
  chain         TEXT NOT NULL,                       -- ethereum | bsc | base | solana
  token         TEXT NOT NULL,                       -- USDT | USDC
  amount_cents  INTEGER NOT NULL CHECK (amount_cents > 0),
  amount_raw    NUMERIC NOT NULL,                    -- the tagged amount, in the token's own units
  sender        TEXT NOT NULL,                       -- the account's wallet it must come from
  treasury      TEXT NOT NULL,                       -- where it must go (the setting when it was made)
  status        TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'sent', 'seen', 'credited', 'expired', 'failed')),
  tx_hash       TEXT,                                -- reported by the page, or found by the worker's scan
  log_index     INTEGER,                             -- the Transfer log (EVM); 0 on Solana
  block_number  BIGINT,                              -- the block (EVM) or slot (Solana)
  note          TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at    TIMESTAMPTZ NOT NULL,
  credited_at   TIMESTAMPTZ
);
CREATE INDEX direct_topups_account ON direct_topups (account_id, created_at DESC);
CREATE INDEX direct_topups_waiting ON direct_topups (chain, status) WHERE status IN ('open', 'sent', 'seen');
-- One transfer pays one top-up.
CREATE UNIQUE INDEX direct_topups_transfer ON direct_topups (chain, tx_hash, log_index) WHERE log_index IS NOT NULL;
-- A tagged amount is never shared by two top-ups waiting on the same chain and coin.
CREATE UNIQUE INDEX direct_topups_tag ON direct_topups (chain, token, amount_raw) WHERE status IN ('open', 'sent', 'seen');

-- Transfers to the treasury that look like a top-up but can't be credited by themselves: the tagged amount of a
-- waiting top-up from a wallet that isn't the account's, or a reported transaction that doesn't pay it. The admin
-- panel lists them; crediting one goes to the account the top-up was made for, once (the same ledger ref).
CREATE TABLE treasury_unmatched (
  id            BIGSERIAL PRIMARY KEY,
  chain         TEXT NOT NULL,
  token         TEXT NOT NULL,
  tx_hash       TEXT NOT NULL,
  log_index     INTEGER NOT NULL,
  block_number  BIGINT,
  from_address  TEXT NOT NULL,
  amount_raw    NUMERIC NOT NULL,
  amount_cents  INTEGER NOT NULL,
  topup_id      UUID REFERENCES direct_topups(id),
  reason        TEXT NOT NULL,
  seen_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at   TIMESTAMPTZ,
  resolution    TEXT,                                -- credited | dismissed
  resolved_by   TEXT,
  UNIQUE (chain, tx_hash, log_index)
);
CREATE INDEX treasury_unmatched_open ON treasury_unmatched (seen_at DESC) WHERE resolved_at IS NULL;
