-- Send a "Delivered" event to the store's Meta pixel when the courier delivers (ads can optimise for delivered orders).
ALTER TABLE "stores" ADD COLUMN IF NOT EXISTS "meta_delivered" boolean NOT NULL DEFAULT false;
--> statement-breakpoint
UPDATE "stores" SET "meta_delivered" = true WHERE "id" IN (3, 8);
