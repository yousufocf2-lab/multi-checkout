ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "sessions_from" timestamp with time zone;
