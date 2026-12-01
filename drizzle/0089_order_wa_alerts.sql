-- WhatsApp order alerts from the store's own number: what was sent for each order, plus tracking bits they use
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "wa_alerts" jsonb NOT NULL DEFAULT '{}'::jsonb;
