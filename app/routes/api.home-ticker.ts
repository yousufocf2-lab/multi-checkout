// Headlines for the store home's ticker (runs above the metrics box, like a news channel's strip): today's orders,
// shipping, deliveries, profit, each team member's calls and this month's incentive, the delivery manager's work and
// what Wai did. Owners only (it shows team pay). Cached for 5 minutes per owner and store selection.
import { json, type LoaderFunctionArgs } from "@remix-run/node";
import { and, eq, gte, inArray, isNull, lte, sql } from "drizzle-orm";
import { db, teamBreaks, teamLeaves, teamMembers } from "~/db.server";
import { isPrincipal, requireViewer, viewerStores } from "~/lib/auth.server";
import { istToday, type Range } from "~/lib/dates";
import { memberBatch } from "~/lib/payroll.server";
import { pnl } from "~/lib/pnl.server";
import { dashboardScope } from "~/lib/selection.server";
import { teamReport } from "~/lib/team-report.server";
import { BREAK_KINDS, breakMinutesToday, type BreakKind } from "~/lib/team-time.server";

type Item = { icon: string; text: string; tone?: "good" | "bad" };
const cache = new Map<string, { at: number; items: Item[] }>();
const inr = (paise: number) => `${paise < 0 ? "−" : ""}₹${Math.round(Math.abs(paise) / 100).toLocaleString("en-IN")}`;
const n = (v: unknown) => Number(v ?? 0) || 0;
const plural = (c: number, one: string, many = `${one}s`) => `${c.toLocaleString("en-IN")} ${c === 1 ? one : many}`;

export async function loader({ request }: LoaderFunctionArgs) {
  const viewer = await requireViewer(request);
  if (!isPrincipal(viewer)) return json({ items: [] });
  const all = await viewerStores(viewer);
  const { scope } = await dashboardScope(request, all);
  if (!scope.length || scope.length > 12) return json({ items: [] });
  const key = scope.map((s) => s.id).sort().join(",");
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < 2 * 60_000) return json({ items: hit.items }, { headers: { "Cache-Control": "no-store" } });

  const today = istToday();
  const range: Range = { preset: "today", since: today, until: today };
  const from = new Date(Date.parse(`${today}T00:00:00+05:30`)), to = new Date(from.getTime() + 86400_000);
  const ids = sql.join(scope.map((s) => sql`${s.id}`), sql`, `);
  const F = from.toISOString(), T = to.toISOString();
  const items: Item[] = [];

  const [[c], [w], profits, reports, [tk]] = await Promise.all([
    db.execute(sql`select
        count(*) filter (where created_at >= ${F}::timestamptz and created_at < ${T}::timestamptz and status not in ('failed','pending'))::int orders,
        count(*) filter (where shipped_at >= ${F}::timestamptz and shipped_at < ${T}::timestamptz)::int shipped,
        count(*) filter (where delivered_at >= ${F}::timestamptz and delivered_at < ${T}::timestamptz)::int delivered,
        coalesce(sum(total) filter (where delivered_at >= ${F}::timestamptz and delivered_at < ${T}::timestamptz), 0)::bigint delivered_value,
        count(*) filter (where ofd_at >= ${F}::timestamptz and ofd_at < ${T}::timestamptz)::int ofd,
        count(*) filter (where rto_started_at >= ${F}::timestamptz and rto_started_at < ${T}::timestamptz)::int rto,
        count(*) filter (where ndr_at >= ${F}::timestamptz and ndr_at < ${T}::timestamptz)::int ndr
      from orders where store_id in (${ids}) and created_at > now() - interval '60 days'`) as unknown as Promise<Record<string, unknown>[]>,
    db.execute(sql`select
        count(*) filter (where call_by = 'Wai' and call_status = 'confirmed' and call_at >= ${F}::timestamptz)::int confirmed,
        count(*) filter (where call_by = 'Wai' and call_status = 'cancelled' and call_at >= ${F}::timestamptz)::int cancelled,
        count(*) filter (where (wai_call->>'kind') in ('ndr','rto') and (wai_call->>'at')::timestamptz >= ${F}::timestamptz)::int asked
      from orders where store_id in (${ids}) and created_at > now() - interval '60 days'`) as unknown as Promise<Record<string, unknown>[]>,
    Promise.all(scope.map((s) => pnl(s, range, { all: true }).catch(() => null))),
    Promise.all(scope.map((s) => teamReport(s, from, to).catch(() => null))),
    db.execute(sql`select count(*) filter (where ticket_at >= ${F}::timestamptz)::int tickets, count(*) filter (where done_at >= ${F}::timestamptz)::int solved,
        count(*) filter (where status in ('open','ticket'))::int open
      from delivery_issues where store_id in (${ids})`) as unknown as Promise<Record<string, unknown>[]>,
  ]);

  // Store
  items.push({ icon: "cart", text: `Today: ${plural(n(c?.orders), "order")}` });
  if (n(c?.shipped)) items.push({ icon: "shipping", text: `${plural(n(c?.shipped), "order")} shipped today` });
  if (n(c?.ofd)) items.push({ icon: "shipping", text: `${plural(n(c?.ofd), "parcel")} out for delivery today` });
  if (n(c?.delivered)) items.push({ icon: "check", text: `${plural(n(c?.delivered), "order")} delivered today · ${inr(n(c?.delivered_value))}`, tone: "good" });
  const profit = profits.reduce((a, p) => a + (p?.profit ?? 0), 0);
  if (profits.some(Boolean)) items.push({ icon: "chart", text: `Profit today (P&L): ${inr(profit)}`, tone: profit >= 0 ? "good" : "bad" });
  if (n(c?.ndr)) items.push({ icon: "alert", text: `${plural(n(c?.ndr), "failed delivery", "failed deliveries")} (NDR) today`, tone: "bad" });
  if (n(c?.rto)) items.push({ icon: "alert", text: `${plural(n(c?.rto), "parcel")} went back (RTO) today`, tone: "bad" });

  // Team: today's calls per member, then this month's incentive so far
  const by = new Map<number, { name: string; attempts: number; confirmed: number; cancelled: number; ofd: number; ofdDelivered: number; abandoned: number }>();
  for (const r of reports) for (const m of r?.members ?? []) {
    const x = by.get(m.id) ?? { name: m.name, attempts: 0, confirmed: 0, cancelled: 0, ofd: 0, ofdDelivered: 0, abandoned: 0 };
    x.attempts += m.confirm.attempts; x.confirmed += m.confirm.confirmed; x.cancelled += m.confirm.cancelled;
    x.ofd += m.ofd.calls; x.ofdDelivered += m.ofd.delivered; x.abandoned += m.abandoned.converted;
    by.set(m.id, x);
  }
  const ownerId = scope[0].ownerId;
  const scopeIds = scope.map((x) => x.id);
  const staff = ownerId ? (await db.select({ id: teamMembers.id, name: teamMembers.name, storeIds: teamMembers.storeIds }).from(teamMembers)
    .where(and(eq(teamMembers.ownerId, ownerId), eq(teamMembers.kind, "staff"), eq(teamMembers.active, true))))
    .filter((m) => by.has(m.id) || !m.storeIds || m.storeIds.some((id) => scopeIds.includes(id))) : [];
  const month = today.slice(0, 7);
  const pay = new Map((await Promise.all(staff.map(async (s) => {
    const b = await memberBatch(s.id, month).catch(() => null);
    return [s.id, b?.hasRules ? b.incentive : null] as const;
  }))));
  for (const [id, x] of by) {
    const first = x.name.split(" ")[0];
    const parts: string[] = [];
    if (x.attempts) parts.push(`${plural(x.attempts, "call")} · ${x.confirmed} confirmed${x.cancelled ? ` · ${x.cancelled} cancelled` : ""}`);
    if (x.ofd) parts.push(`${plural(x.ofd, "delivery call")}${x.ofdDelivered ? ` · ${x.ofdDelivered} delivered` : ""}`);
    if (x.abandoned) parts.push(`${plural(x.abandoned, "abandoned checkout")} converted`);
    if (parts.length) items.push({ icon: "phone", text: `${first} today: ${parts.join(" · ")}` });
  }
  // Who is on leave today / on a break right now, and break time today
  const sids = staff.map((m) => m.id);
  if (sids.length) {
    const [leaves, mins, open] = await Promise.all([
      db.select({ id: teamLeaves.memberId, kind: teamLeaves.kind }).from(teamLeaves).where(and(inArray(teamLeaves.memberId, sids), eq(teamLeaves.status, "approved"),
        lte(teamLeaves.fromDate, today), gte(teamLeaves.toDate, today))),
      breakMinutesToday(sids),
      db.select({ id: teamBreaks.memberId, kind: teamBreaks.kind, at: teamBreaks.startedAt }).from(teamBreaks)
        .where(and(inArray(teamBreaks.memberId, sids), isNull(teamBreaks.endedAt), gte(teamBreaks.startedAt, from))),
    ]);
    for (const m of staff) {
      const first = m.name.split(" ")[0];
      const lv = leaves.find((l) => l.id === m.id);
      if (lv) { items.push({ icon: "calendar", text: `${first} is on ${lv.kind === "half" ? "half-day leave" : "leave"} today`, tone: "bad" }); continue; }
      const b = open.find((x) => x.id === m.id);
      const total = mins.get(m.id) ?? 0;
      if (b) {
        const since = new Date(b.at.getTime() + 330 * 60_000).toISOString().slice(11, 16);
        const h = Number(since.slice(0, 2));
        items.push({ icon: "clock", text: `${first} is on a ${BREAK_KINDS[b.kind as BreakKind] ?? "Break"} break since ${((h + 11) % 12) + 1}:${since.slice(3)} ${h >= 12 ? "pm" : "am"} · ${total} min break today`, tone: "bad" });
      } else if (total > 0) items.push({ icon: "clock", text: `${first}: ${total} min break today` });
    }
  }

  // This month's incentive so far, for everyone with incentive rules (₹0 shows too)
  for (const m of staff) {
    const inc = pay.get(m.id);
    if (inc != null) items.push({ icon: "wallet", text: `${m.name.split(" ")[0]}'s incentive this month so far: ${inr(inc)}`, tone: inc > 0 ? "good" : undefined });
  }

  // Delivery manager and Wai
  if (n(tk?.tickets) || n(tk?.solved)) items.push({ icon: "check", text: `Courier complaints today: ${n(tk?.tickets)} filed · ${n(tk?.solved)} solved${n(tk?.open) ? ` · ${n(tk?.open)} still open` : ""}` });
  if (n(w?.confirmed) || n(w?.cancelled)) items.push({ icon: "chat", text: `Wai today: ${plural(n(w?.confirmed), "order")} confirmed on WhatsApp${n(w?.cancelled) ? ` · ${n(w?.cancelled)} cancelled by the customer` : ""}` });
  if (n(w?.asked)) items.push({ icon: "chat", text: `Wai messaged ${plural(n(w?.asked), "customer")} about failed deliveries / returns today` });

  cache.set(key, { at: Date.now(), items });
  return json({ items }, { headers: { "Cache-Control": "no-store" } });
}
