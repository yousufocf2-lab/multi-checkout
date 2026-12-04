-- Call logs pushed by the store's phone system (Superfone Outbound Webhook).
ALTER TABLE "stores" ADD COLUMN IF NOT EXISTS "call_hook" jsonb;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "store_calls" (
  "id" serial PRIMARY KEY,
  "store_id" integer NOT NULL REFERENCES "stores"("id") ON DELETE CASCADE,
  "call_id" text NOT NULL,
  "direction" text NOT NULL,
  "phone" text NOT NULL DEFAULT '',
  "customer_name" text NOT NULL DEFAULT '',
  "agent" text NOT NULL DEFAULT '',
  "agent_phone" text NOT NULL DEFAULT '',
  "disposition" text NOT NULL DEFAULT '',
  "answered" boolean NOT NULL DEFAULT false,
  "talk_sec" integer NOT NULL DEFAULT 0,
  "ring_sec" integer NOT NULL DEFAULT 0,
  "started_at" timestamptz NOT NULL,
  "ended_at" timestamptz,
  "recording_url" text,
  "recording_until" timestamptz,
  "summary" text,
  "created_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "store_calls_call_uniq" ON "store_calls" ("store_id", "call_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "store_calls_store_started_idx" ON "store_calls" ("store_id", "started_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "store_calls_phone_idx" ON "store_calls" ("store_id", "phone");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "stores_call_hook_token_idx" ON "stores" (("call_hook"->>'token'));
