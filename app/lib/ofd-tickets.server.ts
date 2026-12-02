// Courier tickets from delivery-day calls (OFD / NDR parcels). The caller writes the problem in any language;
// the AI turns it into short professional English for the courier's support form: 1–3 parts, each ≤300 characters.
// A ticket is solved when the parcel is delivered or goes RTO, or when someone marks it solved.
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { db, ofdTickets, orders, type Store } from "~/db.server";
import { aiModel } from "./ai.server";
import { courierById } from "./courier-catalog";

export const TICKET_MAX = 300;
const FINAL = ["delivered", "rto", "rto_transit", "returned", "cancelled"];

/** Split text into pieces of at most `max` characters, at sentence or word ends. */
export function splitParts(text: string, max = TICKET_MAX): string[] {
  const out: string[] = [];
  let rest = text.replace(/\s+/g, " ").trim();
  while (rest.length > max) {
    const cut = rest.slice(0, max);
    const at = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("; "));
    const end = at > max * 0.5 ? at + 1 : cut.lastIndexOf(" ") > max * 0.5 ? cut.lastIndexOf(" ") : max;
    out.push(rest.slice(0, end).trim());
    rest = rest.slice(end).trim();
  }
  if (rest) out.push(rest);
  return out.slice(0, 3);
}

/** The caller's note → professional English parts. Falls back to the note itself if the AI isn't reachable. */
export async function rewriteTicket(note: string, ctx: { awb: string | null; order: string; courier: string; status: string; ndrReason: string | null }) {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) return { parts: splitParts(note), ai: false };
  const system = [
    "You write customer-issue tickets for an Indian courier's support form (e.g. Delhivery), on behalf of an online store.",
    "Input: a staff member's short note about a customer's problem with a parcel, in Hindi, Hinglish, English or any language.",
    "Output: the same problem in clear, polite, professional English, as few words as possible. Mention the AWB once. State what happened and what we want the courier to do (e.g. re-attempt delivery, call the customer first, deliver to the correct address, check the delivery agent).",
    "Do not invent facts that are not in the note or the details. No greetings, no sign-off, no customer phone numbers.",
    `Each part must be at most ${TICKET_MAX} characters including spaces. Use one part if it fits; only if it truly doesn't, use 2 or at most 3 parts, each complete on its own.`,
    "Reply with only the ticket text, nothing else: no JSON, no quotes, no headings, no notes.",
    "If you need more than one part, put a line with only --- between the parts.",
  ].join("\n");
  const user = `Details: AWB ${ctx.awb ?? "not available"} · order ${ctx.order} · courier ${ctx.courier} · status ${ctx.status}${ctx.ndrReason ? ` · courier's last remark: ${ctx.ndrReason}` : ""}\nStaff note: ${note}`;
  try {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: aiModel(), max_tokens: 600, system, messages: [{ role: "user", content: user }] }),
      signal: AbortSignal.timeout(30_000),
    });
    const j = (await res.json().catch(() => ({}))) as { content?: { type: string; text?: string }[]; stop_reason?: string; error?: { message?: string } };
    const text = (j.content ?? []).filter((b) => b.type === "text").map((b) => b.text ?? "").join("").trim();
    if (!text) throw new Error(`empty reply (${res.status} ${j.error?.message ?? j.stop_reason ?? ""})`);
    // Plain text; parts split by a line of ---. A JSON reply (older prompt habit) is read too.
    let parts: string[] = [];
    const m = /\{[\s\S]*"parts"[\s\S]*\}/.exec(text);
    if (m) { try { const p = JSON.parse(m[0]) as { parts?: unknown }; if (Array.isArray(p.parts)) parts = p.parts.map(String); } catch { /* not JSON */ } }
    if (!parts.length) parts = text.split(/\n\s*-{3,}\s*\n/);
    parts = parts.map((p) => p.replace(/^["'`]+|["'`]+$/g, "").replace(/\s+/g, " ").trim()).filter(Boolean);
    if (!parts.length) throw new Error(`no parts in: ${text.slice(0, 200)}`);
    // Hold the limit even if the model ran over
    const fixed = parts.flatMap((p) => (p.length > TICKET_MAX ? splitParts(p) : [p])).slice(0, 3);
    return { parts: fixed, ai: true };
  } catch (e) {
    console.error("[ofd-ticket] rewrite failed:", e instanceof Error ? e.message : e);
    return { parts: splitParts(note), ai: false };
  }
}

export async function createTicket(store: Store, orderId: string, me: number | null, by: string, noteIn: string) {
  const note = noteIn.replace(/\s+/g, " ").trim().slice(0, 1000);
  if (note.length < 3) return { error: "Write what the customer said." };
  const [o] = await db.select({
    id: orders.id, name: orders.shopifyOrderName, awb: orders.awb, courier: orders.courier, ship: orders.shipStatus, raw: orders.shipStatusRaw,
    ndrReason: orders.ndrReason, assigned: orders.ofdAssignedTo,
  }).from(orders).where(and(eq(orders.id, orderId), eq(orders.storeId, store.id))).limit(1);
  if (!o) return { error: "Order not found." };
  if (o.ship !== "out_for_delivery" && o.ship !== "ndr") return { error: "Tickets are only for parcels out for delivery or in NDR." };
  if (me != null && o.assigned !== me) return { error: "This parcel is assigned to someone else." };
  const courier = (o.courier ? courierById(o.courier)?.name : null) ?? "Courier";
  const r = await rewriteTicket(note, { awb: o.awb, order: o.name ?? `#${o.id.slice(-6).toUpperCase()}`, courier, status: o.raw || o.ship, ndrReason: o.ndrReason });
  const [t] = await db.insert(ofdTickets).values({ storeId: store.id, orderId: o.id, memberId: me, actor: by, original: note, parts: r.parts }).returning();
  return { ok: r.ai ? "Ticket ready. Copy it into the courier's form." : "Ticket saved (AI unavailable, your note is used as is).", ticket: { id: t.id, parts: t.parts } };
}

/** Solves open tickets whose parcel is delivered / RTO / cancelled. */
async function autoSolve(storeId: number) {
  await db.execute(sql`
    update ofd_tickets t set status = 'solved', solved_at = now(), solved_by = 'Automatic',
      solved_reason = case when o.ship_status = 'delivered' then 'Delivered' when o.ship_status = 'cancelled' then 'Cancelled' else 'RTO' end
    from orders o where o.id = t.order_id and t.store_id = ${storeId} and t.status <> 'solved'
      and o.ship_status in (${sql.join(FINAL.map((s) => sql`${s}`), sql`, `)})`);
}

export type TicketFilter = "open" | "raised" | "solved";
export const TICKET_FILTERS: TicketFilter[] = ["open", "raised", "solved"];

export async function ticketBoard(store: Store, filter: TicketFilter, query = "") {
  await autoSolve(store.id);
  const counts = await db.select({ s: ofdTickets.status, n: sql<number>`count(*)::int` }).from(ofdTickets).where(eq(ofdTickets.storeId, store.id)).groupBy(ofdTickets.status);
  const term = query.replace(/[\\%_]/g, "\\$&");
  const digits = query.replace(/\D/g, "");
  const rows = await db.select({
    id: ofdTickets.id, orderId: ofdTickets.orderId, actor: ofdTickets.actor, original: ofdTickets.original, parts: ofdTickets.parts, status: ofdTickets.status,
    courierTicket: ofdTickets.courierTicket, raisedBy: ofdTickets.raisedBy, raisedAt: ofdTickets.raisedAt, solvedBy: ofdTickets.solvedBy, solvedReason: ofdTickets.solvedReason,
    solvedAt: ofdTickets.solvedAt, createdAt: ofdTickets.createdAt,
    name: orders.shopifyOrderName, customer: orders.customer, awb: orders.awb, courier: orders.courier, ship: orders.shipStatus,
  }).from(ofdTickets).innerJoin(orders, eq(orders.id, ofdTickets.orderId))
    .where(and(eq(ofdTickets.storeId, store.id), eq(ofdTickets.status, filter), query ? sql`(${orders.shopifyOrderName} ilike ${`%${term}%`} or ${orders.awb} ilike ${`%${term}%`}
      or concat_ws(' ', ${orders.customer}->>'firstName', ${orders.customer}->>'lastName') ilike ${`%${term}%`}
      ${digits.length >= 5 ? sql`or ${orders.customer}->>'phone' like ${`%${digits.slice(-10)}%`}` : sql``})` : undefined))
    .orderBy(desc(ofdTickets.createdAt)).limit(200);
  const c = Object.fromEntries(counts.map((x) => [x.s, x.n])) as Partial<Record<TicketFilter, number>>;
  return {
    counts: { open: c.open ?? 0, raised: c.raised ?? 0, solved: c.solved ?? 0 },
    items: rows.map((r) => ({
      id: r.id, orderId: r.orderId, order: r.name ?? `#${r.orderId.slice(-6).toUpperCase()}`, customer: `${r.customer?.firstName ?? ""} ${r.customer?.lastName ?? ""}`.trim() || "Customer",
      phone: r.customer?.phone ?? "", awb: r.awb, courier: (r.courier ? courierById(r.courier)?.name : null) ?? "Courier", ship: r.ship,
      actor: r.actor, original: r.original, parts: r.parts ?? [], status: r.status, courierTicket: r.courierTicket,
      raisedBy: r.raisedBy, raisedAt: r.raisedAt?.toISOString() ?? null, solvedBy: r.solvedBy, solvedReason: r.solvedReason,
      solvedAt: r.solvedAt?.toISOString() ?? null, createdAt: r.createdAt.toISOString(),
    })),
  };
}

export async function updateTicket(store: Store, id: number, by: string, action: "raise" | "solve" | "reopen", courierTicket = "") {
  const [t] = await db.select({ id: ofdTickets.id, status: ofdTickets.status }).from(ofdTickets).where(and(eq(ofdTickets.id, id), eq(ofdTickets.storeId, store.id))).limit(1);
  if (!t) return { error: "Ticket not found." };
  const now = new Date();
  if (action === "raise") {
    await db.update(ofdTickets).set({ status: "raised", raisedBy: by, raisedAt: now, courierTicket: courierTicket.trim().slice(0, 60) || null }).where(eq(ofdTickets.id, id));
    return { ok: "Marked as raised with the courier." };
  }
  if (action === "solve") {
    await db.update(ofdTickets).set({ status: "solved", solvedBy: by, solvedAt: now, solvedReason: "Marked solved" }).where(eq(ofdTickets.id, id));
    return { ok: "Ticket solved." };
  }
  await db.update(ofdTickets).set({ status: "open", solvedBy: null, solvedAt: null, solvedReason: null }).where(eq(ofdTickets.id, id));
  return { ok: "Ticket opened again." };
}

/** Open (not solved) ticket count per order, for the badge on delivery-day cards. */
export async function openTicketsFor(storeId: number, orderIds: string[]) {
  if (!orderIds.length) return new Map<string, number>();
  const rows = await db.select({ o: ofdTickets.orderId, n: sql<number>`count(*)::int` }).from(ofdTickets)
    .where(and(eq(ofdTickets.storeId, storeId), inArray(ofdTickets.orderId, orderIds), sql`${ofdTickets.status} <> 'solved'`)).groupBy(ofdTickets.orderId);
  return new Map(rows.map((r) => [r.o, r.n]));
}

/** Writes the English version again from the original note (e.g. the AI was down the first time). */
export async function rewriteExisting(store: Store, id: number) {
  const [t] = await db.select({ id: ofdTickets.id, original: ofdTickets.original, orderId: ofdTickets.orderId }).from(ofdTickets).where(and(eq(ofdTickets.id, id), eq(ofdTickets.storeId, store.id))).limit(1);
  if (!t) return { error: "Ticket not found." };
  const [o] = await db.select({ name: orders.shopifyOrderName, awb: orders.awb, courier: orders.courier, ship: orders.shipStatus, raw: orders.shipStatusRaw, ndrReason: orders.ndrReason })
    .from(orders).where(eq(orders.id, t.orderId)).limit(1);
  const r = await rewriteTicket(t.original, { awb: o?.awb ?? null, order: o?.name ?? `#${t.orderId.slice(-6).toUpperCase()}`, courier: (o?.courier ? courierById(o.courier)?.name : null) ?? "Courier", status: o?.raw || o?.ship || "", ndrReason: o?.ndrReason ?? null });
  if (!r.ai) return { error: "The AI couldn't write it right now. Try again in a minute." };
  await db.update(ofdTickets).set({ parts: r.parts }).where(eq(ofdTickets.id, t.id));
  return { ok: "Ticket rewritten." };
}

let tested = false;
/** One-off check (delete after use): does the rewrite work on the server? */
export async function testRewrite() {
  if (tested) return; tested = true;
  const r = await rewriteTicket("customer bol raha delivery boy ne call nahi kiya aur fake attempt daal diya, kal subah 10 baje ke baad bhejo", { awb: "4559651011818", order: "#ZA1273", courier: "Delhivery", status: "Out for delivery", ndrReason: null });
  console.log(`[ofd-ticket-test] ${JSON.stringify(r)}`);
}
