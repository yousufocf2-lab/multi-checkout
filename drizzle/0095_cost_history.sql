-- Costs that change over time: product purchase cost and team salaries, each from a date. Incentive rules per member.
CREATE TABLE IF NOT EXISTS "cost_history" (
  "id" serial PRIMARY KEY,
  "store_id" integer NOT NULL REFERENCES "stores"("id") ON DELETE CASCADE,
  "kind" text NOT NULL,
  "ref" text NOT NULL,
  "label" text,
  "value_paise" integer NOT NULL,
  "from_date" date NOT NULL,
  "note" text,
  "created_by" text,
  "created_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cost_history_ref_idx" ON "cost_history" ("store_id", "kind", "ref", "from_date");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "incentive_rules" (
  "id" serial PRIMARY KEY,
  "store_id" integer NOT NULL REFERENCES "stores"("id") ON DELETE CASCADE,
  "member_id" integer NOT NULL REFERENCES "team_members"("id") ON DELETE CASCADE,
  "type" text NOT NULL,
  "amount" integer NOT NULL,
  "product_ref" text,
  "product_label" text,
  "scope" text NOT NULL DEFAULT 'theirs',
  "from_date" date NOT NULL,
  "to_date" date,
  "created_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "incentive_rules_store_idx" ON "incentive_rules" ("store_id", "member_id");
