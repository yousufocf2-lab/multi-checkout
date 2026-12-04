-- COD order turned prepaid from a WhatsApp link (Wai): the discounted amount to pay online, until paid
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "prepay_offer" jsonb;
