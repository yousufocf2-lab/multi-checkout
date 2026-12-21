ALTER TABLE "stock_purchases" ADD COLUMN IF NOT EXISTS "bill_files" jsonb DEFAULT '[]'::jsonb NOT NULL;
--> statement-breakpoint
ALTER TABLE "team_members" ADD COLUMN IF NOT EXISTS "any_owner" boolean DEFAULT false NOT NULL;
