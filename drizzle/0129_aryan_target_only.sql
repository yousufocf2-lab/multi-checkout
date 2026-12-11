-- The owner (11 Dec 2026): Aryan (member 6) gets only 2% of the profit above the 45% profit target, no other incentive
DELETE FROM "incentive_rules" WHERE "member_id" = 6 AND "type" = 'batch_profit_pct';
