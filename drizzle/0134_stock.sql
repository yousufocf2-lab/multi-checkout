-- Stock: owner's items (CiberModa Watch) → manufacturer models (T500, S8 Pro), purchases with lots, packing rates and
-- styles, every piece sent out (FIFO, RTO pieces first) and RTO pieces checked by the stock manager (incl. stolen).
CREATE TABLE IF NOT EXISTS "stock_items" ("id" serial PRIMARY KEY, "owner_id" integer NOT NULL, "name" text NOT NULL, "created_at" timestamptz NOT NULL DEFAULT now());
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "stock_items_owner_idx" ON "stock_items" ("owner_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "stock_models" ("id" serial PRIMARY KEY, "item_id" integer NOT NULL REFERENCES "stock_items"("id") ON DELETE CASCADE, "name" text NOT NULL, "created_at" timestamptz NOT NULL DEFAULT now());
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "stock_links" ("id" serial PRIMARY KEY, "item_id" integer NOT NULL REFERENCES "stock_items"("id") ON DELETE CASCADE, "store_id" integer NOT NULL, "catalog_item_id" integer NOT NULL);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "stock_links_uq" ON "stock_links" ("store_id", "catalog_item_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "stock_purchases" ("id" serial PRIMARY KEY, "owner_id" integer NOT NULL, "received_on" date NOT NULL, "courier_paise" integer NOT NULL DEFAULT 0, "note" text, "created_by" text, "created_at" timestamptz NOT NULL DEFAULT now());
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "stock_purchases_owner_idx" ON "stock_purchases" ("owner_id", "received_on");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "stock_lots" ("id" serial PRIMARY KEY, "purchase_id" integer NOT NULL REFERENCES "stock_purchases"("id") ON DELETE CASCADE, "owner_id" integer NOT NULL, "item_id" integer NOT NULL, "model_id" integer NOT NULL, "qty" integer NOT NULL, "unit_paise" integer NOT NULL, "courier_each_paise" integer NOT NULL DEFAULT 0);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "stock_lots_owner_idx" ON "stock_lots" ("owner_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "stock_pack_rates" ("id" serial PRIMARY KEY, "owner_id" integer NOT NULL, "key" text NOT NULL, "paise" integer NOT NULL, "from_date" date NOT NULL, "created_by" text, "created_at" timestamptz NOT NULL DEFAULT now());
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "stock_pack_rates_owner_idx" ON "stock_pack_rates" ("owner_id", "key", "from_date");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "stock_pack_styles" ("id" serial PRIMARY KEY, "owner_id" integer NOT NULL, "style" text NOT NULL, "from_date" date NOT NULL, "created_by" text, "created_at" timestamptz NOT NULL DEFAULT now());
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "stock_moves" ("id" serial PRIMARY KEY, "owner_id" integer NOT NULL, "order_id" text NOT NULL, "store_id" integer NOT NULL, "item_id" integer NOT NULL, "model_id" integer, "source" text NOT NULL, "lot_id" integer, "return_id" integer, "product_paise" integer, "pack_paise" integer NOT NULL DEFAULT 0, "pack_style" text, "at" timestamptz NOT NULL DEFAULT now());
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "stock_moves_order_idx" ON "stock_moves" ("order_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "stock_moves_owner_idx" ON "stock_moves" ("owner_id", "at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "stock_moves_lot_idx" ON "stock_moves" ("lot_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "stock_returns" ("id" serial PRIMARY KEY, "owner_id" integer NOT NULL, "move_id" integer NOT NULL, "order_id" text NOT NULL, "store_id" integer NOT NULL, "item_id" integer NOT NULL, "model_id" integer, "product_paise" integer, "pack_style" text, "condition" text NOT NULL, "repack_style" text, "repack_paise" integer NOT NULL DEFAULT 0, "received_at" timestamptz NOT NULL DEFAULT now(), "received_by" text, "used_move_id" integer);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "stock_returns_move_uq" ON "stock_returns" ("move_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "stock_returns_owner_idx" ON "stock_returns" ("owner_id", "received_at");
