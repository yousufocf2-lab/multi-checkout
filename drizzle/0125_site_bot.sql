-- Website assistant (chat on the store's website), switched on per store by the super admin
ALTER TABLE "stores" ADD COLUMN IF NOT EXISTS "site_bot" boolean NOT NULL DEFAULT false;
--> statement-breakpoint
UPDATE "stores" SET "site_bot" = true WHERE "id" IN (3, 8, 33);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "site_bot_chats" (
  "id" text PRIMARY KEY,
  "store_id" integer NOT NULL REFERENCES "stores"("id") ON DELETE CASCADE,
  "messages" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "phone" text,
  "order_id" text,
  "page" text,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "site_bot_chats_store_idx" ON "site_bot_chats" ("store_id", "updated_at");
