-- How each change in a followed Hyperliquid trader's positions was seen (hyperliquid/copy.js, copyStream.js): by the
-- trades feed, which times the trader's own trade, or by the poll. The copy's delay is measured from that trade.
CREATE TABLE hl_copy_seen (
  id        BIGSERIAL PRIMARY KEY,
  leader    TEXT NOT NULL,
  coin      TEXT NOT NULL,
  side      TEXT NOT NULL CHECK (side IN ('long', 'short')),
  change    TEXT NOT NULL CHECK (change IN ('open', 'close')),
  via       TEXT NOT NULL CHECK (via IN ('stream', 'poll')),
  trade_at  TIMESTAMPTZ,                       -- the trader's trade, as Hyperliquid's feed timed it (the feed only)
  seen_at   TIMESTAMPTZ NOT NULL DEFAULT now() -- when RektBull's read showed it
);
CREATE INDEX hl_copy_seen_at ON hl_copy_seen (seen_at DESC);
-- Public facts, not tied to an account: deleted after 35 days (privacy/retention.js); a copy then keeps no link.
ALTER TABLE hl_copy_trades ADD COLUMN open_seen BIGINT REFERENCES hl_copy_seen(id) ON DELETE SET NULL,
  ADD COLUMN close_seen BIGINT REFERENCES hl_copy_seen(id) ON DELETE SET NULL;
