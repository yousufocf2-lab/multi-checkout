-- Future delivery: the customer wants the parcel on this date; it ships (longest delivery time for the state + 1 day) before
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "deliver_on" date;
