-- The terms each automatic-trading grant's user signed (src/signer/terms.js): the limits and opt-ins the signing service
-- checks every order against. Kept here for the page and the trade service's own checks; the signing service keeps
-- its own copy (signer.hl_terms) and trusts only that.
ALTER TABLE hl_auto_grants ADD COLUMN terms JSONB;
ALTER TABLE hl_auto_grants ADD COLUMN terms_chain_id BIGINT;
ALTER TABLE hl_auto_grants ADD COLUMN terms_signature TEXT;
ALTER TABLE hl_auto_grants ADD COLUMN opt_ins JSONB;
ALTER TABLE hl_auto_grants ADD COLUMN terms_delivered_at TIMESTAMPTZ;
