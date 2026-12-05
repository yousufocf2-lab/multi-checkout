-- Usage charged in fractions of a paisa (e.g. a Wai reply at 18.9 paise): what's left over carries to the next charge
ALTER TABLE "wallets" ADD COLUMN IF NOT EXISTS "usage_carry_milli" integer NOT NULL DEFAULT 0;
-- Per-store billing overrides (super admin): subscription per month for P&L, sale fee %
ALTER TABLE "stores" ADD COLUMN IF NOT EXISTS "billing_override" jsonb;
-- New WhatsApp prices from today (past ledger entries keep what they were charged): every template message 7 paise,
-- inbox reply 7 paise, Wai reply 18.9 paise
UPDATE "platform_settings" SET "rates" = "rates" || '{"waConfirm":7,"waTracking":7,"waPromo":7,"waReply":7,"waFollowup":7,"waRecovery":7,"waAi":18.9}'::jsonb;
UPDATE "wallets" SET "rates" = "rates" - 'waConfirm' - 'waTracking' - 'waPromo' - 'waReply' - 'waFollowup' - 'waRecovery' - 'waAi' WHERE "rates" IS NOT NULL;
-- Zavli: no sale fee; its subscription is ₹1,780 a month
UPDATE "stores" SET "billing_override" = '{"subscriptionPaise":178000,"saleFeeBps":0}'::jsonb WHERE "id" = 3;
