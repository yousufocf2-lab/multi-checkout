ALTER TABLE "stores" ADD COLUMN IF NOT EXISTS "cod_first_only" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- Fusion Prime's stores, and the old websites that send their orders to #8: repeat customers pay online (told on chat, 25 Dec 2026)
UPDATE "stores" SET "cod_first_only" = true WHERE "owner_id" = (SELECT "owner_id" FROM "stores" WHERE "id" = 8) OR "orders_to" = 8;
