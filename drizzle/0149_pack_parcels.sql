ALTER TABLE "stock_pack_buys" ADD COLUMN IF NOT EXISTS "parcels" integer;--> statement-breakpoint
-- Zavli paid up to November outside the wallet (those entries left it): its P&L counts OTPs and WhatsApp from the real counts
UPDATE "stores" SET "billing_override" = coalesce("billing_override", '{}'::jsonb) || '{"pnlFromCounts": true}'::jsonb WHERE "id" = 3;
