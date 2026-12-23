-- Copy trading from the onchain fill (docs/POLYMARKET.md, "Copy trading"): a signal recorded from the OrderFilled logs the
-- live feed pushed ('fill'), and when Polymarket's Data API later showed the same trade (its check of the fill).
ALTER TABLE polymarket_copy_signals DROP CONSTRAINT polymarket_copy_signals_via_check;
ALTER TABLE polymarket_copy_signals ADD CONSTRAINT polymarket_copy_signals_via_check CHECK (via IN ('fill', 'stream', 'poll'));
ALTER TABLE polymarket_copy_signals ADD COLUMN confirmed_at TIMESTAMPTZ;
