-- Zavli's ₹1,780 subscription runs from 1 Nov 2026 (nothing before)
UPDATE "stores" SET "billing_override" = coalesce("billing_override", '{}'::jsonb) || '{"subscriptionFrom":"2026-11-01"}'::jsonb WHERE "id" = 3;
