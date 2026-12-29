-- A copy's GMX stop-loss whose transaction can never place it (refused onchain, or another transaction of the key took
-- its nonce) is signed again, at most GMX_STOP_ATTEMPTS more times (src/gmx/auto.js stopAgain): each attempt is its own
-- intent at the signing service (gmx:<id>:<attempt>), which signs one transaction per intent. stop_gave_up_at is set
-- when the attempts ran out with the copy still open: no new copy of the account is opened for a day after.
-- nonce_gone_at: when its nonce was first seen used with no receipt for it and no stop-loss of its own on GMX (a taken
-- nonce signs it again only once that has held for 15 minutes, so a node behind never makes it placed twice).
ALTER TABLE gmx_auto_intents ADD COLUMN attempt INT NOT NULL DEFAULT 0 CHECK (attempt >= 0);
ALTER TABLE gmx_auto_intents ADD COLUMN stop_gave_up_at TIMESTAMPTZ;
ALTER TABLE gmx_auto_intents ADD COLUMN nonce_gone_at TIMESTAMPTZ;
-- stop_unresolved: given up on with its nonce taken and whether it placed its stop-loss never told from GMX. It may own
-- a stop-loss GMX holds, so no later stop-loss of the account in that market and side takes one as its own while it's set.
ALTER TABLE gmx_auto_intents ADD COLUMN stop_unresolved BOOLEAN NOT NULL DEFAULT false;
-- order_tx: the transaction that created a stop-loss's order on GMX (its own, or, found by its nonce, the key's one that
-- used it), carried to its cancel: the signing service cancels only an order one of its own stop-losses created.
ALTER TABLE gmx_auto_intents ADD COLUMN order_tx TEXT;
-- position_checked_at: when a placed stop-loss's copy was read back with something of it left, or found closed and its
-- cancel queued. A stop-loss mined after the user closed and reopened the position by hand rests on the new one, which GMX
-- doesn't cancel: it's read once placed, and again each pass until a read can tell.
ALTER TABLE gmx_auto_intents ADD COLUMN position_checked_at TIMESTAMPTZ;
