-- Fusion Prime (8) and Zavli (3) print the new "marketplace" shipping label (horizontal 6x4).
-- Other stores keep their design; they can choose it in Shipping -> Label design.
UPDATE "stores" SET "label_config" = COALESCE("label_config", '{}'::jsonb) || '{"style": "marketplace", "size": "6x4"}'::jsonb WHERE "id" IN (3, 8);
