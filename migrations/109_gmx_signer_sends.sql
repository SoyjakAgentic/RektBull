-- GMX automatic trading: the signing service sends every transaction it signs itself and keeps it (signer/gmx.js,
-- second audit SG2-6). The trade service keeps only the hashes, never a signed transaction.
ALTER TABLE gmx_auto_intents DROP COLUMN raw;
ALTER TABLE gmx_auto_grants DROP COLUMN sweep_raw;
