-- Super admin: notifications (new orders, delivered, Wai alerts, parcel flips) only for the stores chosen here.
ALTER TABLE "platform_settings" ADD COLUMN IF NOT EXISTS "admin_alert_stores" integer[] NOT NULL DEFAULT '{8}';
--> statement-breakpoint
UPDATE "platform_settings" SET "admin_alert_stores" = '{8}' WHERE "id" = 1;
