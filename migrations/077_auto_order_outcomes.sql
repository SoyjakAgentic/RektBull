-- Automatic trading's off-chain limits (audit B): an order whose answer was lost after it was sent is 'unknown', not
-- 'failed', and counts against the 24-hour limit at its full amount until it's reconciled from the venue.
-- A copy's close names the copy's open, so it closes at most what that copy filled (never the user's own position).

ALTER TABLE hl_auto_intents DROP CONSTRAINT IF EXISTS hl_auto_intents_status_check;
ALTER TABLE hl_auto_intents ADD CONSTRAINT hl_auto_intents_status_check
  CHECK (status IN ('queued', 'sending', 'done', 'failed', 'cancelled', 'unknown'));
ALTER TABLE hl_auto_intents ADD COLUMN close_of UUID REFERENCES hl_auto_intents(id); -- a copy's close: the open it closes
CREATE INDEX hl_auto_intents_unknown ON hl_auto_intents (finished_at) WHERE status = 'unknown';

ALTER TABLE aster_auto_intents DROP CONSTRAINT IF EXISTS aster_auto_intents_status_check;
ALTER TABLE aster_auto_intents ADD CONSTRAINT aster_auto_intents_status_check
  CHECK (status IN ('queued', 'sending', 'done', 'failed', 'cancelled', 'unknown'));
ALTER TABLE aster_auto_intents ADD COLUMN close_of UUID REFERENCES aster_auto_intents(id);
CREATE INDEX aster_auto_intents_unknown ON aster_auto_intents (finished_at) WHERE status = 'unknown';

ALTER TABLE polymarket_auto_orders DROP CONSTRAINT IF EXISTS polymarket_auto_orders_status_check;
ALTER TABLE polymarket_auto_orders ADD CONSTRAINT polymarket_auto_orders_status_check
  CHECK (status IN ('sending', 'filled', 'unfilled', 'refused', 'failed', 'unknown'));
ALTER TABLE polymarket_auto_orders ADD COLUMN unknown_at TIMESTAMPTZ; -- when its outcome became unknown (reconciled after)

ALTER TABLE polymarket_copy_orders DROP CONSTRAINT IF EXISTS polymarket_copy_orders_status_check;
ALTER TABLE polymarket_copy_orders ADD CONSTRAINT polymarket_copy_orders_status_check
  CHECK (status IN ('sending', 'filled', 'unfilled', 'refused', 'failed', 'skipped', 'unknown'));
ALTER TABLE polymarket_copy_orders ADD COLUMN unknown_at TIMESTAMPTZ;
