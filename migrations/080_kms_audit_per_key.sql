-- The daily KMS audit (src/hyperliquid/agentKeyAudit.js) counts per key from the first key on, so a signature logged
-- just before UTC midnight and signed just after is counted once; and retries an alert it couldn't send.
ALTER TABLE kms_audit_runs
  ADD COLUMN kms_by_key  JSONB NOT NULL DEFAULT '{}', -- KMS's signatures that day, per key version (summed over the days before)
  ADD COLUMN notified_at TIMESTAMPTZ;                 -- when the owners were alerted of what was unmatched (retried until then)

-- Days checked before this have no per-key counts to sum: the next passes check them again, oldest first.
UPDATE kms_audit_runs SET error = 'checked again with per-key counts (migration 080)' WHERE error IS NULL;
