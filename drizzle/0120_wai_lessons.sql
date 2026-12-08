CREATE TABLE IF NOT EXISTS "wai_lessons" (
  "id" serial PRIMARY KEY,
  "owner_id" integer NOT NULL,
  "store_ids" jsonb,
  "question" text NOT NULL DEFAULT '',
  "wrong" text NOT NULL DEFAULT '',
  "answer" text NOT NULL,
  "source" text NOT NULL DEFAULT 'manual',
  "status" text NOT NULL DEFAULT 'active',
  "created_by" text,
  "conv_id" integer,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "wai_lessons_owner_idx" ON "wai_lessons" ("owner_id", "status");
--> statement-breakpoint
-- The owner's corrections of 8 Dec 2026 (CiberModa watch: no checking before paying on COD; how a COD refund reaches them)
INSERT INTO "wai_lessons" ("owner_id", "store_ids", "question", "wrong", "answer", "source", "created_by")
SELECT DISTINCT s."owner_id", '[3,8,17,29,33]'::jsonb, l.q, l.w, l.a, 'correction', 'Yusuf'
FROM "stores" s, (VALUES
  ('Watch check karne ke bad payment kar sakta hu?',
   'Bilkul sir, aap COD mein delivery par watch dekh kar payment kar sakte hain.',
   'Never say they can check, see, open or try the watch before paying. Say: the watch comes sealed-packed and its warranty starts as soon as it is switched on; courier companies allow open box only on prepaid orders, and we ship through 3rd party logistics, so we can''t officially get the box opened or the watch checked at delivery. But they are fully covered: within 7 days of delivery they can write "Return" or "Replace" on this same WhatsApp, an executive calls them within 3 working hours, and the watch is replaced.'),
  ('Mujhe pasand na aaye to order cancel bhi kar sakta hu?',
   'Ji sir, aap delivery ke waqt watch dekh kar hi order lein, aap chahein to mana bhi kar sakte hain.',
   'Don''t talk about seeing the watch at delivery and don''t invite them to refuse the parcel. Win their trust: our relationship doesn''t end at delivery, we stay in touch with every customer after it. If they don''t like it, within 7 days they write "Return" or "Replace" on this WhatsApp and the team handles it (7-day replacement/return, Assured by Meesho).'),
  ('Pasand naa aane par bhi payment karna hoga kya?',
   'Ji sir, order Cash on delivery hai, payment delivery ke waqt hi hoga. Watch dekh kar hi aap payment karein.',
   'Yes, on Cash on Delivery they pay at delivery (no seeing/checking first, don''t mention it). Then reassure: if they don''t like it, within 7 days they write "Return" on this WhatsApp, the team calls and arranges the return/replacement and refund.'),
  ('COD delivery hai to paise account me kaise aayega?',
   'Sir, COD mein aap pehle payment nahi karte. Delivery ke waqt watch dekh kar payment karte hain... paisa 7 din mein aapke source account mein wapas aa jayega.',
   'Understand the real question: they paid in cash, so how can a refund reach their account? Answer exactly that: yes, on COD the payment is in cash, but a refund can''t be given back in cash. When they write "Return" or "Replace", the team calls them and takes their UPI ID or bank account, and the refund is sent there. Never say "source account" for a COD order.')
) AS l(q, w, a)
WHERE s."id" IN (3, 8, 17, 29, 33) AND s."owner_id" IS NOT NULL;
