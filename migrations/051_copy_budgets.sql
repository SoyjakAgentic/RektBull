-- Automatic copy buys on budgets (docs/SNIPER.md, "Copy buys"): a followed Solana wallet's buy, checked, bought for
-- each follower who switched copying on for it and has an open copy budget; sold when that wallet sells.

ALTER TABLE sol_budgets DROP CONSTRAINT sol_budgets_kind_check;
ALTER TABLE sol_budgets ADD CONSTRAINT sol_budgets_kind_check CHECK (kind IN ('snipe', 'copy'));

-- A followed wallet's buys copied automatically, with the follower's copy budget (Solana wallets only).
ALTER TABLE followed_wallets ADD COLUMN auto_copy BOOLEAN NOT NULL DEFAULT false;

-- Where a position trades: PumpSwap (a pool) or pump.fun's curve (a coin that hasn't graduated; moved to its pool once
-- it does). The wallet it copied, and a sale asked for by that wallet selling.
ALTER TABLE sol_budget_positions
  ADD COLUMN venue          TEXT NOT NULL DEFAULT 'pumpswap' CHECK (venue IN ('pumpswap', 'curve')),
  ADD COLUMN copy_wallet    TEXT,
  ADD COLUMN sell_requested TEXT;
CREATE INDEX sol_budget_positions_copy ON sol_budget_positions (copy_wallet, mint) WHERE copy_wallet IS NOT NULL AND state = 'open';

-- Each followed wallet's buy someone copies automatically, from the stream: checked, then bought or skipped, once.
CREATE TABLE copy_signals (
  id          BIGSERIAL PRIMARY KEY,
  wallet      TEXT NOT NULL,
  mint        TEXT NOT NULL,
  signature   TEXT NOT NULL,
  state       TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'bought', 'skipped')),
  checks      JSONB,
  reason      TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  fired_at    TIMESTAMPTZ,
  UNIQUE (signature, mint)
);
CREATE INDEX copy_signals_pending ON copy_signals (created_at) WHERE state = 'pending';
