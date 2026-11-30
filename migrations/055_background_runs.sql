-- Paid runs that take minutes (the contract audit) run on the worker, not in the web request: the web service
-- charges and queues them, answers at once with the run's id, and the page checks back (payments/backgroundRuns.js).
-- A proxy in front (Cloudflare) cuts a request off after about two minutes, and the web service's CPU is only
-- allocated while it answers a request, so the work can't go on there after the answer.
ALTER TABLE runs DROP CONSTRAINT runs_status_check;
ALTER TABLE runs ADD CONSTRAINT runs_status_check CHECK (status IN ('queued', 'running', 'succeeded', 'failed'));
ALTER TABLE runs
  ADD COLUMN result      JSONB,        -- what the run returned (or { error: { status, message } }), for the page to read back
  ADD COLUMN undo        JSONB,        -- how to give the charge back if the run fails: { kind: credits | x402 | free, ... }
  ADD COLUMN x402_payment TEXT,        -- the signed x402 authorization, kept only until it's settled or dropped
  ADD COLUMN started_at  TIMESTAMPTZ;
CREATE INDEX runs_queued ON runs (created_at) WHERE status IN ('queued', 'running') AND undo IS NOT NULL;
