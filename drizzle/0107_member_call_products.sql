-- Order confirmation: a caller can be limited to orders with certain products (comma-separated title words).
ALTER TABLE "team_members" ADD COLUMN IF NOT EXISTS "call_products" text;
