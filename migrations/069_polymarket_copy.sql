-- Copy trading on Polymarket (src/polymarket/copy.js, docs/POLYMARKET.md "Copy trading"), and automatic AI entries
-- placed by the trade service (the only service with RektBull's Session Key) instead of the worker.

-- A researched forecast's plan for automatic entries: the worker writes it, the trade service places it once.
ALTER TABLE ai_forecasts ADD COLUMN auto_plan JSONB;
ALTER TABLE ai_forecasts ADD COLUMN auto_done_at TIMESTAMPTZ;
CREATE INDEX ai_forecasts_auto_pending ON ai_forecasts (created_at) WHERE auto_plan IS NOT NULL AND auto_done_at IS NULL;

-- Whether a Session Key places the AI's entries; a user can use it for copying only.
ALTER TABLE polymarket_sessions ADD COLUMN ai_entries BOOLEAN NOT NULL DEFAULT true;

-- One user following one Polymarket trader: alerts, one-tap copies, and (with a Session Key) automatic copies.
CREATE TABLE polymarket_copy_follows (
  id              UUID PRIMARY KEY,
  account_id      BIGINT NOT NULL REFERENCES accounts(id),
  leader          TEXT NOT NULL CHECK (leader ~ '^0x[0-9a-f]{40}$'), -- the trader's Polymarket wallet (public)
  label           TEXT,
  automatic       BOOLEAN NOT NULL DEFAULT false,      -- copied by RektBull's Session Key, within the key's limits
  alerts          BOOLEAN NOT NULL DEFAULT true,       -- each trade sent to the user's alert channels
  order_usd       NUMERIC(14, 2) NOT NULL CHECK (order_usd > 0), -- each copied buy
  max_over_cents  NUMERIC(6, 2) NOT NULL DEFAULT 3 CHECK (max_over_cents >= 0 AND max_over_cents <= 20),
  follow_sells    BOOLEAN NOT NULL DEFAULT true,       -- sell what copying bought when the trader sells
  min_hours_left  NUMERIC(8, 2) NOT NULL DEFAULT 24 CHECK (min_hours_left >= 0),
  min_leader_usd  NUMERIC(14, 2) NOT NULL DEFAULT 20 CHECK (min_leader_usd >= 0),
  status          TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'stopped')),
  stop_reason     TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  stopped_at      TIMESTAMPTZ
);
CREATE UNIQUE INDEX polymarket_copy_follows_one ON polymarket_copy_follows (account_id, leader) WHERE status = 'active';
CREATE INDEX polymarket_copy_follows_leader ON polymarket_copy_follows (leader) WHERE status = 'active';

-- Each watched trader: trades after `since` (unix seconds) are new; what they did before the first follow isn't copied.
CREATE TABLE polymarket_copy_leaders (
  leader      TEXT PRIMARY KEY,
  since       BIGINT NOT NULL,
  read_at     TIMESTAMPTZ,
  checked_at  TIMESTAMPTZ,
  error       TEXT
);

-- A followed trader's trade (public facts from Polymarket's Data API, not tied to an account): one row per
-- transaction, outcome and side, their fills added up.
CREATE TABLE polymarket_copy_signals (
  id           BIGSERIAL PRIMARY KEY,
  leader       TEXT NOT NULL,
  side         TEXT NOT NULL CHECK (side IN ('BUY', 'SELL')),
  token_id     TEXT NOT NULL,
  condition_id TEXT,
  slug         TEXT,
  event_slug   TEXT,
  title        TEXT,
  outcome      TEXT,
  price        NUMERIC(10, 6) NOT NULL,                -- the average price of its fills
  shares       NUMERIC(20, 6) NOT NULL,
  usd          NUMERIC(20, 6) NOT NULL,
  traded_at    BIGINT NOT NULL,                        -- block time, unix seconds
  tx_hash      TEXT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (leader, tx_hash, token_id, side)
);
CREATE INDEX polymarket_copy_signals_leader ON polymarket_copy_signals (leader, created_at DESC);

-- Each automatic copy (or why not): buys within the Session Key's limits, sells only of what copying bought.
CREATE TABLE polymarket_copy_orders (
  id             UUID PRIMARY KEY,
  account_id     BIGINT NOT NULL REFERENCES accounts(id),
  follow_id      UUID NOT NULL REFERENCES polymarket_copy_follows(id),
  session_id     UUID REFERENCES polymarket_sessions(id),
  signal_id      BIGINT REFERENCES polymarket_copy_signals(id) ON DELETE SET NULL,
  side           TEXT NOT NULL CHECK (side IN ('BUY', 'SELL')),
  market         TEXT,
  asset_id       TEXT NOT NULL,
  outcome        TEXT,
  amount_usd     NUMERIC(14, 2),                       -- a buy: what it may spend
  shares         NUMERIC(20, 6),                       -- a sale: what it sells
  price_limit    NUMERIC(10, 6),                       -- a buy's highest price, a sale's lowest
  status         TEXT NOT NULL DEFAULT 'sending' CHECK (status IN ('sending', 'filled', 'unfilled', 'refused', 'failed', 'skipped')),
  clob_order_id  TEXT,
  order_hash     TEXT,
  filled_usd     NUMERIC(14, 4),
  filled_shares  NUMERIC(20, 6),
  error          TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (follow_id, signal_id)
);
CREATE INDEX polymarket_copy_orders_account ON polymarket_copy_orders (account_id, created_at DESC);
CREATE INDEX polymarket_copy_orders_hash ON polymarket_copy_orders (lower(order_hash));
CREATE INDEX polymarket_copy_orders_session ON polymarket_copy_orders (session_id, created_at);

-- One-tap copies: orders the user's own wallet signs, from a followed trader's trade.
ALTER TABLE polymarket_orders DROP CONSTRAINT polymarket_orders_source_check;
ALTER TABLE polymarket_orders ADD CONSTRAINT polymarket_orders_source_check CHECK (source IN ('user', 'rule', 'auto', 'copy'));
ALTER TABLE polymarket_orders ADD COLUMN copy_signal_id BIGINT;
