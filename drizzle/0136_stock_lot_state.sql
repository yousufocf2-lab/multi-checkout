-- Stock pieces can come in already packed (box / panni) or as RTO pieces that go out first
ALTER TABLE "stock_lots" ADD COLUMN IF NOT EXISTS "state" text NOT NULL DEFAULT 'raw';
