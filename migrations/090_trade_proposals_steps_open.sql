-- A one-by-one EVM trade reported as soon as its own step is sent (public/trade.js), before the steps after it (a
-- conversion out of VIRTUAL or BNB, a fee transfer): steps_open while the page may still report those steps' hashes.
-- The trade service waits for them (POST /v1/trading/proposals/:id/steps closes it) at most STEP_WAIT_MINUTES
-- (trade/positions.js), then settles on what was reported, so a page left mid-run still has its trade settled.
ALTER TABLE trade_proposals ADD COLUMN steps_open BOOLEAN NOT NULL DEFAULT false;
