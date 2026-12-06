-- Team: joining date (salary counts from it), shift start (late warnings), paid days of a leave, first activity each day
ALTER TABLE "team_members" ADD COLUMN IF NOT EXISTS "joined_on" date;
ALTER TABLE "team_members" ADD COLUMN IF NOT EXISTS "shift_start" text;
ALTER TABLE "team_leaves" ADD COLUMN IF NOT EXISTS "paid_days" integer;
CREATE TABLE IF NOT EXISTS "team_days" (
  "member_id" integer NOT NULL REFERENCES "team_members"("id") ON DELETE CASCADE,
  "day" date NOT NULL,
  "first_seen" timestamptz NOT NULL DEFAULT now(),
  "late_mins" integer NOT NULL DEFAULT 0,
  PRIMARY KEY ("member_id", "day")
);
CREATE INDEX IF NOT EXISTS "orders_store_delivered_idx" ON "orders" ("store_id", "delivered_at");
