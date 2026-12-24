-- Each try of a copy order (#220 review): set when the order is recorded and again when a later try takes it over
-- (retrySales), so a sender's own later writes (its hash, signed_at, its result) land only on the try it started.
ALTER TABLE polymarket_copy_orders ADD COLUMN attempt UUID;
