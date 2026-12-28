-- packages/db/src/migrations/0003_deployment_is_fork.sql
-- Persist whether a deployment was triggered from an approved external fork PR (#33).

BEGIN;

ALTER TABLE deployments
  ADD COLUMN IF NOT EXISTS is_fork BOOLEAN NOT NULL DEFAULT FALSE;

COMMIT;
