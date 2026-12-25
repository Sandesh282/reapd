-- packages/db/src/migrations/0002_repository_env_vars.sql
-- Encrypted per-repository environment variables and build args (#32).

BEGIN;

CREATE TABLE IF NOT EXISTS repository_env_vars (
  id              UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  repo_id         UUID         NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  key             VARCHAR(128) NOT NULL,
  encrypted_value BYTEA        NOT NULL,
  iv              BYTEA        NOT NULL,
  auth_tag        BYTEA        NOT NULL,
  is_build_arg    BOOLEAN      NOT NULL DEFAULT FALSE,
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  UNIQUE (repo_id, key)
);

CREATE INDEX IF NOT EXISTS idx_repo_env_vars_repo ON repository_env_vars (repo_id);

COMMIT;
