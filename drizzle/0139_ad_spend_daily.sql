-- Meta ad spend saved day by day, so the P&L and dashboard keep past spend when Meta doesn't answer.
CREATE TABLE IF NOT EXISTS "ad_spend_daily" (
  "store_id" integer NOT NULL REFERENCES "stores"("id") ON DELETE CASCADE,
  "day" date NOT NULL,
  "spend" real NOT NULL DEFAULT 0,
  "purchases" integer NOT NULL DEFAULT 0,
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY ("store_id", "day")
);
