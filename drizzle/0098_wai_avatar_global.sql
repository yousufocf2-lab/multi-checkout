-- Wai's digital avatar is the Growpefy founder's, for every store: one intro in platform settings (super admin only).
ALTER TABLE "platform_settings" ADD COLUMN IF NOT EXISTS "wai_avatar" jsonb;
--> statement-breakpoint
UPDATE "platform_settings" SET "wai_avatar" = (SELECT "wai_avatar" FROM "stores" WHERE "wai_avatar" IS NOT NULL ORDER BY ("id" = 8) DESC, "id" LIMIT 1)
WHERE "id" = 1 AND "wai_avatar" IS NULL;
--> statement-breakpoint
ALTER TABLE "stores" DROP COLUMN IF EXISTS "wai_avatar";
