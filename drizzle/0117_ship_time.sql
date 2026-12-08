-- Zavli (#3) and Fusion Prime (#8) ship their ready orders once a day at 10 pm (their current rule kept)
UPDATE "stores" SET "ship_rule" = coalesce("ship_rule", jsonb_build_object(
  'mode', CASE WHEN NOT "auto_ship" THEN 'off' WHEN "confirm_enabled" AND "confirm_whatsapp" AND "confirm_wa_cod" THEN 'confirmed' ELSE 'all' END,
  'by', 'whatsapp', 'prepaidNow', true)) || '{"at":"22:00"}'::jsonb
WHERE "id" IN (3, 8);
