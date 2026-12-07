-- A customer asked Wai to change the delivery address: the manager and the caller get an alert with a suggestion
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "addr_request" jsonb;
CREATE INDEX IF NOT EXISTS "orders_addr_request_open_idx" ON "orders" ("store_id") WHERE ("addr_request"->>'status') = 'open';
