-- Mail inbox: a store connects its own mailbox (IMAP + SMTP). Super admin turns it on per store; only Fusion Prime (#8) for now.
ALTER TABLE "stores" ADD COLUMN IF NOT EXISTS "mail_enabled" boolean NOT NULL DEFAULT false;
--> statement-breakpoint
ALTER TABLE "stores" ADD COLUMN IF NOT EXISTS "mailbox" jsonb;
--> statement-breakpoint
UPDATE "stores" SET "mail_enabled" = true WHERE "id" = 8;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "mail_messages" (
  "id" serial PRIMARY KEY,
  "store_id" integer NOT NULL REFERENCES "stores"("id") ON DELETE CASCADE,
  "direction" text NOT NULL,
  "folder" text,
  "uid" integer,
  "message_id" text,
  "thread_key" text NOT NULL,
  "in_reply_to" text,
  "refs" text,
  "from_addr" text NOT NULL DEFAULT '',
  "from_name" text,
  "to_addr" text NOT NULL DEFAULT '',
  "cc" text,
  "subject" text NOT NULL DEFAULT '',
  "text" text NOT NULL DEFAULT '',
  "html" text,
  "attachments" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "order_id" text,
  "awb" text,
  "kind" text,
  "ticket" text,
  "sent_by" text,
  "seen" boolean NOT NULL DEFAULT false,
  "at" timestamptz NOT NULL DEFAULT now(),
  "created_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "mail_messages_store_idx" ON "mail_messages" ("store_id", "at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "mail_messages_thread_idx" ON "mail_messages" ("store_id", "thread_key");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "mail_messages_order_idx" ON "mail_messages" ("order_id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "mail_messages_msgid_uq" ON "mail_messages" ("store_id", "message_id");
