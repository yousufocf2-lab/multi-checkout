ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "wai_call" jsonb;
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "call_brief" text;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "orders_wai_call_idx" ON "orders" (("wai_call"->>'kind')) WHERE "wai_call" IS NOT NULL;
