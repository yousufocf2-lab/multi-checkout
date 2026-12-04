-- Wai replies to customers on the store's own WhatsApp number (settings), and hands chats to a person.
ALTER TABLE "stores" ADD COLUMN IF NOT EXISTS "wa_ai" jsonb;
--> statement-breakpoint
ALTER TABLE "wa_conversations" ADD COLUMN IF NOT EXISTS "ai" jsonb;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "wa_conversations_handoff_idx" ON "wa_conversations" ("store_id") WHERE ("ai"->'handoff') IS NOT NULL AND ("ai"->'handoff') <> 'null'::jsonb;
