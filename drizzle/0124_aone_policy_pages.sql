-- A One Market (store 33) had no policy pages: copy Fusion Prime's (store 8) with the store's own name and domain
INSERT INTO "store_pages" ("store_id", "title", "handle", "body_html", "published", "in_footer", "position", "seo_title", "seo_description", "layout", "hide_title", "updated_at")
SELECT 33,
  replace(replace(p."title", 'Fusion Prime', 'A One Market'), 'fusionprimes.in', 'aonemarket.in'),
  p."handle",
  replace(replace(replace(p."body_html", 'Fusion Prime', 'A One Market'), 'fusionprimes.in', 'aonemarket.in'), 'FUSION PRIME', 'A ONE MARKET'),
  p."published", p."in_footer", p."position",
  replace(replace(p."seo_title", 'Fusion Prime', 'A One Market'), 'fusionprimes.in', 'aonemarket.in'),
  replace(replace(p."seo_description", 'Fusion Prime', 'A One Market'), 'fusionprimes.in', 'aonemarket.in'),
  p."layout", p."hide_title", now()
FROM "store_pages" p
WHERE p."store_id" = 8 AND EXISTS (SELECT 1 FROM "stores" WHERE "id" = 33)
ON CONFLICT ("store_id", "handle") DO NOTHING;
