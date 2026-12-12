-- Which HIP-3 dexes a trader's last read covered (their positions there, even none, are in the snapshot). NULL: read before
-- dexes were tracked, so Hyperliquid's own perps only. A dex read for the first time is a starting point, never copied.
ALTER TABLE hl_copy_leaders ADD COLUMN read_dexes TEXT[];
