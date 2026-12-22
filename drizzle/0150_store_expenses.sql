CREATE TABLE IF NOT EXISTS "store_expenses" (
  "id" serial PRIMARY KEY NOT NULL,
  "store_id" integer NOT NULL REFERENCES "stores"("id") ON DELETE CASCADE,
  "day" date NOT NULL,
  "category" text NOT NULL,
  "amount_paise" integer NOT NULL,
  "note" text,
  "created_by" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "store_expenses_store_day_idx" ON "store_expenses" ("store_id", "day");
