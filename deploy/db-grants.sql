-- The database users' rights (docs/DEPLOY.md, "The database users"), applied by the migration job after the migrations
-- (SERVICE_ROLE=migrate, src/config/migrate.js), as the migration user, rektbull_owner, which owns every schema and
-- table. No running service holds that user, so none can create, change or drop a table, or a trigger or function, or
-- change these rights: each only reads and writes the rows below. Every statement can run again; each run grants what
-- the latest migrations added.

-- Nobody but the schema's owner makes anything in the main schema (older PostgreSQL let every user).
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

-- The app (DATABASE_URL: the API, the worker and the trade service): the main schema's rows, never its shape.
GRANT USAGE ON SCHEMA public TO rektbull_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO rektbull_app;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO rektbull_app;
-- The checks service's record of what it signed is its own (the checks audit, CK2-2 and CK2-6): the app can't add a
-- "signed 0x buy" to it or rewrite it.
REVOKE ALL ON check_decisions FROM rektbull_app;
REVOKE ALL ON SEQUENCE check_decisions_id_seq FROM rektbull_app;
-- Which migrations ran is read at start (src/config/migrate.js requireApplied), never written, but by the migration job.
REVOKE INSERT, UPDATE, DELETE ON schema_migrations FROM rektbull_app;

-- The signing service (SIGNER_DATABASE_URL): its own schema's rows, and in the main schema only the signature log and
-- its count of provider calls.
GRANT USAGE ON SCHEMA signer TO rektbull_signer;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA signer TO rektbull_signer;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA signer TO rektbull_signer;
REVOKE INSERT, UPDATE, DELETE ON signer.schema_migrations FROM rektbull_signer;
GRANT USAGE ON SCHEMA public TO rektbull_signer;
GRANT INSERT ON key_signatures TO rektbull_signer;
GRANT USAGE ON SEQUENCE key_signatures_id_seq TO rektbull_signer;
GRANT SELECT, INSERT, UPDATE ON provider_usage TO rektbull_signer;

-- The checks service: its record of what it signed or refused (a 0x sale reads its 0x buy), the signature log, and its
-- count of provider calls.
GRANT USAGE ON SCHEMA public TO rektbull_checks;
GRANT SELECT, INSERT ON check_decisions TO rektbull_checks;
GRANT USAGE ON SEQUENCE check_decisions_id_seq TO rektbull_checks;
GRANT INSERT ON key_signatures TO rektbull_checks;
GRANT USAGE ON SEQUENCE key_signatures_id_seq TO rektbull_checks;
GRANT SELECT, INSERT, UPDATE ON provider_usage TO rektbull_checks;

-- The daily KMS check (KMS_AUDIT_DATABASE_URL, the worker only; second audit of the signing service, SG2-4): reads
-- the signing service's record of its signatures (two views, nothing else of its schema), writes only its own results.
GRANT USAGE ON SCHEMA signer TO rektbull_kms_audit;
GRANT SELECT ON signer.key_uses, signer.key_start TO rektbull_kms_audit;
GRANT USAGE ON SCHEMA kms_audit TO rektbull_kms_audit;
GRANT SELECT, INSERT, UPDATE ON kms_audit.runs TO rektbull_kms_audit;
