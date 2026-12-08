CREATE TABLE IF NOT EXISTS "delivery_issues" (
  "id" serial PRIMARY KEY,
  "store_id" integer NOT NULL,
  "order_id" text NOT NULL,
  "conv_id" integer,
  "member_id" integer,
  "kind" text NOT NULL DEFAULT 'other',
  "summary" text NOT NULL DEFAULT '',
  "wants" text NOT NULL DEFAULT '',
  "angry" boolean NOT NULL DEFAULT false,
  "ticket" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "status" text NOT NULL DEFAULT 'open',
  "due_at" timestamptz,
  "ticket_at" timestamptz,
  "ticket_by" text,
  "escalated_at" timestamptz,
  "done_at" timestamptz,
  "done_by" text,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "delivery_issues_store_idx" ON "delivery_issues" ("store_id", "status");
