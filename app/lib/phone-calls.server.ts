// Call logs from the store's phone system. Superfone's "Outbound Webhook" add-on pushes one JSON object per event to
// /webhooks/call-logs/<token>: ALL_CALLS (call finished), MISSED_CALL, CDR_RECORDING_AVAILABLE, CDR_SUMMARY_READY.
// Deliveries can repeat, so every call is upserted on its cdr_uuid.
import { randomBytes } from "node:crypto";
import { and, desc, eq, gte, lt, sql } from "drizzle-orm";
import { db, orders, storeCalls, stores, type CallHook, type Store } from "~/db.server";

const tenDigits = (p: unknown) => String(p ?? "").replace(/\D/g, "").slice(-10);
const date = (v: unknown) => { const d = typeof v === "string" && v ? new Date(v) : null; return d && !Number.isNaN(d.getTime()) ? d : null; };
const num = (v: unknown) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.round(n) : 0; };

export function hookUrl(base: string, h: CallHook | null | undefined) {
  return h?.token ? `${base.replace(/\/+$/, "")}/webhooks/call-logs/${h.token}` : null;
}

export async function createHook(store: Store) {
  const hook: CallHook = { token: randomBytes(18).toString("base64url"), provider: "superfone", createdAt: new Date().toISOString() };
  await db.update(stores).set({ callHook: hook }).where(eq(stores.id, store.id));
  return hook;
}

export async function storeForToken(token: string) {
  if (!/^[A-Za-z0-9_-]{20,40}$/.test(token)) return null;
  const [s] = await db.select().from(stores).where(sql`${stores.callHook}->>'token' = ${token}`).limit(1);
  return s ?? null;
}

type Payload = Record<string, unknown>;

/** One delivery from Superfone. Returns what was done (for logs). */
export async function handleCallEvent(store: Store, p: Payload) {
  const event = String(p.event ?? "");
  const callId = String(p.cdr_uuid ?? p.cdr_id ?? "").slice(0, 80);
  if (!callId || !["ALL_CALLS", "MISSED_CALL", "CDR_RECORDING_AVAILABLE", "CDR_SUMMARY_READY"].includes(event)) return `ignored ${event || "?"}`;
  const started = date(p.cdr_start) ?? date(p.cdr_end) ?? new Date();
  const agent = [p.staff_first_name, p.staff_last_name].filter((x) => typeof x === "string" && x.trim()).join(" ").trim().slice(0, 80);
  const customer = [p.contact_first_name, p.contact_last_name].filter((x) => typeof x === "string" && x.trim()).join(" ").trim().slice(0, 80);
  const base = {
    storeId: store.id, callId,
    direction: String(p.cdr_call_type ?? "").toUpperCase() === "INBOUND" ? "in" : "out",
    phone: tenDigits(p.cdr_phone ?? (Array.isArray(p.contact_phones) ? (p.contact_phones[0] as { phone?: string })?.phone : "")),
    customerName: customer, agent, agentPhone: tenDigits(p.staff_phone),
    startedAt: started,
  };
  const set: Partial<typeof storeCalls.$inferInsert> = {};
  if (event === "ALL_CALLS" || event === "MISSED_CALL") {
    const disp = String(p.cdr_disposition ?? (event === "MISSED_CALL" ? "NOANSWER" : "")).toUpperCase().slice(0, 30);
    Object.assign(set, {
      disposition: disp, answered: disp === "ANSWER" && Boolean(p.cdr_answer ?? true) && event !== "MISSED_CALL",
      talkSec: event === "MISSED_CALL" ? 0 : num(p.cdr_duration), ringSec: num(p.cdr_ringing_duration),
      startedAt: started, endedAt: date(p.cdr_end),
      ...(agent ? { agent } : {}), ...(customer ? { customerName: customer } : {}),
      ...(base.phone ? { phone: base.phone } : {}), direction: base.direction,
    });
  }
  if (event === "CDR_RECORDING_AVAILABLE" && typeof p.cdr_recording_url === "string" && /^https:\/\//.test(p.cdr_recording_url)) {
    Object.assign(set, { recordingUrl: p.cdr_recording_url.slice(0, 2000), recordingUntil: date(p.cdr_recording_url_expires_at) });
  }
  if (event === "CDR_SUMMARY_READY") {
    const s = p.summary as { summary_text?: string } | null | undefined;
    const text = (typeof p.summary_text === "string" ? p.summary_text : s?.summary_text) ?? null;
    if (text) set.summary = text.slice(0, 4000);
  }
  await db.insert(storeCalls).values({ ...base, ...set } as typeof storeCalls.$inferInsert)
    .onConflictDoUpdate({ target: [storeCalls.storeId, storeCalls.callId], set: Object.keys(set).length ? set : { callId } });
  await db.update(stores).set({ callHook: sql`${stores.callHook} || jsonb_build_object('lastAt', ${new Date().toISOString()}::text, 'count', coalesce((${stores.callHook}->>'count')::int, 0) + 1)` }).where(eq(stores.id, store.id));
  return `${event} ${callId}`;
}

/** IST day range [from, to) for "today" / "yesterday" / "7d" / "30d". */
export function callRange(r: string) {
  const IST = 330 * 60_000;
  const now = new Date();
  const dayStart = new Date(Math.floor((now.getTime() + IST) / 86400_000) * 86400_000 - IST);
  const days = r === "yesterday" ? 1 : r === "7d" ? 6 : r === "30d" ? 29 : 0;
  const from = new Date(dayStart.getTime() - days * 86400_000);
  const to = r === "yesterday" ? dayStart : new Date(now.getTime() + 60_000);
  return { from, to };
}

export async function callReport(storeId: number, from: Date, to: Date) {
  const where = and(eq(storeCalls.storeId, storeId), gte(storeCalls.startedAt, from), lt(storeCalls.startedAt, to));
  const [agents, recent] = await Promise.all([
    db.select({
      agent: storeCalls.agent,
      calls: sql<number>`count(*)::int`,
      out: sql<number>`count(*) filter (where ${storeCalls.direction} = 'out')::int`,
      inc: sql<number>`count(*) filter (where ${storeCalls.direction} = 'in')::int`,
      connected: sql<number>`count(*) filter (where ${storeCalls.answered})::int`,
      missed: sql<number>`count(*) filter (where ${storeCalls.direction} = 'in' and not ${storeCalls.answered})::int`,
      talk: sql<number>`coalesce(sum(${storeCalls.talkSec}), 0)::int`,
      customers: sql<number>`count(distinct ${storeCalls.phone})::int`,
    }).from(storeCalls).where(where).groupBy(storeCalls.agent).orderBy(sql`sum(${storeCalls.talkSec}) desc`),
    db.select().from(storeCalls).where(where).orderBy(desc(storeCalls.startedAt)).limit(300),
  ]);
  // The latest order of each called number, to open it from the call list
  const phones = [...new Set(recent.map((c) => c.phone).filter(Boolean))];
  const byPhone = new Map<string, { id: string; name: string }>();
  if (phones.length) {
    const rows = await db.select({ id: orders.id, name: orders.shopifyOrderName, phone: sql<string>`right(regexp_replace(${orders.customer}->>'phone', '\\D', '', 'g'), 10)` })
      .from(orders).where(and(eq(orders.storeId, storeId), sql`right(regexp_replace(${orders.customer}->>'phone', '\\D', '', 'g'), 10) in (${sql.join(phones.map((p) => sql`${p}`), sql`, `)})`))
      .orderBy(desc(orders.createdAt)).limit(2000);
    for (const r of rows) if (!byPhone.has(r.phone)) byPhone.set(r.phone, { id: r.id, name: r.name ?? `#${r.id.slice(-6).toUpperCase()}` });
  }
  return { agents, recent, orderFor: (p: string) => byPhone.get(p) ?? null };
}
