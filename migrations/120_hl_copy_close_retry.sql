-- A copy whose trader closed but whose close couldn't be queued just then (a read or the database; not a refusal):
-- marked here and retried on each read of the trader, by its own copy and side, until it's queued (#271 review). The
-- trader's snapshot is saved as it is, so the other followers copy the trader's next moves as usual.
ALTER TABLE hl_copy_trades ADD COLUMN close_retry_at TIMESTAMPTZ;
CREATE INDEX hl_copy_trades_close_retry ON hl_copy_trades (follow_id) WHERE status = 'open' AND close_retry_at IS NOT NULL;
-- Once that retried close is queued, the trader may hold the coin again (a flip, or the same side reopened): that's
-- copied once the close is done, when the follower no longer holds the old copy.
ALTER TABLE hl_copy_trades ADD COLUMN reopen_pending BOOLEAN NOT NULL DEFAULT false;
CREATE INDEX hl_copy_trades_reopen_pending ON hl_copy_trades (follow_id) WHERE reopen_pending;
