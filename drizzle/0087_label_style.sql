-- Which shipping label design went on each parcel, to compare delivery between designs:
-- marketplace (new, horizontal), classic (Growpefy's first design), courier (the courier's own label, e.g. Shiprocket).
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "label_style" text;
-- Labels printed before: Fusion Prime (8) and Zavli (3) switched to marketplace with migration 0086 (29 Nov 2026, 19:13 UTC)
UPDATE "orders" SET "label_style" = CASE
    WHEN "courier" = 'shiprocket' THEN 'courier'
    WHEN "store_id" IN (3, 8) AND "label_printed_at" >= '2026-11-29 19:13:00+00' THEN 'marketplace'
    ELSE 'classic' END
  WHERE "label_printed_at" IS NOT NULL AND "label_style" IS NULL;
