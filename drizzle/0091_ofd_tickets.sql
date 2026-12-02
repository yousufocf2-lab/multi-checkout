-- Courier tickets written by the delivery-day caller (OFD / NDR parcels), rewritten by AI for the courier's support form
CREATE TABLE IF NOT EXISTS "ofd_tickets" (
  "id" serial PRIMARY KEY,
  "store_id" integer NOT NULL REFERENCES "stores"("id") ON DELETE CASCADE,
  "order_id" text NOT NULL REFERENCES "orders"("id") ON DELETE CASCADE,
  "member_id" integer,
  "actor" text NOT NULL,
  "original" text NOT NULL,
  "parts" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "status" text NOT NULL DEFAULT 'open',
  "courier_ticket" text,
  "raised_by" text,
  "raised_at" timestamptz,
  "solved_by" text,
  "solved_reason" text,
  "solved_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "ofd_tickets_store_idx" ON "ofd_tickets" ("store_id", "status", "created_at");
CREATE INDEX IF NOT EXISTS "ofd_tickets_order_idx" ON "ofd_tickets" ("order_id");
