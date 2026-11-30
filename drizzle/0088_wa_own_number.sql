-- A store can connect its own WhatsApp Business number (Meta Cloud API). Customers who write to it land in the
-- store's inbox, and replies go out from it. wa_conversations.line: the number the customer last wrote to
-- ('growpefy' = Growpefy's shared number, 'own' = the store's own number); replies go out from that number.
ALTER TABLE "stores" ADD COLUMN IF NOT EXISTS "wa_own" jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE "wa_conversations" ADD COLUMN IF NOT EXISTS "line" text NOT NULL DEFAULT 'growpefy';
CREATE INDEX IF NOT EXISTS "stores_wa_own_phone_idx" ON "stores" (("wa_own"->>'phoneNumberId'));
