-- The graduation sniper (docs/SNIPER.md), on budgets in the Solana order program (docs/BUDGET_ORDERS.md).
-- A budget is the user's onchain permission: its limits, ceiling and exit rule are the program's. What's here is the
-- service's copy of it, and the settings only the service keeps (the take-profit and the time limit).

CREATE TABLE sol_budgets (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id       BIGINT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  owner            TEXT NOT NULL,                 -- the user's Solana wallet
  address          TEXT NOT NULL UNIQUE,          -- the budget account (["budget", owner, nonce])
  program          TEXT NOT NULL,
  nonce            NUMERIC(20) NOT NULL,
  executor         TEXT NOT NULL,
  kind             TEXT NOT NULL DEFAULT 'snipe' CHECK (kind IN ('snipe')),
  -- The onchain limits, as placed (lamports of wrapped SOL; seconds; basis points).
  per_trade        NUMERIC(20) NOT NULL,
  period_max       NUMERIC(20) NOT NULL,
  period_secs      INTEGER NOT NULL,
  max_buys         SMALLINT NOT NULL,
  total_max        NUMERIC(20) NOT NULL,
  max_mcap         NUMERIC(30) NOT NULL,
  max_loss_bps     INTEGER NOT NULL,
  valid_until      TIMESTAMPTZ NOT NULL,
  -- The service's own settings: changed at any time, no signature (the program's floor applies to every sale).
  take_profit_x    NUMERIC NOT NULL DEFAULT 2 CHECK (take_profit_x > 1),
  -- The service's stop-loss: sell when the value is down this far (percent). At most the onchain exit rule, which no
  -- sale can go below. NULL: 5 points above the rule (45% for the 50% rule), or 50% when the rule allows any price.
  stop_loss_pct    NUMERIC CHECK (stop_loss_pct IS NULL OR (stop_loss_pct > 0 AND stop_loss_pct <= 100)),
  max_hold_hours   NUMERIC CHECK (max_hold_hours IS NULL OR max_hold_hours > 0), -- NULL: no time limit
  state            TEXT NOT NULL DEFAULT 'prepared' CHECK (state IN ('prepared', 'open', 'cancelled', 'expired')),
  last_error       TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  confirmed_at     TIMESTAMPTZ,
  closed_at        TIMESTAMPTZ
);
CREATE INDEX sol_budgets_open ON sol_budgets (kind, state) WHERE state = 'open';
CREATE INDEX sol_budgets_account ON sol_budgets (account_id, created_at DESC);

-- What a budget holds of one coin, in the user's hold (the program's Position account, copied).
CREATE TABLE sol_budget_positions (
  id               BIGSERIAL PRIMARY KEY,
  budget_id        UUID NOT NULL REFERENCES sol_budgets(id) ON DELETE CASCADE,
  account_id       BIGINT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  owner            TEXT NOT NULL,
  mint             TEXT NOT NULL,
  symbol           TEXT,
  address          TEXT NOT NULL,                 -- the position account (["position", owner, mint])
  token_program    TEXT NOT NULL,
  decimals         SMALLINT NOT NULL,
  pool             TEXT,                          -- the PumpSwap pool it trades on
  cost             NUMERIC(20) NOT NULL DEFAULT 0, -- what the coins held cost (lamports, the fee included)
  amount           NUMERIC(30) NOT NULL DEFAULT 0,
  opened_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  state            TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'closed', 'withdrawn')),
  exit_reason      TEXT,                          -- why it's selling or sold: take_profit, stop_loss, time, meme_watch
  last_value       NUMERIC(20),                   -- what it would sell for now (lamports), at the last look
  last_error       TEXT,
  next_attempt_at  TIMESTAMPTZ,
  closed_at        TIMESTAMPTZ,
  UNIQUE (owner, mint)
);
CREATE INDEX sol_budget_positions_open ON sol_budget_positions (state) WHERE state = 'open';

-- Every buy and sale the executor sent, before it was sent.
CREATE TABLE sol_budget_trades (
  id               BIGSERIAL PRIMARY KEY,
  budget_id        UUID NOT NULL REFERENCES sol_budgets(id) ON DELETE CASCADE,
  position_id      BIGINT REFERENCES sol_budget_positions(id) ON DELETE SET NULL,
  side             TEXT NOT NULL CHECK (side IN ('buy', 'sell')),
  mint             TEXT NOT NULL,
  amount_in        NUMERIC(30) NOT NULL,
  min_out          NUMERIC(30) NOT NULL,
  reason           TEXT,
  signature        TEXT NOT NULL UNIQUE,
  last_valid_block_height BIGINT,
  sent_via         TEXT NOT NULL DEFAULT 'public',
  state            TEXT NOT NULL DEFAULT 'sent' CHECK (state IN ('sent', 'landed', 'failed')),
  result           JSONB,                         -- the program's BudgetBought / BudgetSold event, once it landed
  error            TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX sol_budget_trades_sent ON sol_budget_trades (state) WHERE state = 'sent';

-- Coins near graduation, checked before they graduate: a snipe at migration buys only those that passed.
CREATE TABLE snipe_candidates (
  mint             TEXT PRIMARY KEY,
  symbol           TEXT,
  progress_pct     NUMERIC,
  state            TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'passed', 'failed', 'skipped', 'sniped')),
  checks           JSONB,                         -- each check, with its source
  reason           TEXT,                          -- why it failed or was skipped, in plain words
  groups           JSONB,                         -- the launch-bundle groups found, and what they held when checked
  checked_at       TIMESTAMPTZ,
  pool             TEXT,
  migrated_at      TIMESTAMPTZ,
  recheck          JSONB,                         -- the checks run again at migration
  mcap_at_migration NUMERIC(30),                  -- lamports: the pool's price times the supply, as read at migration
  fired_at         TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX snipe_candidates_state ON snipe_candidates (state, created_at);
CREATE INDEX snipe_candidates_migrated ON snipe_candidates (migrated_at DESC) WHERE migrated_at IS NOT NULL;
