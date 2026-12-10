// Headlines for the store home's ticker (runs above the metrics box, like a news channel's strip): today's orders,
// shipping, deliveries, profit, each team member's calls and this month's incentive, the delivery manager's work and
// what Wai did. Owners only (it shows team pay). Cached for 5 minutes per owner and store selection.
import { json, type LoaderFunctionArgs } from "@remix-run/node";
import { and, eq, gte, inArray, isNull, lte, sql } from "drizzle-orm";
import { db, teamBreaks, teamLeaves, teamMembers, type Store } from "~/db.server";
import { aiModel } from "~/lib/ai.server";
import { isPrincipal, requireViewer, viewerStores } from "~/lib/auth.server";
import { istToday, type Range } from "~/lib/dates";
import { memberBatch } from "~/lib/payroll.server";
import { pnl } from "~/lib/pnl.server";
import { dashboardScope } from "~/lib/selection.server";
import { teamReport } from "~/lib/team-report.server";
import { BREAK_KINDS, breakMinutesToday, type BreakKind } from "~/lib/team-time.server";

type Item = { icon: string; text: string; tone?: "good" | "bad"; fun?: boolean };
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
  const from = new Date(Date.parse(`${today}T00:00:00+05:30`)), to = new Date(from.getTime() + 86400_000);
  const ids = sql.join(scope.map((s) => sql`${s.id}`), sql`, `);
  const F = from.toISOString(), T = to.toISOString();
  const items: Item[] = [];

  const [[c], [w], reports, [tk]] = await Promise.all([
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
  // Profit: last month, this month so far, and the last 4 finished weekly batches (1–7, 8–14, 15–21, 22–end)
  const prof = await profitBlock(scope, today).catch(() => null);
  if (prof) {
    for (const b of prof.batches) items.push({ icon: "chart", text: `${b.label} batch profit: ${inr(b.profit)}`, tone: b.profit >= 0 ? "good" : "bad" });
    items.push({ icon: "chart", text: `${prof.last.label} profit: ${inr(prof.last.profit)}`, tone: prof.last.profit >= 0 ? "good" : "bad" });
    items.push({ icon: "chart", text: `${prof.cur.label} so far: ${inr(prof.cur.profit)}`, tone: prof.cur.profit >= 0 ? "good" : "bad" });
  }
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

  // Last month's targets: reached or missed, per person (kept 30 minutes)
  for (const f of await targetFacts(staff, today).catch(() => [])) items.push(f);

  // Delivery manager and Wai
  if (n(tk?.tickets) || n(tk?.solved)) items.push({ icon: "check", text: `Courier complaints today: ${n(tk?.tickets)} filed · ${n(tk?.solved)} solved${n(tk?.open) ? ` · ${n(tk?.open)} still open` : ""}` });
  if (n(w?.confirmed) || n(w?.cancelled)) items.push({ icon: "chat", text: `Wai today: ${plural(n(w?.confirmed), "order")} confirmed on WhatsApp${n(w?.cancelled) ? ` · ${n(w?.cancelled)} cancelled by the customer` : ""}` });
  if (n(w?.asked)) items.push({ icon: "chat", text: `Wai messaged ${plural(n(w?.asked), "customer")} about failed deliveries / returns today` });

  // Fun headlines written by Wai from the same real numbers (made in the background, kept 30 minutes)
  const news = funNews(key, items);
  const mixed: Item[] = [];
  items.forEach((x, i) => { mixed.push(x); if (news[i]) mixed.push({ icon: "sparkle", text: news[i], fun: true }); });
  for (const extra of news.slice(items.length)) mixed.push({ icon: "sparkle", text: extra, fun: true });
  cache.set(key, { at: Date.now(), items: mixed });
  return json({ items: mixed }, { headers: { "Cache-Control": "no-store" } });
}

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTH = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const lastDay = (ym: string) => { const [y, m] = ym.split("-").map(Number); return new Date(Date.UTC(y, m, 0)).getUTCDate(); };
const dd = (n: number) => String(n).padStart(2, "0");
/** The weekly batch a day falls in: 1–7, 8–14, 15–21, 22–last day. */
function batchOf(day: string) {
  const ym = day.slice(0, 7), d = Number(day.slice(8, 10));
  const [a, b] = d <= 7 ? [1, 7] : d <= 14 ? [8, 14] : d <= 21 ? [15, 21] : [22, lastDay(ym)];
  const mon = MON[Number(ym.slice(5, 7)) - 1];
  return { since: `${ym}-${dd(a)}`, until: `${ym}-${dd(b)}`, label: `${a} ${mon} to ${b} ${mon}` };
}
const dayBefore = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) - 86400_000).toISOString().slice(0, 10);

const profitCache = new Map<string, { at: number; v: { batches: { label: string; profit: number }[]; last: { label: string; profit: number }; cur: { label: string; profit: number } } }>();
/** P&L profit (paise) of the last 4 finished batches, last month and this month so far. Kept 30 minutes. */
async function profitBlock(scope: Store[], today: string) {
  const key = `${scope.map((x) => x.id).sort().join(",")}:${today}`;
  const hit = profitCache.get(key);
  if (hit && Date.now() - hit.at < 30 * 60_000) return hit.v;
  const sum = async (since: string, until: string) => {
    const r: Range = { preset: "custom" as Range["preset"], since, until };
    const ps = await Promise.all(scope.map((s) => pnl(s, r, { all: true }).catch(() => null)));
    return ps.reduce((a, p) => a + (p?.profit ?? 0), 0);
  };
  const wanted: ReturnType<typeof batchOf>[] = [];
  let b = batchOf(dayBefore(batchOf(today).since));
  for (let i = 0; i < 4; i++) { wanted.unshift(b); b = batchOf(dayBefore(b.since)); }
  const ym = today.slice(0, 7);
  const lastYm = dayBefore(`${ym}-01`).slice(0, 7);
  const [batches, last, cur] = await Promise.all([
    Promise.all(wanted.map(async (w) => ({ label: w.label, profit: await sum(w.since, w.until) }))),
    sum(`${lastYm}-01`, `${lastYm}-${dd(lastDay(lastYm))}`),
    sum(`${ym}-01`, today),
  ]);
  const v = { batches, last: { label: MONTH[Number(lastYm.slice(5)) - 1], profit: last }, cur: { label: MONTH[Number(ym.slice(5)) - 1], profit: cur } };
  profitCache.set(key, { at: Date.now(), v });
  return v;
}

const newsCache = new Map<string, { at: number; lines: string[]; busy?: boolean }>();
/**
 * Light, funny Hinglish headlines (cricket jokes, emojis) from the real numbers in the strip. Never invents a number.
 * Returns what's ready now and refreshes in the background every 30 minutes.
 */
function funNews(key: string, facts: Item[]) {
  const hit = newsCache.get(key);
  const fresh = hit && Date.now() - hit.at < 30 * 60_000;
  if (!fresh && !hit?.busy && process.env.ANTHROPIC_API_KEY && facts.length) {
    newsCache.set(key, { at: hit?.at ?? 0, lines: hit?.lines ?? [], busy: true });
    void (async () => {
      try {
        const res = await fetch("https://api.anthropic.com/v1/messages", {
          method: "POST",
          headers: { "x-api-key": process.env.ANTHROPIC_API_KEY!, "anthropic-version": "2023-06-01", "content-type": "application/json" },
          body: JSON.stringify({
            model: aiModel(), max_tokens: 2000,
            system: `You write the fun scrolling news strip on an Indian online store owner's dashboard, like a TV news ticker. From the FACTS below, write 7 to 9 short headlines in Hinglish (simple Hindi in Latin letters, with a few English words), each under 120 characters, each with 1–2 fitting emojis. Make them interesting and funny, with references from everywhere people in India know, mixed and varied (at most one or two cricket ones; never lean on a single show): Bollywood old and new (Sholay, DDLJ, 3 Idiots, Dangal, Lagaan, Hera Pheri, Munna Bhai, Gadar, Pushpa, KGF, Baahubali, RRR, Jawan, Animal…), Hollywood (Avengers, Titanic, Fast & Furious, The Dark Knight, Avatar…), shows (Game of Thrones, e.g. a batch that "Jon Snow ki tarah mar ke zinda ho gaya"; Money Heist, Breaking Bad, Panchayat, Mirzapur, Kota Factory, TVF, Friends), cricket (Dhoni's last-ball six, Kohli's chase), famous dialogues, festivals, memes, food; playful comparisons between the weekly batches (e.g. "Aye mere pyare 15 Nov to 21 Nov batch, kuchh seekho 1 Nov to 7 Nov batch se 😅" when one is in loss or worse), cheering for team members who did well, a gentle friendly nudge to someone who is behind, and a word for whoever is on leave or a break. If someone missed last month's target, write them a warm, encouraging line that lifts their spirit (like "Aryan bhai, pichhle mahine thoda sa chook gaye, koi baat nahi, is mahine jam ke mehnat karo aur incentive banao 💪"); if someone reached it, celebrate them. Use the batch names exactly as written in FACTS (like "22 Nov to 30 Nov batch"), never "1st batch" or "4th batch". Use ONLY the numbers in FACTS, exactly; never invent a number, a name or an event. Never insult or shame anyone; the team reads this too. Output only a JSON array of strings.`,
            messages: [{ role: "user", content: `FACTS:\n${facts.map((f) => `- ${f.text}`).join("\n")}` }],
          }),
          signal: AbortSignal.timeout(30_000),
        });
        const j = (await res.json().catch(() => ({}))) as { content?: { type: string; text?: string }[] };
        const raw = j.content?.find((x) => x.type === "text")?.text ?? "";
        if (!raw) throw new Error(`no text: ${JSON.stringify(j).slice(0, 200)}`);
        // A JSON array of strings; if it got cut off, keep every complete string
        let arr: unknown[];
        try { arr = JSON.parse(raw.slice(raw.indexOf("["), raw.lastIndexOf("]") + 1)) as unknown[]; }
        catch { arr = [...raw.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => { try { return JSON.parse(`"${m[1]}"`) as string; } catch { return ""; } }); }
        const lines = arr.filter((x): x is string => typeof x === "string").map((x) => x.trim().slice(0, 160)).filter(Boolean).slice(0, 10);
        newsCache.set(key, { at: Date.now(), lines });
      } catch (e) {
        console.error("[home-ticker] news", e instanceof Error ? e.message : e);
        newsCache.set(key, { at: Date.now() - 25 * 60_000, lines: hit?.lines ?? [] }); // try again in 5 minutes
      }
    })();
  }
  return hit?.lines ?? [];
}

const targetCache = new Map<string, { at: number; items: Item[] }>();
/** Each staff member's target rules for last month: reached or not, with what was needed and reached. */
async function targetFacts(staff: { id: number; name: string }[], today: string) {
  const lastYm = dayBefore(`${today.slice(0, 7)}-01`).slice(0, 7);
  const key = `${staff.map((m) => m.id).sort().join(",")}:${lastYm}`;
  const hit = targetCache.get(key);
  if (hit && Date.now() - hit.at < 30 * 60_000) return hit.items;
  const mon = MONTH[Number(lastYm.slice(5)) - 1];
  const out: Item[] = [];
  for (const m of staff) {
    const b = await memberBatch(m.id, lastYm).catch(() => null);
    const first = m.name.split(" ")[0];
    for (const l of b?.lines ?? []) {
      if (!l.target) continue;
      out.push(l.target.crossed
        ? { icon: "target", text: `${first} reached ${mon}'s target 🎯 (needed ${l.target.need}, reached ${l.target.got}) · incentive ${inr(l.paise)}`, tone: "good" }
        : { icon: "target", text: `${first} missed ${mon}'s target by a little (needed ${l.target.need}, reached ${l.target.got}) · next month is theirs 💪`, tone: "bad" });
    }
  }
  targetCache.set(key, { at: Date.now(), items: out });
  return out;
}
