-- A copy's close that can't be sized yet goes back to the queue (it waits up to 30 minutes for the copy's fill to be
-- readable). tried_at is when it was last tried: the queue takes orders never tried first, so waiting closes never
-- crowd out the others.
ALTER TABLE hl_auto_intents ADD COLUMN tried_at TIMESTAMPTZ;
ALTER TABLE aster_auto_intents ADD COLUMN tried_at TIMESTAMPTZ;
