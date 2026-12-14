-- Delhivery's status time is Indian time without a zone; it was read as UTC, so these times were 5h30m late
-- (an evening delivery showed after midnight, on the next day). Move them back for orders tracked through a Delhivery API account.
UPDATE "orders" o SET
  "delivered_at" = o."delivered_at" - interval '330 minutes',
  "ofd_at" = o."ofd_at" - interval '330 minutes',
  "ndr_at" = o."ndr_at" - interval '330 minutes',
  "ship_status_at" = CASE WHEN o."ship_status" IS NOT NULL AND o."ship_status" NOT IN ('pickup_pending', 'cancelled') THEN o."ship_status_at" - interval '330 minutes' ELSE o."ship_status_at" END
WHERE lower(coalesce(o."courier", '')) = 'delhivery'
  AND o."awb" IS NOT NULL
  AND EXISTS (
    SELECT 1 FROM "courier_accounts" a
    WHERE a."store_id" = o."store_id" AND a."courier" = 'delhivery'
      AND (a."creds"->>'token') IS NOT NULL AND coalesce(a."creds"->>'viaShopify', 'false') <> 'true'
      AND (o."courier_account_id" IS NULL OR a."id" = o."courier_account_id")
  );
