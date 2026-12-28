-- Phase 23 (ADR-087): repository webhooks, the administrator's target
-- settings, and the writer of externally posted commit statuses. Webhook
-- secrets are stored only encrypted; deliveries keep short error codes, never
-- exception text, and at most 4 KB of a response.

-- AlterTable
ALTER TABLE "commit_statuses" ADD COLUMN     "created_by_id" UUID;

-- CreateTable
CREATE TABLE "webhook_settings" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "allow_public" BOOLEAN NOT NULL DEFAULT false,
    "updated_by_id" UUID,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "webhook_settings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "webhook_allowed_targets" (
    "id" UUID NOT NULL,
    "pattern" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "allow_http" BOOLEAN NOT NULL DEFAULT false,
    "note" TEXT NOT NULL DEFAULT '',
    "created_by_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "webhook_allowed_targets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "webhooks" (
    "id" UUID NOT NULL,
    "repository_id" UUID NOT NULL,
    "url" TEXT NOT NULL,
    "events" TEXT[],
    "active" BOOLEAN NOT NULL DEFAULT true,
    "secret_ciphertext" BYTEA NOT NULL,
    "secret_key_id" TEXT NOT NULL,
    "created_by_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "webhooks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "webhook_events" (
    "id" UUID NOT NULL,
    "repository_id" UUID NOT NULL,
    "event" TEXT NOT NULL,
    "action" TEXT,
    "data" JSONB NOT NULL,
    "body" BYTEA,
    "rendered_at" TIMESTAMPTZ(6),
    "actor_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "webhook_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "webhook_deliveries" (
    "id" UUID NOT NULL,
    "webhook_id" UUID NOT NULL,
    "event_id" UUID NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "request_headers" JSONB,
    "response_status" INTEGER,
    "response_headers" JSONB,
    "response_body" TEXT,
    "duration_ms" INTEGER,
    "error_code" TEXT,
    "redelivery_of_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finished_at" TIMESTAMPTZ(6),

    CONSTRAINT "webhook_deliveries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "webhook_settings_updated_by_id_idx" ON "webhook_settings"("updated_by_id");

-- CreateIndex
CREATE UNIQUE INDEX "webhook_allowed_targets_pattern_key" ON "webhook_allowed_targets"("pattern");

-- CreateIndex
CREATE INDEX "webhook_allowed_targets_created_by_id_idx" ON "webhook_allowed_targets"("created_by_id");

-- CreateIndex
CREATE INDEX "webhooks_repository_id_idx" ON "webhooks"("repository_id");

-- CreateIndex
CREATE INDEX "webhooks_created_by_id_idx" ON "webhooks"("created_by_id");

-- CreateIndex
CREATE INDEX "webhook_events_repository_id_idx" ON "webhook_events"("repository_id");

-- CreateIndex
CREATE INDEX "webhook_events_actor_id_idx" ON "webhook_events"("actor_id");

-- CreateIndex
CREATE INDEX "webhook_events_created_at_idx" ON "webhook_events"("created_at");

-- CreateIndex
CREATE INDEX "webhook_deliveries_status_next_attempt_at_idx" ON "webhook_deliveries"("status", "next_attempt_at");

-- CreateIndex
CREATE INDEX "webhook_deliveries_webhook_id_status_idx" ON "webhook_deliveries"("webhook_id", "status");

-- CreateIndex
CREATE INDEX "webhook_deliveries_webhook_id_created_at_idx" ON "webhook_deliveries"("webhook_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "webhook_deliveries_event_id_idx" ON "webhook_deliveries"("event_id");

-- CreateIndex
CREATE INDEX "webhook_deliveries_redelivery_of_id_idx" ON "webhook_deliveries"("redelivery_of_id");

-- CreateIndex
CREATE INDEX "commit_statuses_created_by_id_idx" ON "commit_statuses"("created_by_id");

-- AddForeignKey
ALTER TABLE "commit_statuses" ADD CONSTRAINT "commit_statuses_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "webhook_settings" ADD CONSTRAINT "webhook_settings_updated_by_id_fkey" FOREIGN KEY ("updated_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "webhook_allowed_targets" ADD CONSTRAINT "webhook_allowed_targets_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "webhooks" ADD CONSTRAINT "webhooks_repository_id_fkey" FOREIGN KEY ("repository_id") REFERENCES "repositories"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "webhooks" ADD CONSTRAINT "webhooks_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "webhook_events" ADD CONSTRAINT "webhook_events_repository_id_fkey" FOREIGN KEY ("repository_id") REFERENCES "repositories"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "webhook_events" ADD CONSTRAINT "webhook_events_actor_id_fkey" FOREIGN KEY ("actor_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_webhook_id_fkey" FOREIGN KEY ("webhook_id") REFERENCES "webhooks"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_event_id_fkey" FOREIGN KEY ("event_id") REFERENCES "webhook_events"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_redelivery_of_id_fkey" FOREIGN KEY ("redelivery_of_id") REFERENCES "webhook_deliveries"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- The single settings row; public targets stay off until an administrator turns them on.
ALTER TABLE "webhook_settings" ADD CONSTRAINT "webhook_settings_single_row_check" CHECK ("id" = 1);
INSERT INTO "webhook_settings" ("id", "allow_public", "updated_at") VALUES (1, false, CURRENT_TIMESTAMP);

ALTER TABLE "webhook_allowed_targets" ADD CONSTRAINT "webhook_allowed_targets_kind_check"
  CHECK ("kind" IN ('host', 'suffix', 'cidr'));
ALTER TABLE "webhook_allowed_targets" ADD CONSTRAINT "webhook_allowed_targets_pattern_check"
  CHECK (char_length("pattern") BETWEEN 1 AND 253);
ALTER TABLE "webhook_allowed_targets" ADD CONSTRAINT "webhook_allowed_targets_note_check"
  CHECK (char_length("note") <= 200);

ALTER TABLE "webhooks" ADD CONSTRAINT "webhooks_url_check"
  CHECK (char_length("url") <= 2048 AND "url" ~ '^https?://');
ALTER TABLE "webhooks" ADD CONSTRAINT "webhooks_events_check"
  CHECK (cardinality("events") BETWEEN 1 AND 8
    AND "events" <@ ARRAY['push', 'pull_request', 'pull_request_review', 'issues', 'comment', 'release', 'status', 'ping']::TEXT[]);

ALTER TABLE "webhook_events" ADD CONSTRAINT "webhook_events_event_check"
  CHECK ("event" IN ('push', 'pull_request', 'pull_request_review', 'issues', 'comment', 'release', 'status', 'ping'));
-- The rendered body is at most 256 KB (ADR-087 §7).
ALTER TABLE "webhook_events" ADD CONSTRAINT "webhook_events_body_check"
  CHECK ("body" IS NULL OR octet_length("body") <= 262144);

ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_status_check"
  CHECK ("status" IN ('PENDING', 'SUCCEEDED', 'FAILED', 'SKIPPED'));
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_attempts_check"
  CHECK ("attempts" BETWEEN 0 AND 6);
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_response_body_check"
  CHECK ("response_body" IS NULL OR octet_length("response_body") <= 4096);
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_error_code_check"
  CHECK ("error_code" IS NULL OR "error_code" ~ '^[a-z0-9_]{1,40}$');
