ALTER TABLE "platform_settings" ADD COLUMN IF NOT EXISTS "gateway_store_id" integer;--> statement-breakpoint
ALTER TABLE "wallet_recharges" ADD COLUMN IF NOT EXISTS "gateway" text;--> statement-breakpoint
UPDATE "platform_settings" SET "gateway_store_id" = 29 WHERE "id" = 1 AND "gateway_store_id" IS NULL AND EXISTS (SELECT 1 FROM "stores" WHERE "id" = 29 AND "storefront_domain" IN ('fusionprime.in', 'www.fusionprime.in'));
