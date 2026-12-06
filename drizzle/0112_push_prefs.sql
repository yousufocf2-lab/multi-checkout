-- Phone app: each install's notification choices (sounds, which alerts, quiet hours)
ALTER TABLE "push_tokens" ADD COLUMN IF NOT EXISTS "prefs" jsonb NOT NULL DEFAULT '{}'::jsonb;
