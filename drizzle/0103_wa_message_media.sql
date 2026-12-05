-- Photo / voice note / video / document a customer sent on WhatsApp: Meta's media id, to view it in the inbox
ALTER TABLE "wa_messages" ADD COLUMN IF NOT EXISTS "media" jsonb;
