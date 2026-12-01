// OTP pricing: the first code of a request is charged; the next 2 resends to the same number are free;
// the 4th send onwards is charged again (₹ per code). Sends to one number on one store with ≤15 min between
// them are one request. Applies from 19 Nov 2026 (IST).
import { sql } from "drizzle-orm";
import { db } from "~/db.server";
import { chargeUsage } from "./wallet.server";

export const FREE_RESENDS_FROM = new Date("2026-11-19T00:00:00+05:30");
const GAP_MS = 15 * 60_000;

/** 1 = first code of the request, 2 = first resend, … (counting this send, which must already be saved). */
export async function otpSendPosition(storeId: number, phone: string, otpId: string) {
  const p = phone.replace(/\D/g, "").slice(-10);
  const rows = (await db.execute(sql`
    select id, created_at from (
      select id, created_at from checkout_otps where store_id = ${storeId} and right(regexp_replace(phone, '\\D', '', 'g'), 10) = ${p}
      union all
      select id, created_at from customer_otps where store_id = ${storeId} and channel = 'phone' and right(regexp_replace(target, '\\D', '', 'g'), 10) = ${p}
    ) s where created_at > now() - interval '6 hours' order by created_at desc, id desc limit 30`)) as unknown as { id: string; created_at: string | Date }[];
  const i = rows.findIndex((r) => r.id === otpId);
  if (i < 0) return 1;
  let pos = 1, prev = new Date(rows[i].created_at).getTime();
  for (const r of rows.slice(i + 1)) {
    const t = new Date(r.created_at).getTime();
    if (prev - t > GAP_MS) break;
    pos++; prev = t;
  }
  return pos;
}

/** Charges one OTP send unless it's the 2nd or 3rd send of the request (free). */
export async function chargeOtp(storeId: number, phone: string, otpId: string, note: string) {
  if (Date.now() >= FREE_RESENDS_FROM.getTime()) {
    const pos = await otpSendPosition(storeId, phone, otpId).catch(() => 1);
    if (pos === 2 || pos === 3) return null;
  }
  return chargeUsage(storeId, "otp", otpId, note);
}
