-- The owner (10 Dec 2026): every order is the delivery manager Aryan's (member 6), not only the ones he confirmed on calls
UPDATE "incentive_rules" SET "scope" = 'all' WHERE "member_id" = 6 AND "scope" = 'theirs';
