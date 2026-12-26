-- The daily KMS check's results (src/hyperliquid/agentKeyAudit.js; second audit of the signing service, SG2-4), in a
-- schema of their own that only the check's own database role writes (rektbull_kms_audit, docs/DEPLOY.md): the app's
-- database user (the API, the worker's other jobs, the trade service) can't write a day as checked, nor mark its alert
-- sent. It replaces kms_audit_runs, which that user could write.
-- Made afresh (this runs once per database; a test database that drops only the public schema runs it again).
DROP SCHEMA IF EXISTS kms_audit CASCADE;
CREATE SCHEMA kms_audit;
CREATE TABLE kms_audit.runs (
  day          DATE PRIMARY KEY,          -- the UTC day checked
  checked_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  kms_count    INTEGER NOT NULL,
  logged_count INTEGER NOT NULL,
  kms_by_key   JSONB NOT NULL DEFAULT '{}', -- KMS's uses that day, per key version (summed over the days before)
  unmatched    JSONB NOT NULL DEFAULT '[]', -- keys used more often in KMS's audit log than the signing service logged
  error        TEXT,
  notified_at  TIMESTAMPTZ                  -- when the owners were alerted of what was unmatched (retried until then)
);
DROP TABLE kms_audit_runs;

-- Its rights: deploy/db-grants.sql.
