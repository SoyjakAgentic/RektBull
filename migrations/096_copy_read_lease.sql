-- One read of a followed trader at a time (the poll's or the live feed's), held as a lease on the trader's row instead of
-- an advisory lock on a connection kept for the whole read (#203 review): the read itself needs other connections from
-- the same pool. A lease a stopped process held lapses after lib/readLease.js's LEASE_S.
ALTER TABLE hl_copy_leaders ADD COLUMN reading_until TIMESTAMPTZ, ADD COLUMN reading_by UUID;
ALTER TABLE polymarket_copy_leaders ADD COLUMN reading_until TIMESTAMPTZ, ADD COLUMN reading_by UUID;
