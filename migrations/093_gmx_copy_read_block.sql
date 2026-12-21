-- The Arbitrum block of a followed GMX trader's last good read (gmx/copy.js): a read from an older block (a node a block
-- behind, or the live feed and the backstop crossing) is never compared with a newer snapshot, so it can't show a
-- position that has closed since as an open, or the reverse.
ALTER TABLE gmx_copy_leaders ADD COLUMN read_block BIGINT;

-- How a signal was seen: 'feed' (the trader's position event on Arbitrum, gmx/copyStream.js) or 'poll' (the read every
-- GMX_COPY_POLL_MS, or the backstop). With opened_at (GMX's time of the open), the Health tab's delay from a trader's
-- open to RektBull's alert, by how it was seen.
ALTER TABLE gmx_copy_signals ADD COLUMN via TEXT NOT NULL DEFAULT 'poll' CHECK (via IN ('feed', 'poll'));
