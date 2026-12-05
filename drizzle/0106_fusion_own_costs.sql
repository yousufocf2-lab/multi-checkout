-- Fusion Prime is the owner's own store: no subscription, no sale fee, no server bill; its real costs are
-- OTP ₹0.40, WhatsApp template ₹0.11, Wai reply ₹0.12 (team replies free), counted from day one in the P&L
UPDATE "wallets" SET "rates" = coalesce("rates", '{}'::jsonb) || '{"saleFeeBps":0,"otp":40,"waConfirm":11,"waTracking":11,"waPromo":11,"waFollowup":11,"waRecovery":11,"waReply":0,"waAi":12}'::jsonb WHERE "store_id" = 8;
UPDATE "stores" SET "billing_override" = coalesce("billing_override", '{}'::jsonb) || '{"subscriptionPaise":0,"saleFeeBps":0,"pnlFromCounts":true,"noHosting":true}'::jsonb WHERE "id" = 8;
