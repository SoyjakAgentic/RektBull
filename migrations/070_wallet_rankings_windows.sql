-- Wallet rankings over 24 hours, 7, 30 and 90 days (services/walletRankings.js, docs/WALLET_TRACKER.md "Top wallets").
-- Per wallet and day (kept 100 days, was 35) and per wallet and hour (kept 2 days, for the 24-hour board):
--   won, lost      what the closed positions that made money made, and what those that lost lost (the profit factor)
--   hold_s, timed  seconds from a position's first buy to its close, summed, and how many were timed (the average hold)
--   copy_*         what a copier would have made: the same money, bought and sold at the first price on the coin at
--                  least a few seconds after the wallet's own trade; copy_coins counts the positions worked out
--   marked         positions still open after 7 days, closed at the last price RektBull saw for the coin
ALTER TABLE wallet_pnl_daily
  ADD COLUMN won           BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN lost          BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN hold_s        BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN timed         INT NOT NULL DEFAULT 0,
  ADD COLUMN copy_realised BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN copy_cost     BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN copy_coins    INT NOT NULL DEFAULT 0,
  ADD COLUMN marked        INT NOT NULL DEFAULT 0;

CREATE TABLE wallet_pnl_hourly (
  chain         TEXT NOT NULL,
  wallet        TEXT NOT NULL,
  hour          TIMESTAMPTZ NOT NULL,
  realised      BIGINT NOT NULL DEFAULT 0,
  cost          BIGINT NOT NULL DEFAULT 0,
  proceeds      BIGINT NOT NULL DEFAULT 0,
  coins         INT NOT NULL DEFAULT 0,
  wins          INT NOT NULL DEFAULT 0,
  losses        INT NOT NULL DEFAULT 0,
  snipes        INT NOT NULL DEFAULT 0,
  best          BIGINT NOT NULL DEFAULT 0,
  won           BIGINT NOT NULL DEFAULT 0,
  lost          BIGINT NOT NULL DEFAULT 0,
  hold_s        BIGINT NOT NULL DEFAULT 0,
  timed         INT NOT NULL DEFAULT 0,
  copy_realised BIGINT NOT NULL DEFAULT 0,
  copy_cost     BIGINT NOT NULL DEFAULT 0,
  copy_coins    INT NOT NULL DEFAULT 0,
  marked        INT NOT NULL DEFAULT 0,
  PRIMARY KEY (chain, wallet, hour)
);
CREATE INDEX wallet_pnl_hourly_hour ON wallet_pnl_hourly (chain, hour);
