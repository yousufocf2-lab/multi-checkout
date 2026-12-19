CREATE TABLE IF NOT EXISTS "lost_claims" (
  "id" serial PRIMARY KEY NOT NULL,
  "store_id" integer NOT NULL,
  "order_id" text NOT NULL,
  "kind" text NOT NULL,
  "value_paise" integer,
  "status" text DEFAULT 'open' NOT NULL,
  "amount_paise" integer,
  "received_on" date,
  "note" text,
  "updated_by" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS "lost_claims_order_uq" ON "lost_claims" USING btree ("order_id");
CREATE INDEX IF NOT EXISTS "lost_claims_store_idx" ON "lost_claims" USING btree ("store_id","status");
