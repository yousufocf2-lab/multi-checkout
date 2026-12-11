-- Vyros Frost design: the logo already carries the tagline, so no second tagline; logo and button centred
UPDATE "store_theme_library"
SET "data" = jsonb_set(jsonb_set("data", '{templates,index,sections,hero,settings,tagline}', '""'::jsonb), '{templates,index,sections,hero,settings,align}', '"center"'::jsonb),
    "updated_at" = now()
WHERE "store_id" = 4 AND "name" = 'Frost · Vyros look';
