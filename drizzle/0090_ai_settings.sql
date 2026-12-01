-- Wai per store: on/off and question limits (super admin), plus daily usage
ALTER TABLE "stores" ADD COLUMN IF NOT EXISTS "ai_settings" jsonb NOT NULL DEFAULT '{}'::jsonb;
CREATE TABLE IF NOT EXISTS "ai_usage" (
  "store_id" integer NOT NULL,
  "day" date NOT NULL,
  "questions" integer NOT NULL DEFAULT 0,
  "tokens_in" bigint NOT NULL DEFAULT 0,
  "tokens_out" bigint NOT NULL DEFAULT 0,
  "cache_read" bigint NOT NULL DEFAULT 0,
  "cache_write" bigint NOT NULL DEFAULT 0,
  PRIMARY KEY ("store_id", "day")
);
-- Fusion Prime already had Wai
UPDATE "stores" SET "ai_settings" = '{"on": true}'::jsonb WHERE "id" = 8 AND "ai_settings" = '{}'::jsonb;
