-- A copied Polymarket sale that failed on a read (positions, trades, the key, the thin-books choice) is tried again
-- (OPEN_ITEMS 9): from retry_at on, while the trader's sale is recent. NULL: never tried again.
ALTER TABLE polymarket_copy_orders ADD COLUMN retry_at TIMESTAMPTZ;
CREATE INDEX polymarket_copy_orders_retry ON polymarket_copy_orders (retry_at) WHERE retry_at IS NOT NULL AND status = 'failed';
