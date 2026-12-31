// "WhatsApp messages are not going out": when Meta refuses several messages in a row on a store's own number for a
// reason that hits every message (balance over, limits, account or token trouble), the owner is told at once: a phone
// notification, an email, and a pop-up on the home page. When messages reach customers again, they are told that too.
// A single customer who can't be reached (no WhatsApp, 24-hour window…) never counts.
import { and, eq, inArray, sql } from "drizzle-orm";
import { db, stores, users, waMessages } from "~/db.server";

/** Meta error codes about the number or account, not about one customer or one template. */
const ACCOUNT_CODES = new Set([0, 4, 10, 190, 368, 80007, 130429, 130497, 131005, 131031, 131037, 131042, 131045, 131048, 131057, 131064, 133010]);
const IN_A_ROW = 3;
const WINDOW_MS = 3 * 3600_000; // three failures count together if nothing got through in between
const REMIND_MS = 24 * 3600_000;

const runs = new Map<number, { n: number; first: number; last: number }>();
const busy = new Set<number>();

/** What to do about it, in one line. */
export function waDownReason(code: number) {
  if (code === 131042 || code === 130429) return "Most likely the WhatsApp balance with Meta is over. Check Available funds and add money.";
  if (code === 131037) return "Meta hasn't approved this number's display name. Fix the name in WhatsApp Manager.";
  if (code === 190 || code === 0 || code === 10 || code === 131005) return "The connection to Meta has expired or lost permission. Connect the number again in WhatsApp settings.";
  if (code === 131048 || code === 131064) return "Meta has limited this number because of its quality. Check it in WhatsApp Manager.";
  if (code === 368 || code === 131031 || code === 130497) return "Meta has restricted this WhatsApp account. Check it in WhatsApp Manager.";
  return "Meta is refusing every message on this number. Check it in WhatsApp Manager.";
}
const billingUrl = (waba?: string) => (waba ? `https://business.facebook.com/billing_hub/accounts/details/?asset_id=${waba}&account_type=whatsapp-business-account` : "https://business.facebook.com/wa/manage/home/");
const time = (d: Date) => d.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });

async function tellOwner(storeId: number, ownerId: number | null, title: string, body: string, email: string) {
  if (!ownerId) return;
  const pushed = await import("./push.server").then((p) => p.pushToPeople(ownerId, null, { title, body, link: "/dashboard", tag: `wa-down-${storeId}` })).catch((e) => { console.error("[wa-down] push", e); return 0; });
  const [u] = await db.select({ email: users.email }).from(users).where(eq(users.id, ownerId)).limit(1);
  let mailed = false;
  if (u?.email && process.env.RESEND_API_KEY && process.env.RESEND_API_KEY !== "test") {
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST", signal: AbortSignal.timeout(15_000),
      headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: process.env.MAIL_FROM || "Growpefy <no-reply@growpefy.com>", to: [u.email], subject: title, text: email }),
    }).catch(() => null);
    mailed = Boolean(r?.ok);
    if (!mailed) console.error("[wa-down] email:", r?.status ?? "no answer");
  }
  console.log(`[wa-down] store ${storeId}: "${title}" → ${pushed} phone(s), email ${mailed ? "sent" : u?.email ? "not sent" : "none on the account"}`);
}

/** Meta refused a message. The third in a row for an account-wide reason alerts the owner (again after a day if still down). */
export async function noteWaFailure(storeId: number, code: number | undefined, why: string) {
  if (code == null || !ACCOUNT_CODES.has(code)) return;
  const now = Date.now();
  const r = runs.get(storeId);
  const run = r && now - r.last < WINDOW_MS ? { ...r, n: r.n + 1, last: now } : { n: 1, first: now, last: now };
  runs.set(storeId, run);
  if (run.n < IN_A_ROW || busy.has(storeId)) return;
  busy.add(storeId);
  try {
    const [s] = await db.select({ name: stores.name, ownerId: stores.ownerId, w: stores.waOwn }).from(stores).where(eq(stores.id, storeId)).limit(1);
    if (!s) return;
    if (s.w?.downAlertAt && now - Date.parse(s.w.downAlertAt) < REMIND_MS) return;
    const since = s.w?.downAt ?? new Date(run.first).toISOString();
    const patch = { downAt: since, downAlertAt: new Date(now).toISOString(), downCode: code };
    await db.update(stores).set({ waOwn: sql`${stores.waOwn} || ${JSON.stringify(patch)}::jsonb` }).where(eq(stores.id, storeId));
    console.error(`[wa-down] store ${storeId}: messages failing since ${since} (${why})`);
    const fix = waDownReason(code);
    await tellOwner(storeId, s.ownerId, `${s.name}: WhatsApp messages are not going out`, fix,
      `Customers of ${s.name} have not been getting WhatsApp messages since ${time(new Date(since))}.\n\n${fix}\n\nMeta billing: ${billingUrl(s.w?.wabaId)}\nMeta's reason: ${why}\n\nMessages that failed are not sent again. Until it is fixed, please call customers with parcels out for delivery.\n\nGrowpefy`);
  } finally { busy.delete(storeId); }
}

/** A message reached a customer. Ends the run, and says so if the owner had been alerted (an older message arriving late doesn't count). */
export async function noteWaDelivered(storeId: number, downAt: string | undefined, waMessageId: string | undefined) {
  const run = runs.get(storeId);
  if (!run && !downAt) return;
  const [m] = waMessageId ? await db.select({ at: waMessages.createdAt }).from(waMessages).where(eq(waMessages.waMessageId, waMessageId)).limit(1) : [];
  if (!m) return;
  if (run && m.at.getTime() > run.last) runs.delete(storeId);
  if (!downAt || m.at.getTime() <= Math.max(Date.parse(downAt), run?.last ?? 0)) return;
  const [s] = await db.update(stores).set({ waOwn: sql`${stores.waOwn} - 'downAt' - 'downAlertAt' - 'downCode'` })
    .where(and(eq(stores.id, storeId), sql`${stores.waOwn} ? 'downAt'`)).returning({ name: stores.name, ownerId: stores.ownerId });
  if (s) await tellOwner(storeId, s.ownerId, `✅ ${s.name}: WhatsApp messages are working again`, "Customers are getting messages again.", `WhatsApp messages of ${s.name} are reaching customers again.\n\nGrowpefy`);
}

/** Stores whose messages are failing right now, for the home page. */
export async function waDownAlerts(storeIds: number[]) {
  if (!storeIds.length) return [];
  const rows = await db.select({ name: stores.name, w: stores.waOwn }).from(stores).where(and(inArray(stores.id, storeIds), sql`${stores.waOwn} ? 'downAt'`));
  return rows.map((s) => ({ kind: "whatsapp" as const, tone: "bad", text: `${s.name}: WhatsApp messages are not going out since ${time(new Date(s.w.downAt!))}. ${waDownReason(s.w.downCode ?? -1)}`, url: billingUrl(s.w.wabaId) }));
}

/** Once at start, in the logs: can these alerts reach each owner (phone app installs, email on the account)? */
export async function logAlertReach() {
  const rows = await db.execute(sql`select s.id, s.owner_id, (u.email is not null) as email,
    (select count(*) from push_tokens p where p.user_id = s.owner_id and p.member_id is null)::int as phones,
    (select max(p.seen_at)::text from push_tokens p where p.user_id = s.owner_id and p.member_id is null) as seen
    from stores s left join users u on u.id = s.owner_id where s.wa_own->>'connectedAt' is not null order by s.id`) as unknown as { id: number; owner_id: number | null; email: boolean; phones: number; seen: string | null }[];
  for (const r of rows) console.log(`[wa-down] store ${r.id} (owner ${r.owner_id}): alerts reach ${r.phones} phone(s)${r.seen ? `, last open ${r.seen}` : ""}, email ${r.email ? "yes" : "no"}`);
}
