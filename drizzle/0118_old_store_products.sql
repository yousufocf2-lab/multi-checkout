ALTER TABLE "stores" ADD COLUMN IF NOT EXISTS "orders_to_products" jsonb NOT NULL DEFAULT '[]'::jsonb;
--> statement-breakpoint
-- Fusion Old (#29): its CiberModa Smartwatch orders are created on Fusion Prime (#8)
UPDATE "stores" SET "orders_to" = 8, "orders_to_tag" = 'Fusion Old', "orders_to_products" = '["cibermoda smartwatch"]'::jsonb WHERE "id" = 29;
--> statement-breakpoint
-- Every routing rule: only CiberModa Smartwatch orders are routed
UPDATE "platform_settings" SET "special_logic" = jsonb_set("special_logic", '{orderRoutes}',
  (SELECT coalesce(jsonb_agg(r || '{"products":["cibermoda smartwatch"]}'::jsonb), '[]'::jsonb) FROM jsonb_array_elements("special_logic"->'orderRoutes') r))
WHERE "id" = 1 AND jsonb_typeof("special_logic"->'orderRoutes') = 'array';
