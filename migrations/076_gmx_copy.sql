-- Following GMX traders (src/gmx/copy.js, docs/WALLET_TRACKER.md "GMX traders"): alerts when a followed trader opens or
-- closes a position on GMX v2 (Arbitrum), and one-tap copies the user's own wallet signs. Never automatic.

-- One user following one GMX trader, with the settings a one-tap copy starts from.
CREATE TABLE gmx_copy_follows (
  id              UUID PRIMARY KEY,
  account_id      BIGINT NOT NULL REFERENCES accounts(id),
  leader          TEXT NOT NULL CHECK (leader ~ '^0x[0-9a-f]{40}$'), -- the trader's Arbitrum account (public)
  label           TEXT,
  alerts          BOOLEAN NOT NULL DEFAULT true,                       -- each open and close sent to the alert channels
  collateral_usdc NUMERIC(14, 2) NOT NULL CHECK (collateral_usdc > 0), -- each copy's collateral
  max_leverage    NUMERIC(6, 2) NOT NULL CHECK (max_leverage >= 1.1),  -- at most the trader's, and never more than this
  stop_loss_pct   NUMERIC(6, 2) CHECK (stop_loss_pct IS NULL OR stop_loss_pct > 0), -- a price move, set with each copy
  max_drift_pct   NUMERIC(6, 2) NOT NULL DEFAULT 1 CHECK (max_drift_pct > 0 AND max_drift_pct <= 10), -- no copy past this move
  status          TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'stopped')),
  stop_reason     TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  stopped_at      TIMESTAMPTZ
);
CREATE UNIQUE INDEX gmx_copy_follows_one ON gmx_copy_follows (account_id, leader) WHERE status = 'active';
CREATE INDEX gmx_copy_follows_leader ON gmx_copy_follows (leader) WHERE status = 'active';

-- Each watched trader: read_at is null until the first read, whose positions are the starting point (never signals).
CREATE TABLE gmx_copy_leaders (
  leader      TEXT PRIMARY KEY,
  read_at     TIMESTAMPTZ,
  checked_at  TIMESTAMPTZ,
  error       TEXT
);

-- The trader's positions at the last good read (GMX's Reader, onchain): a position is one market, collateral and side.
CREATE TABLE gmx_copy_leader_positions (
  leader           TEXT NOT NULL REFERENCES gmx_copy_leaders(leader) ON DELETE CASCADE,
  market           TEXT NOT NULL,
  collateral_token TEXT NOT NULL,
  is_long          BOOLEAN NOT NULL,
  size_usd         NUMERIC(40, 0) NOT NULL, -- GMX's 30 decimals
  size_tokens      NUMERIC(60, 0) NOT NULL,
  collateral       NUMERIC(60, 0) NOT NULL,
  increased_at     BIGINT NOT NULL,
  PRIMARY KEY (leader, market, collateral_token, is_long)
);

-- A followed trader's open or close (public facts read from GMX's contracts, not tied to an account).
CREATE TABLE gmx_copy_signals (
  id               BIGSERIAL PRIMARY KEY,
  leader           TEXT NOT NULL,
  kind             TEXT NOT NULL CHECK (kind IN ('open', 'close')),
  market           TEXT NOT NULL,
  symbol           TEXT,                     -- null when the market isn't one RektBull trades (copy it on GMX itself)
  name             TEXT,                     -- GMX's name for the market (e.g. ETH/USD [WETH-USDC])
  collateral_token TEXT NOT NULL,
  is_long          BOOLEAN NOT NULL,
  size_usd         NUMERIC(20, 2) NOT NULL,  -- the position's size when opened, or before it closed
  entry_price      NUMERIC(40, 12),          -- the trader's average entry, in dollars
  leverage         NUMERIC(10, 2),           -- size over collateral at GMX's prices then; null when they couldn't be read
  opened_at        BIGINT NOT NULL,          -- GMX's increasedAtTime of the position read (one open, one close per position)
  seen_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  alerted_at       TIMESTAMPTZ,              -- set once its alerts are queued; until then each pass tries again (for an hour)
  UNIQUE (leader, market, collateral_token, is_long, kind, opened_at)
);
CREATE INDEX gmx_copy_signals_leader ON gmx_copy_signals (leader, seen_at DESC);
CREATE INDEX gmx_copy_signals_unalerted ON gmx_copy_signals (leader) WHERE alerted_at IS NULL;
