-- Allow multiple open TableSessions (separate customers & bills) per dining table when branch setting is enabled.
ALTER TABLE "branch_settings"
ADD COLUMN IF NOT EXISTS "allow_multiple_sessions_per_table" BOOLEAN NOT NULL DEFAULT false;

DROP INDEX IF EXISTS "uq_table_sessions__one_active_per_table";

CREATE INDEX IF NOT EXISTS "ix_table_sessions__table_active"
ON "table_sessions" ("table_id", "status")
WHERE "closed_at" IS NULL AND "status" <> 'CLOSED';
