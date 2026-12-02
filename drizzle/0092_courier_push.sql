-- Courier scan push (Delhivery webhook) per courier account: token and when scans last came in.
ALTER TABLE "courier_accounts" ADD COLUMN IF NOT EXISTS "push" jsonb;
--> statement-breakpoint
-- The token Fusion Prime already gave Delhivery moves onto Fusion Prime's own Delhivery account.
UPDATE "courier_accounts" SET "push" = jsonb_build_object('token', ps."special_logic"->'delhiveryPush'->>'token')
FROM "platform_settings" ps
WHERE ps."id" = 1 AND ps."special_logic"->'delhiveryPush'->>'token' IS NOT NULL
  AND "courier_accounts"."id" = (SELECT min(c."id") FROM "courier_accounts" c WHERE c."store_id" = 8 AND c."courier" = 'delhivery' AND c."status" = 'connected' AND coalesce((c."creds"->>'viaShopify')::boolean, false) = false);
