-- Wallet: minimum recharge ₹100 (was ₹2,000)
ALTER TABLE "platform_settings" ALTER COLUMN "min_recharge_paise" SET DEFAULT 10000;--> statement-breakpoint
UPDATE "platform_settings" SET "min_recharge_paise" = 10000 WHERE "min_recharge_paise" > 10000;
