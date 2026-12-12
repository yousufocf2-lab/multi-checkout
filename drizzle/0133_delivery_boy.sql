-- Out for delivery: the delivery boy's number (and screenshots) the customer gave Wai, for the delivery manager
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "delivery_boy" jsonb;
