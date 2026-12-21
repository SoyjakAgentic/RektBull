-- A followed wallet's sale first seen at "processed" (services/solanaTracker.js), waiting for its block to be confirmed
-- before the copies that sell with that wallet are sold (#203 review). Kept here, not only in memory, so a confirmation
-- that comes after the quick wait, or after a restart, still fires its exits, once; and bound to the copies that were
-- open when the sale was seen, so a copy opened since is never sold for it.
CREATE TABLE solana_pending_sales (
  id           BIGSERIAL PRIMARY KEY,
  tx           TEXT NOT NULL,
  wallet       TEXT NOT NULL,
  token        TEXT NOT NULL,
  sale         JSONB NOT NULL,                  -- the trade as recorded (walletTracker.copySold's argument)
  positions    BIGINT[] NOT NULL DEFAULT '{}',  -- sol_budget_positions open for this wallet and coin when it was seen
  orders       BIGINT[] NOT NULL DEFAULT '{}',  -- solana_orders (sell-with-wallet stop-losses) open then
  seen_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  fired_at     TIMESTAMPTZ,                     -- confirmed: its exits fired
  dropped_at   TIMESTAMPTZ,                     -- failed, or never confirmed: nothing sold
  dropped_why  TEXT,
  UNIQUE (tx, wallet, token)
);
CREATE INDEX solana_pending_sales_open ON solana_pending_sales (seen_at) WHERE fired_at IS NULL AND dropped_at IS NULL;
