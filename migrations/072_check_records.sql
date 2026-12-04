-- The Opus 5.5 audit (3 December 2026): checker signatures used once, and their records.
-- The order program's once-only record of each checker signature a DEX trade uses (Opus 5.5 audit, OS-2 and OS-3):
-- dex_buy and dex_sell make it (the executor pays its rent); the trade service closes it once its deadline has passed,
-- the rent back to the executor.
ALTER TABLE sol_budget_trades
  ADD COLUMN check_record    TEXT,
  ADD COLUMN check_deadline  TIMESTAMPTZ,
  ADD COLUMN check_closed_at TIMESTAMPTZ;
CREATE INDEX sol_budget_trades_check_open ON sol_budget_trades (check_deadline) WHERE check_record IS NOT NULL AND check_closed_at IS NULL;

-- An EVM coin's raw amounts can pass 10^30 (18 decimals): the checks service's record holds any uint256.
ALTER TABLE check_decisions
  ALTER COLUMN amount TYPE NUMERIC(78),
  ALTER COLUMN min_out TYPE NUMERIC(78);
