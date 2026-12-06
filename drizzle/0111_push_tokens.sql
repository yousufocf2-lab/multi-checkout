-- Phone app push: one row per installed app (Firebase Cloud Messaging token)
CREATE TABLE IF NOT EXISTS "push_tokens" (
  "token" text PRIMARY KEY,
  "user_id" integer NOT NULL,
  "member_id" integer,
  "platform" text NOT NULL DEFAULT 'android',
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "seen_at" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "push_tokens_user_idx" ON "push_tokens" ("user_id");
-- When Growpefy first noticed an order as delivered (the courier's delivered time can be hours earlier):
-- drives the delivery alerts and pushes. Orders already delivered are marked so nobody gets old alerts.
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "delivered_noticed_at" timestamptz;
UPDATE "orders" SET "delivered_noticed_at" = "delivered_at" WHERE "delivered_at" IS NOT NULL AND "delivered_noticed_at" IS NULL;
CREATE INDEX IF NOT EXISTS "orders_delivered_unnoticed_idx" ON "orders" ("delivered_at") WHERE "delivered_noticed_at" IS NULL AND "delivered_at" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "orders_store_noticed_idx" ON "orders" ("store_id", "delivered_noticed_at");
