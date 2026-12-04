-- CreateTable
CREATE TABLE IF NOT EXISTS "system_error_events" (
    "id" UUID NOT NULL,
    "fingerprint" VARCHAR(64) NOT NULL,
    "severity" VARCHAR(16) NOT NULL DEFAULT 'ERROR',
    "source" VARCHAR(32) NOT NULL DEFAULT 'BACKEND_API',
    "status" VARCHAR(20) NOT NULL DEFAULT 'OPEN',
    "status_code" INTEGER,
    "method" VARCHAR(16),
    "path" VARCHAR(500),
    "error_code" VARCHAR(120),
    "message" TEXT NOT NULL,
    "stack_trace" TEXT,
    "metadata" JSONB,
    "tenant_id" UUID,
    "branch_id" UUID,
    "user_id" UUID,
    "occurrence_count" INTEGER NOT NULL DEFAULT 1,
    "first_seen_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_seen_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolved_at" TIMESTAMPTZ(6),
    "resolved_by_user_id" UUID,

    CONSTRAINT "system_error_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "system_error_events_fingerprint_key" ON "system_error_events"("fingerprint");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "ix_system_error_events__status_sev_last" ON "system_error_events"("status", "severity", "last_seen_at" DESC);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "ix_system_error_events__source_last" ON "system_error_events"("source", "last_seen_at" DESC);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "ix_system_error_events__tenant_last" ON "system_error_events"("tenant_id", "last_seen_at" DESC);
