-- Automatic and copy trading on Aster (src/aster/auto.js, docs/ASTER.md; the owner's exception of 30 November 2026).

-- The user's approval of RektBull's Aster key, with their limits (enforced by the trade service, not by Aster).
CREATE TABLE aster_auto_grants (
  id              UUID PRIMARY KEY,
  account_id      BIGINT NOT NULL REFERENCES accounts(id),
  wallet          TEXT NOT NULL,             -- the user's Aster account (their EVM wallet, lowercase)
  agent_address   TEXT NOT NULL,             -- RektBull's key the user approved
  ip_whitelist    TEXT NOT NULL,             -- the addresses Aster accepts it from (the trade service's own)
  valid_until     TIMESTAMPTZ NOT NULL,      -- the expiry the user signed
  max_trade_usd   NUMERIC NOT NULL CHECK (max_trade_usd > 0),
  max_day_usd     NUMERIC NOT NULL CHECK (max_day_usd > 0),
  max_leverage    INTEGER NOT NULL CHECK (max_leverage BETWEEN 1 AND 50),
  markets         TEXT[],                    -- NULL: any market deep enough for automatic trading
  country         TEXT,                      -- where the user was last seen (region blocks: the venue can't check RektBull's servers)
  seen_at         TIMESTAMPTZ,
  status          TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked', 'expired')),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_at        TIMESTAMPTZ
);
CREATE UNIQUE INDEX aster_auto_grants_one_active ON aster_auto_grants (account_id) WHERE status = 'active';

-- Copy trading follows a Hyperliquid trader (hl_copy_follows) into either venue: the user's Hyperliquid account, or
-- their Aster account (the trader's coin, as its USDT perp on Aster).
ALTER TABLE hl_copy_follows ADD COLUMN venue TEXT NOT NULL DEFAULT 'hyperliquid' CHECK (venue IN ('hyperliquid', 'aster'));
DROP INDEX hl_copy_follows_one;
CREATE UNIQUE INDEX hl_copy_follows_one ON hl_copy_follows (account_id, leader, venue) WHERE status = 'active';

-- One automatic order on Aster: open a long or short, or close a position.
CREATE TABLE aster_auto_intents (
  id              UUID PRIMARY KEY,
  account_id      BIGINT NOT NULL REFERENCES accounts(id),
  grant_id        UUID NOT NULL REFERENCES aster_auto_grants(id),
  symbol          TEXT NOT NULL,             -- Aster's market, e.g. BTCUSDT
  side            TEXT NOT NULL CHECK (side IN ('long', 'short', 'close')),
  size_usd        NUMERIC,                   -- opens: the position's size (notional), not the margin
  leverage        INTEGER,
  stop_loss_pct   NUMERIC,
  take_profit_pct NUMERIC,
  source          TEXT NOT NULL CHECK (source IN ('user', 'agent')), -- agent: RektBull decided it (copy trading)
  reason          TEXT,
  follow_id       UUID REFERENCES hl_copy_follows(id),
  status          TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sending', 'done', 'failed', 'cancelled')),
  result          JSONB,
  filled_usd      NUMERIC,
  error           TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at     TIMESTAMPTZ
);
CREATE INDEX aster_auto_intents_queued ON aster_auto_intents (created_at) WHERE status = 'queued';
CREATE INDEX aster_auto_intents_account ON aster_auto_intents (account_id, created_at DESC);

-- A copy on Aster points at its Aster orders (a copy on Hyperliquid keeps open_intent / close_intent).
ALTER TABLE hl_copy_trades
  ADD COLUMN aster_open_intent UUID REFERENCES aster_auto_intents(id),
  ADD COLUMN aster_close_intent UUID REFERENCES aster_auto_intents(id);
