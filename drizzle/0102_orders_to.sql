-- Super admin: every COD order placed on this store's checkout is created on another store, with a tag (e.g. an old website)
ALTER TABLE "stores" ADD COLUMN IF NOT EXISTS "orders_to" integer;
ALTER TABLE "stores" ADD COLUMN IF NOT EXISTS "orders_to_tag" text;
