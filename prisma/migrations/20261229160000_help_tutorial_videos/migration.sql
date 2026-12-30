-- CreateTable
CREATE TABLE IF NOT EXISTS "help_tutorial_videos" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "youtube_url" TEXT NOT NULL,
    "youtube_video_id" VARCHAR(32) NOT NULL,
    "title" VARCHAR(180) NOT NULL,
    "title_am" VARCHAR(180),
    "description" TEXT,
    "description_am" TEXT,
    "category" VARCHAR(60) NOT NULL DEFAULT 'OVERVIEW',
    "duration_label" VARCHAR(20),
    "target_roles" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "created_by_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "help_tutorial_videos_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "ix_help_tutorial_videos__active_sort" ON "help_tutorial_videos"("is_active", "sort_order");
