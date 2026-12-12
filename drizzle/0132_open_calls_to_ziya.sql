-- The owner (12 Dec 2026): every order still to call on Fusion Prime (#8), To call and Follow-up, goes to Ziya.
-- Only order-confirmation calls (abandoned checkouts are untouched); not shipped, not decided, last 14 days (the calling window);
-- orders of a caller limited to some products stay with them.
UPDATE "orders" o
SET "assigned_to" = z.id, "assigned_at" = now()
FROM (
  SELECT tm.id FROM "team_members" tm JOIN "stores" s ON s.owner_id = tm.owner_id
  WHERE s.id = 8 AND tm.scope = 'owner' AND tm.active AND tm.name ILIKE 'ziya%'
  ORDER BY tm.id LIMIT 1
) z
WHERE o.store_id = 8
  AND o.status IN ('paid', 'cod_placed')
  AND o.awb IS NULL AND o.courier_ref IS NULL
  AND (o.call_status IS NULL OR o.call_status = 'follow_up')
  AND o.created_at > now() - interval '14 days'
  AND o.assigned_to IS DISTINCT FROM z.id
  AND NOT EXISTS (SELECT 1 FROM "team_members" t WHERE t.id = o.assigned_to AND coalesce(t.call_products, '') <> '');
