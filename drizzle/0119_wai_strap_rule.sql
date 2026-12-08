-- Wai rules (Special logic): CiberModa Smartwatch colours. The dial is always black; straps in Black, White and Orange.
UPDATE "platform_settings" SET "special_logic" = jsonb_set("special_logic", '{inboxRules,waiRules,text}', to_jsonb(
  coalesce("special_logic"->'inboxRules'->'waiRules'->>'text', '') || E'\n\nWATCH COLOUR (CiberModa Smartwatch): when a customer asks for a colour (black, white, any colour): "Sir watch ka dial black hi rehta hai. Isme 3 colour ke strap milenge: Black, White aur Orange." Never say a colour is unavailable and never say you can''t tell.'))
WHERE "id" = 1 AND "special_logic"->'inboxRules'->'waiRules' IS NOT NULL
  AND coalesce("special_logic"->'inboxRules'->'waiRules'->>'text', '') NOT LIKE '%WATCH COLOUR%';
