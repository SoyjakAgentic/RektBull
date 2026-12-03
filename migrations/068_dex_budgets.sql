-- Copy budgets in DEX pools on Ethereum, Arbitrum, Base and BNB Chain (docs/BUDGET_ORDERS.md, "DEX pools";
-- docs/SNIPER.md, "Copy buys on any venue"): the trade service's copy of each budget in RektBull's DEX Budgets
-- contract, and the settings only the service keeps. The limits, the ceiling, the pool depth, the price impact, the
-- checker and the floor are the contract's.

CREATE TABLE dex_budgets (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id       BIGINT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  chain            TEXT NOT NULL CHECK (chain IN ('ethereum', 'arbitrum', 'base', 'bsc')),
  contract         TEXT NOT NULL,                 -- RektBullDexBudgets on that chain
  budget_id        NUMERIC(78),                   -- the contract's id, once the user's openBudget landed
  owner            TEXT NOT NULL,
  executor         TEXT NOT NULL,
  checker          TEXT NOT NULL,                 -- the checks service's key, which signs every buy and sale
  quote            TEXT NOT NULL,                 -- the wrapped native coin, USDC or USDT
  quote_symbol     TEXT NOT NULL,
  quote_decimals   SMALLINT NOT NULL,
  -- The onchain limits, as opened (the quote asset's smallest units; seconds; basis points).
  per_trade        NUMERIC(78) NOT NULL,
  period_max       NUMERIC(78) NOT NULL,
  period_secs      INTEGER NOT NULL,
  max_buys         SMALLINT NOT NULL,
  total_max        NUMERIC(78) NOT NULL,
  max_mcap         NUMERIC(78) NOT NULL,
  min_liquidity    NUMERIC(78) NOT NULL,
  max_impact_bps   INTEGER NOT NULL,
  max_loss_bps     INTEGER NOT NULL,
  valid_until      TIMESTAMPTZ NOT NULL,
  -- The service's own settings, changed at any time without a signature.
  max_slip_pct     NUMERIC NOT NULL DEFAULT 10 CHECK (max_slip_pct >= 0 AND max_slip_pct <= 100), -- the most a copy pays over the copied wallet's price
  take_profit_x    NUMERIC NOT NULL DEFAULT 2 CHECK (take_profit_x > 1),
  stop_loss_pct    NUMERIC CHECK (stop_loss_pct IS NULL OR (stop_loss_pct > 0 AND stop_loss_pct <= 100)),
  max_hold_hours   NUMERIC CHECK (max_hold_hours IS NULL OR max_hold_hours > 0),
  state            TEXT NOT NULL DEFAULT 'prepared' CHECK (state IN ('prepared', 'open', 'cancelled', 'expired')),
  open_tx          TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  confirmed_at     TIMESTAMPTZ,
  closed_at        TIMESTAMPTZ,
  UNIQUE (chain, contract, budget_id)
);
CREATE INDEX dex_budgets_open ON dex_budgets (chain, state) WHERE state = 'open';
CREATE INDEX dex_budgets_account ON dex_budgets (account_id, created_at DESC);

-- What a budget holds of one coin in the user's hold (the contract's Position, copied), and the pool it trades in.
CREATE TABLE dex_budget_positions (
  id               BIGSERIAL PRIMARY KEY,
  budget_id        UUID NOT NULL REFERENCES dex_budgets(id) ON DELETE CASCADE,
  account_id       BIGINT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  chain            TEXT NOT NULL,
  owner            TEXT NOT NULL,
  token            TEXT NOT NULL,
  symbol           TEXT,
  decimals         SMALLINT NOT NULL DEFAULT 18,
  route            JSONB NOT NULL,                -- the contract's Route: { venue, fee, tickSpacing, native }
  pool             TEXT,
  quote            TEXT NOT NULL,
  cost             NUMERIC(78) NOT NULL DEFAULT 0,
  amount           NUMERIC(78) NOT NULL DEFAULT 0,
  opened_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  state            TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'closed', 'withdrawn')),
  exit_reason      TEXT,
  last_value       NUMERIC(78),
  last_error       TEXT,
  next_attempt_at  TIMESTAMPTZ,
  closed_at        TIMESTAMPTZ,
  copy_wallet      TEXT,
  sell_requested   TEXT,
  UNIQUE (chain, owner, token)
);
CREATE INDEX dex_budget_positions_open ON dex_budget_positions (state) WHERE state = 'open';
CREATE INDEX dex_budget_positions_copy ON dex_budget_positions (chain, copy_wallet, token) WHERE copy_wallet IS NOT NULL AND state = 'open';

-- Every buy and sale the executor signed, recorded before it was sent.
CREATE TABLE dex_budget_trades (
  id               BIGSERIAL PRIMARY KEY,
  budget_id        UUID NOT NULL REFERENCES dex_budgets(id) ON DELETE CASCADE,
  position_id      BIGINT REFERENCES dex_budget_positions(id) ON DELETE SET NULL,
  chain            TEXT NOT NULL,
  side             TEXT NOT NULL CHECK (side IN ('buy', 'sell')),
  token            TEXT NOT NULL,
  route            JSONB NOT NULL,
  amount_in        NUMERIC(78) NOT NULL,
  min_out          NUMERIC(78) NOT NULL,
  reason           TEXT,
  tx_hash          TEXT NOT NULL UNIQUE,
  nonce            INTEGER,
  raw_tx           TEXT,
  sent_via         TEXT NOT NULL DEFAULT 'public',
  relays           JSONB,
  public_at        TIMESTAMPTZ,
  state            TEXT NOT NULL DEFAULT 'sent' CHECK (state IN ('sent', 'landed', 'failed')),
  result           JSONB,
  error            TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX dex_budget_trades_sent ON dex_budget_trades (chain, state) WHERE state = 'sent';

-- A followed wallet's buy someone copies with a DEX budget: the pools it bought in and the price it paid, then bought
-- or skipped, once.
CREATE TABLE dex_copy_signals (
  id          BIGSERIAL PRIMARY KEY,
  chain       TEXT NOT NULL,
  wallet      TEXT NOT NULL,
  token       TEXT NOT NULL,
  tx_hash     TEXT NOT NULL,
  pools       JSONB,                              -- the pools the wallet's transaction swapped in (addresses; v4 pool ids)
  usd_per_coin NUMERIC,                           -- what the wallet paid for one whole coin, in dollars (the tracker's reading)
  state       TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'bought', 'skipped')),
  checks      JSONB,
  reason      TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  fired_at    TIMESTAMPTZ,
  UNIQUE (chain, tx_hash, token)
);
CREATE INDEX dex_copy_signals_pending ON dex_copy_signals (created_at) WHERE state = 'pending';
