-- Team: breaks (don't stop order assignment), leave requests (approved leave does), and locked incentive payouts
CREATE TABLE IF NOT EXISTS "team_breaks" (
  "id" serial PRIMARY KEY,
  "member_id" integer NOT NULL REFERENCES "team_members"("id") ON DELETE CASCADE,
  "owner_id" integer NOT NULL,
  "kind" text NOT NULL DEFAULT 'break',
  "started_at" timestamptz NOT NULL DEFAULT now(),
  "ended_at" timestamptz
);
CREATE INDEX IF NOT EXISTS "team_breaks_member_idx" ON "team_breaks" ("member_id", "started_at");
CREATE TABLE IF NOT EXISTS "team_leaves" (
  "id" serial PRIMARY KEY,
  "member_id" integer NOT NULL REFERENCES "team_members"("id") ON DELETE CASCADE,
  "owner_id" integer NOT NULL,
  "from_date" date NOT NULL,
  "to_date" date NOT NULL,
  "kind" text NOT NULL DEFAULT 'full',
  "reason" text,
  "status" text NOT NULL DEFAULT 'pending',
  "decided_by" text,
  "decided_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "team_leaves_owner_idx" ON "team_leaves" ("owner_id", "status");
CREATE INDEX IF NOT EXISTS "team_leaves_member_idx" ON "team_leaves" ("member_id", "from_date");
CREATE TABLE IF NOT EXISTS "pay_snapshots" (
  "id" serial PRIMARY KEY,
  "member_id" integer NOT NULL REFERENCES "team_members"("id") ON DELETE CASCADE,
  "month" text NOT NULL,
  "kind" text NOT NULL,
  "paise" integer NOT NULL,
  "detail" jsonb,
  "locked_at" timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "pay_snapshots_uq" ON "pay_snapshots" ("member_id", "month", "kind");
