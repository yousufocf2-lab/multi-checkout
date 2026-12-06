-- RTO Suite: a new order cancels the same customer's older unshipped COD order (option per store)
ALTER TABLE "stores" ADD COLUMN IF NOT EXISTS "reorder_cancel" boolean DEFAULT false NOT NULL;
-- An order cancelled on a call whose customer later wants it: Wai sends it back to the caller
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "revive" jsonb;
