ALTER TABLE "team_leaves" ADD COLUMN IF NOT EXISTS "open_ended" boolean DEFAULT false NOT NULL;--> statement-breakpoint
DO $$ DECLARE r record; BEGIN
  FOR r IN SELECT x.* FROM "team_leaves" x JOIN "team_members" m ON m."id" = x."member_id" JOIN "stores" s ON s."owner_id" = m."owner_id" AND s."id" = 8 WHERE lower(m."name") LIKE 'fareen%' ORDER BY x."id" LOOP
    RAISE NOTICE '[leave] before: #% % to % % % paid % open %', r."id", r."from_date", r."to_date", r."kind", r."status", r."paid_days", r."open_ended";
  END LOOP; END $$;--> statement-breakpoint
UPDATE "team_leaves" l SET "open_ended" = true, "to_date" = '2099-12-31',
  "paid_days" = greatest(0, 5 - coalesce((SELECT sum(coalesce(o."paid_days", o."to_date" - o."from_date" + 1)) FROM "team_leaves" o WHERE o."member_id" = l."member_id" AND o."id" <> l."id" AND o."status" = 'approved' AND o."kind" = 'full'), 0))
WHERE l."id" = (SELECT x."id" FROM "team_leaves" x JOIN "team_members" m ON m."id" = x."member_id" JOIN "stores" s ON s."owner_id" = m."owner_id" AND s."id" = 8
  WHERE m."scope" = 'owner' AND m."active" AND lower(m."name") LIKE 'fareen%' AND x."status" = 'approved' AND x."kind" = 'full' AND x."to_date" BETWEEN '2026-12-30' AND '2027-01-02' ORDER BY x."to_date" DESC, x."id" DESC LIMIT 1);--> statement-breakpoint
DO $$ DECLARE r record; BEGIN
  FOR r IN SELECT x.* FROM "team_leaves" x JOIN "team_members" m ON m."id" = x."member_id" JOIN "stores" s ON s."owner_id" = m."owner_id" AND s."id" = 8 WHERE lower(m."name") LIKE 'fareen%' ORDER BY x."id" LOOP
    RAISE NOTICE '[leave] after: #% % to % % % paid % open %', r."id", r."from_date", r."to_date", r."kind", r."status", r."paid_days", r."open_ended";
  END LOOP; END $$;
