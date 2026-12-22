-- Platform-wide key-value settings (used for Super Admin Google Drive full backup config & history)
CREATE TABLE IF NOT EXISTS "platform_system_settings" (
    "key" VARCHAR(100) NOT NULL,
    "value_json" JSONB NOT NULL,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "platform_system_settings_pkey" PRIMARY KEY ("key")
);
