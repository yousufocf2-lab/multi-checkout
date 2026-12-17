ALTER TABLE "stock_purchases" ADD COLUMN IF NOT EXISTS "supplier" text;--> statement-breakpoint
ALTER TABLE "stock_purchases" ADD COLUMN IF NOT EXISTS "supplier_gstin" text;--> statement-breakpoint
ALTER TABLE "stock_purchases" ADD COLUMN IF NOT EXISTS "invoice_no" text;--> statement-breakpoint
ALTER TABLE "stock_purchases" ADD COLUMN IF NOT EXISTS "invoice_date" date;--> statement-breakpoint
ALTER TABLE "stock_purchases" ADD COLUMN IF NOT EXISTS "taxable_paise" integer;--> statement-breakpoint
ALTER TABLE "stock_purchases" ADD COLUMN IF NOT EXISTS "gst_paise" integer;--> statement-breakpoint
ALTER TABLE "stock_purchases" ADD COLUMN IF NOT EXISTS "bill_total_paise" integer;--> statement-breakpoint
ALTER TABLE "stock_purchases" ADD COLUMN IF NOT EXISTS "share_pct" integer DEFAULT 100 NOT NULL;--> statement-breakpoint
ALTER TABLE "stock_purchases" ADD COLUMN IF NOT EXISTS "bill_pending" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "stock_pack_buys" (
  "id" serial PRIMARY KEY NOT NULL,
  "purchase_id" integer NOT NULL REFERENCES "stock_purchases"("id") ON DELETE CASCADE,
  "owner_id" integer NOT NULL,
  "key" text NOT NULL,
  "name" text NOT NULL,
  "qty" integer NOT NULL,
  "per_unit" integer DEFAULT 1 NOT NULL,
  "cost_paise" integer NOT NULL,
  "transport_paise" integer DEFAULT 0 NOT NULL,
  "rate_id" integer
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "stock_pack_buys_owner_idx" ON "stock_pack_buys" ("owner_id");
