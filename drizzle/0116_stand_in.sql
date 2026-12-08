-- Routing: the source store keeps an order in place of the one routed away (made from one of its own abandoned checkouts)
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "stand_in_for" text;
