-- Budgets on BNB Chain and Base (docs/BUDGET_ORDERS.md, "BNB Chain and Base"; docs/SNIPER.md): the trade service's
-- copy of each budget in RektBull's Meme Budgets contract, and the settings only the service keeps (the take-profit,
-- the stop-loss above the contract's floor, the time limit). The limits, the ceiling and the floor are the contract's.

CREATE TABLE meme_budgets (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id       BIGINT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  chain            TEXT NOT NULL CHECK (chain IN ('base', 'bsc')),
  contract         TEXT NOT NULL,                 -- RektBullMemeBudgets on that chain
  budget_id        NUMERIC(78),                   -- the contract's id, once the user's openBudget landed
  owner            TEXT NOT NULL,                 -- the user's wallet
  executor         TEXT NOT NULL,
  quote            TEXT NOT NULL,                 -- WBNB, WETH or VIRTUAL
  quote_symbol     TEXT NOT NULL,
  kind             TEXT NOT NULL CHECK (kind IN ('snipe', 'copy')),
  -- The onchain limits, as opened (the quote asset's smallest units; seconds; basis points).
  per_trade        NUMERIC(78) NOT NULL,
  period_max       NUMERIC(78) NOT NULL,
  period_secs      INTEGER NOT NULL,
  max_buys         SMALLINT NOT NULL,
  total_max        NUMERIC(78) NOT NULL,
  max_mcap         NUMERIC(78) NOT NULL,
  max_loss_bps     INTEGER NOT NULL,
  valid_until      TIMESTAMPTZ NOT NULL,
  -- The service's own settings, changed at any time without a signature (the contract's floor applies to every sale).
  take_profit_x    NUMERIC NOT NULL DEFAULT 2 CHECK (take_profit_x > 1),
  stop_loss_pct    NUMERIC CHECK (stop_loss_pct IS NULL OR (stop_loss_pct > 0 AND stop_loss_pct <= 100)),
  max_hold_hours   NUMERIC CHECK (max_hold_hours IS NULL OR max_hold_hours > 0),
  state            TEXT NOT NULL DEFAULT 'prepared' CHECK (state IN ('prepared', 'open', 'cancelled', 'expired')),
  open_tx          TEXT,
  last_error       TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  confirmed_at     TIMESTAMPTZ,
  closed_at        TIMESTAMPTZ,
  UNIQUE (chain, contract, budget_id)
);
CREATE INDEX meme_budgets_open ON meme_budgets (chain, kind, state) WHERE state = 'open';
CREATE INDEX meme_budgets_account ON meme_budgets (account_id, created_at DESC);

-- What a budget holds of one coin in the user's hold (the contract's Position, copied).
CREATE TABLE meme_budget_positions (
  id               BIGSERIAL PRIMARY KEY,
  budget_id        UUID NOT NULL REFERENCES meme_budgets(id) ON DELETE CASCADE,
  account_id       BIGINT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  chain            TEXT NOT NULL,
  owner            TEXT NOT NULL,
  token            TEXT NOT NULL,
  symbol           TEXT,
  decimals         SMALLINT NOT NULL DEFAULT 18,
  venue            SMALLINT NOT NULL,             -- the contract's venue: 1 four.meme's curve, 2 v2 pool, 3 Virtuals' curve, 4 Clanker's v4 pool
  quote            TEXT NOT NULL,
  cost             NUMERIC(78) NOT NULL DEFAULT 0, -- what the coins held cost (the fee included)
  amount           NUMERIC(78) NOT NULL DEFAULT 0,
  opened_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  state            TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'closed', 'withdrawn')),
  exit_reason      TEXT,
  last_value       NUMERIC(78),                   -- what a sale of it all would bring the user now, at the last look
  last_error       TEXT,
  next_attempt_at  TIMESTAMPTZ,
  closed_at        TIMESTAMPTZ,
  copy_wallet      TEXT,
  sell_requested   TEXT,
  UNIQUE (chain, owner, token)
);
CREATE INDEX meme_budget_positions_open ON meme_budget_positions (state) WHERE state = 'open';
CREATE INDEX meme_budget_positions_copy ON meme_budget_positions (chain, copy_wallet, token) WHERE copy_wallet IS NOT NULL AND state = 'open';

-- Every buy and sale the executor signed, recorded before it was sent.
CREATE TABLE meme_budget_trades (
  id               BIGSERIAL PRIMARY KEY,
  budget_id        UUID NOT NULL REFERENCES meme_budgets(id) ON DELETE CASCADE,
  position_id      BIGINT REFERENCES meme_budget_positions(id) ON DELETE SET NULL,
  chain            TEXT NOT NULL,
  side             TEXT NOT NULL CHECK (side IN ('buy', 'sell')),
  token            TEXT NOT NULL,
  venue            SMALLINT NOT NULL,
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
  result           JSONB,                         -- the contract's BudgetBought / BudgetSold event, once it landed
  error            TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX meme_budget_trades_sent ON meme_budget_trades (chain, state) WHERE state = 'sent';

-- Coins close to graduating (four.meme to PancakeSwap, Virtuals to Uniswap), checked before they graduate.
CREATE TABLE meme_snipe_candidates (
  chain            TEXT NOT NULL,
  token            TEXT NOT NULL,
  symbol           TEXT,
  launchpad        TEXT NOT NULL,
  progress_pct     NUMERIC,
  state            TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'passed', 'failed', 'skipped', 'sniped')),
  checks           JSONB,
  reason           TEXT,
  checked_at       TIMESTAMPTZ,
  graduated_at     TIMESTAMPTZ,
  recheck          JSONB,
  mcap_at_graduation NUMERIC(78),                 -- in the quote asset: the pool's price times the supply, as read at graduation
  fired_at         TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (chain, token)
);
CREATE INDEX meme_snipe_candidates_state ON meme_snipe_candidates (state, created_at);

-- A followed wallet's buy on BNB Chain or Base that someone copies automatically: checked, then bought or skipped, once.
CREATE TABLE meme_copy_signals (
  id          BIGSERIAL PRIMARY KEY,
  chain       TEXT NOT NULL,
  wallet      TEXT NOT NULL,
  token       TEXT NOT NULL,
  tx_hash     TEXT NOT NULL,
  state       TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'bought', 'skipped')),
  checks      JSONB,
  reason      TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  fired_at    TIMESTAMPTZ,
  UNIQUE (chain, tx_hash, token)
);
CREATE INDEX meme_copy_signals_pending ON meme_copy_signals (created_at) WHERE state = 'pending';
