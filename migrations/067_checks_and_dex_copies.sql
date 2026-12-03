-- The checks service (src/checks/, docs/BUDGET_ORDERS.md): every trade it was asked to sign for a DEX budget, signed or
-- refused, with the checks it ran and their sources. No personal data: budgets, coins and pools are public onchain.
CREATE TABLE check_decisions (
  id          BIGSERIAL PRIMARY KEY,
  chain       TEXT NOT NULL,
  side        TEXT,
  target      TEXT NOT NULL,                 -- the budget (a buy) or the position (a sale); on EVM, the budget's id
  coin        TEXT NOT NULL,
  venue       TEXT NOT NULL,
  pool        TEXT,
  amount      NUMERIC(30),
  min_out     NUMERIC(30),
  verdict     TEXT NOT NULL CHECK (verdict IN ('signed', 'refused')),
  reason      TEXT,
  checks      JSONB NOT NULL DEFAULT '[]',
  deadline    BIGINT,                        -- the signature's deadline (unix seconds)
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX check_decisions_created ON check_decisions (created_at);

-- Solana copy buys on DEX pools and launchpads (docs/SNIPER.md, "Copy buys on any venue"): where the copied wallet
-- bought (its venue, its pool, and its swap, which the copy reuses with the budget's accounts).
ALTER TABLE copy_signals
  ADD COLUMN venue    TEXT,
  ADD COLUMN pool     TEXT,
  ADD COLUMN template JSONB;

-- A position on a DEX pool or launchpad: its venue (solanaDex.js's name) and the swap it was bought with (sales on a
-- venue whose swap can be turned around reuse it).
ALTER TABLE sol_budget_positions DROP CONSTRAINT sol_budget_positions_venue_check;
ALTER TABLE sol_budget_positions ADD CONSTRAINT sol_budget_positions_venue_check CHECK (venue IN ('pumpswap', 'curve', 'dex'));
ALTER TABLE sol_budget_positions
  ADD COLUMN dex_venue    TEXT,
  ADD COLUMN dex_template JSONB;

-- A budget's checker (the checks service's key, when it may trade on DEX pools) and the least depth of a DEX pool.
ALTER TABLE sol_budgets
  ADD COLUMN checker       TEXT,
  ADD COLUMN min_liquidity NUMERIC(20) NOT NULL DEFAULT 0;
