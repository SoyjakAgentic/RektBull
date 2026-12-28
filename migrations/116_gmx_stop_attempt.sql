-- A copy's GMX stop-loss whose transaction can never place it (refused onchain, or another transaction of the key took
-- its nonce) is signed again, at most GMX_STOP_ATTEMPTS more times (src/gmx/auto.js stopAgain): each attempt is its own
-- intent at the signing service (gmx:<id>:<attempt>), which signs one transaction per intent. stop_gave_up_at is set
-- when the attempts ran out with the copy still open: no new copy of the account is opened for a day after.
-- nonce_gone_at: when its nonce was first seen used with no receipt for it and no stop-loss of its own on GMX (a taken
-- nonce signs it again only once that has held for 15 minutes, so a node behind never makes it placed twice).
ALTER TABLE gmx_auto_intents ADD COLUMN attempt INT NOT NULL DEFAULT 0 CHECK (attempt >= 0);
ALTER TABLE gmx_auto_intents ADD COLUMN stop_gave_up_at TIMESTAMPTZ;
ALTER TABLE gmx_auto_intents ADD COLUMN nonce_gone_at TIMESTAMPTZ;
