ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "assign_pinned" boolean NOT NULL DEFAULT false;
