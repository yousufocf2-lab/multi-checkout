ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "wai_flag" jsonb;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "orders_wai_flag_idx" ON "orders" (("wai_flag"->>'at')) WHERE "wai_flag" IS NOT NULL;
