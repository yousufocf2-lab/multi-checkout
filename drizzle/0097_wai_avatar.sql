-- Wai as the store owner's digital avatar for their team: the owner's intro (owner only).
ALTER TABLE "stores" ADD COLUMN IF NOT EXISTS "wai_avatar" jsonb;
--> statement-breakpoint
-- Questions Wai couldn't answer for a team member; the owner sees them and can answer.
CREATE TABLE IF NOT EXISTS "wai_questions" (
  "id" serial PRIMARY KEY,
  "store_id" integer NOT NULL REFERENCES "stores"("id") ON DELETE CASCADE,
  "member_id" integer,
  "asker" text NOT NULL,
  "question" text NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "answer" text,
  "answered_at" timestamptz,
  "dismissed_at" timestamptz
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "wai_questions_open_idx" ON "wai_questions" ("store_id") WHERE "answered_at" IS NULL AND "dismissed_at" IS NULL;
