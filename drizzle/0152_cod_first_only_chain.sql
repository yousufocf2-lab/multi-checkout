-- Repeat customers pay online on every linked store: Zavli, Fusion Prime #8 / #17, Fusion Old, A One Market (told on chat, 25 Dec 2026)
UPDATE "stores" SET "cod_first_only" = true WHERE "id" IN (3, 8, 17, 29, 33);
