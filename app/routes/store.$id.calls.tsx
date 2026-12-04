// Order confirmation: the calling team's queue. Each caller gets new orders in turn (round-robin), calls the customer
// and marks the order confirmed, follow-up or cancelled; fixes the address; adds notes. Teammates' work is visible
// as numbers and customer names, never their customers' mobile numbers.
import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/node";
import { json } from "@remix-run/node";
import { Form, Link, useFetcher, useLoaderData, useRevalidator, useSearchParams } from "@remix-run/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { and, eq } from "drizzle-orm";
import { Icon } from "~/components/Icons";
import { EmptyState } from "~/components/ui";
import { db, orders } from "~/db.server";
import { can, isPrincipal, requireStore, requireViewer, type Viewer } from "~/lib/auth.server";
import { CALL_TABS, callBoard, callersFor, reassign, recordCall, teammateOrders, type CallTab } from "~/lib/calls.server";
import { resolveRange } from "~/lib/dates";
import { RangePicker } from "~/components/Overview";
import { readAddress, readItems, updateOrderAddress, updateOrderItems, updateOrderNotes } from "~/lib/order-edit.server";
import { attemptCounts, callActivity, providerCallInfo, recordAttempt, skipOrders, startOrderCall } from "~/lib/order-call-events.server";
import { callerProvider } from "~/lib/calling-providers.server";
import { CANCEL_REASONS } from "~/lib/order-actions.server";
import { shipRuleOf } from "~/lib/ship-rule";
import { storePath } from "~/lib/store-code";
import { INDIAN_STATES } from "~/lib/states";
import { formatINR as inr } from "~/lib/pricing";
import { AbandonedCalls } from "~/components/AbandonedCalls";
import { ItemsEditor } from "~/components/ItemsEditor";
import { usePincodeFormFill } from "~/components/pincode-fill";
import {
  ABANDON_TABS, abandonBoard, abandonCallersFor, abandonOutcome, abandonPhone, convertAbandoned, reassignAbandoned, saveAbandonEdit, type AbandonTab,
} from "~/lib/abandoned-calls.server";
import { searchDraftProducts } from "~/lib/drafts.server";
import { OFD_TABS, ofdBoard, ofdCallersFor, reassignOfd, reattemptOrders, recordOfdCall, syncOfdNow, type OfdTab } from "~/lib/ofd-calls.server";
import { createTicket, rewriteExisting, ticketBoard, updateTicket, TICKET_FILTERS, type TicketFilter } from "~/lib/ofd-tickets.server";
import { TicketList } from "~/components/OfdTickets";
import { OfdCalls } from "~/components/OfdCalls";
import { ParcelAlerts } from "~/components/ParcelAlerts";
import { alertBoard, alertCounts, ndrVerdict, rtoVerdict, stuckTicket } from "~/lib/parcel-alerts.server";
import { flipTicket, markFlipSeen } from "~/lib/delivery-flips.server";

/** The caller's own team-member id, or null for the owner / managers (they see everything). */
async function whoAmI(viewer: Viewer, store: Parameters<typeof callersFor>[0]) {
  if (viewer.role !== "owner" || !viewer.member) return null;
  const team = await callersFor(store);
  return team.some((t) => t.id === viewer.member!.id) ? viewer.member.id : null;
}
/** The caller's id on the abandoned-checkout calling team, or null. */
async function whoAmIAbandoned(viewer: Viewer, store: Parameters<typeof abandonCallersFor>[0]) {
  if (viewer.role !== "owner" || !viewer.member) return null;
  const team = await abandonCallersFor(store);
  return team.some((t) => t.id === viewer.member!.id) ? viewer.member.id : null;
}
/** The caller's id on the delivery-day (out for delivery) calling team, or null. */
async function whoAmIOfd(viewer: Viewer, store: Parameters<typeof ofdCallersFor>[0]) {
  if (viewer.role !== "owner" || !viewer.member) return null;
  const team = await ofdCallersFor(store);
  return team.some((t) => t.id === viewer.member!.id) ? viewer.member.id : null;
}
const byName = (v: Viewer) => (v.role === "admin" ? v.staff?.name ?? "Growpefy" : v.member?.name ?? v.name);

export async function loader({ request, params }: LoaderFunctionArgs) {
  const viewer = await requireViewer(request);
  const store = await requireStore(viewer, params.id);
  const sp = new URL(request.url).searchParams;
  const me = await whoAmI(viewer, store);
  const abMe = await whoAmIAbandoned(viewer, store);
  const ofdMe = await whoAmIOfd(viewer, store);
  const manager = me === null && abMe === null && ofdMe === null && can(viewer, "orders");
  const modes = { orders: manager || me !== null, abandoned: manager || abMe !== null, ofd: manager || ofdMe !== null };
  if (!modes.orders && !modes.abandoned && !modes.ofd) throw new Response("Not allowed", { status: 403 });
  const query = (sp.get("q") ?? "").trim().slice(0, 100);
  const alerts = modes.ofd ? await alertCounts(store.id, ofdMe).catch(() => 0) : 0;
  // Parcel alerts: doubtful NDRs, RTO just started, stuck parcels
  if (sp.get("mode") === "alerts" && modes.ofd) {
    return json({ mode: "alerts" as const, modes, alerts, manager, capped: !isPrincipal(viewer), board: await alertBoard(store, ofdMe) });
  }
  // Courier tickets written on delivery-day calls (everyone with delivery-day calls sees all of them)
  if (sp.get("mode") === "tickets" && modes.ofd) {
    const filter = (TICKET_FILTERS as string[]).includes(sp.get("t") ?? "") ? (sp.get("t") as TicketFilter) : "open";
    const tickets = await ticketBoard(store, filter, query);
    return json({ mode: "tickets" as const, modes, alerts, manager, capped: !isPrincipal(viewer), filter, query, tickets });
  }
  // Out for delivery calling: Ready / Follow-up / Denied, NDR re-attempts and the delivery outcome charts
  if ((sp.get("mode") === "ofd" && modes.ofd) || (!modes.orders && !modes.abandoned)) {
    const ofdTab = (OFD_TABS as readonly string[]).includes(sp.get("tab") ?? "") ? (sp.get("tab") as OfdTab) : "to_call";
    if (!sp.get("range")) sp.set("range", "today");
    const range = resolveRange(sp, store.createdAt.toISOString().slice(0, 10));
    const from = range.preset === "max" ? null : new Date(`${range.since}T00:00:00+05:30`);
    const to = range.preset === "max" ? null : new Date(new Date(`${range.until}T00:00:00+05:30`).getTime() + 86400_000);
    const ofd = await ofdBoard(store, ofdMe, ofdTab, from, to, query);
    return json({ mode: "ofd" as const, modes, alerts, manager, capped: !isPrincipal(viewer), ofdTab, query, range, ofd });
  }
  // Abandoned checkout calling: its own tabs and cards
  if ((sp.get("mode") === "abandoned" && modes.abandoned) || !modes.orders) {
    const abTab = [...ABANDON_TABS, "team"].includes(sp.get("tab") as AbandonTab) ? (sp.get("tab") as AbandonTab | "team") : "to_call";
    const ab = await abandonBoard(store, abMe, abTab === "team" ? "all" : abTab, query);
    return json({ mode: "abandoned" as const, modes, alerts, manager, capped: !isPrincipal(viewer), abTab, query, ab: abTab === "team" ? { ...ab, items: [] } : ab });
  }
  const tab = [...CALL_TABS, "team"].includes(sp.get("tab") as CallTab) ? (sp.get("tab") as CallTab | "team") : "to_call";
  if (!sp.get("range")) sp.set("range", "today");
  const range = resolveRange(sp, store.createdAt.toISOString().slice(0, 10));
  const board = await callBoard(store, me, tab === "team" ? "to_call" : tab, range.since, range.until, query, tab === "team" ? 1 : Number(sp.get("page") ?? 1));
  const showSkips = manager && sp.get("activity") === "skips";
  const activity = await callActivity(store.id, manager ? null : me, range.since, range.until, showSkips, board.orders.map((o) => o.id));
  const attempts = await attemptCounts(store.id, board.orders.map((o) => o.id));
  const providerLabel = providerFor(store.id)?.label ?? null;
  const member = Number(sp.get("member")) || null;
  const rule = shipRuleOf(store);
  return json({
    mode: "orders" as const, modes, alerts, capped: !isPrincipal(viewer),
    base: storePath(store.id), tab, me, manager, rule, range, query, activity: manager ? activity : { ...activity, warnings: 0 }, showSkips, providerLabel,
    board: tab === "team" ? { ...board, orders: [] } : { ...board, orders: board.orders.map((o) => ({ ...o, attempts: attempts[o.id] ?? 0 })) },
    teammate: manager && tab === "team" && member && board.team.some((t) => t.id === member)
      ? { id: member, orders: await teammateOrders(store, member, me != null && member !== me) } : null,
    reasons: [...CANCEL_REASONS].filter((r) => r !== "Duplicate order"),
  });
}

export async function action({ request, params }: ActionFunctionArgs) {
  const viewer = await requireViewer(request);
  const store = await requireStore(viewer, params.id);
  if (!can(viewer, "confirm") && !can(viewer, "orders") && !can(viewer, "abandoned_calls") && !can(viewer, "ofd_calls")) return json({ ok: null, error: "Not allowed" }, { status: 403 });
  const fd = await request.formData();
  const intent = String(fd.get("intent") ?? "");
  const id = String(fd.get("orderId") ?? "");
  const by = byName(viewer);
  if (intent.startsWith("alert-")) {
    const ofdMe = await whoAmIOfd(viewer, store);
    const mgr = ofdMe === null && can(viewer, "orders");
    if (ofdMe === null && !mgr) return json({ ok: null, error: "Not allowed" }, { status: 403 });
    const r = intent === "alert-ndr-fake" || intent === "alert-ndr-genuine" ? await ndrVerdict(store, id, ofdMe, by, intent === "alert-ndr-fake" ? "fake" : "genuine")
      : intent === "alert-rto-wants" || intent === "alert-rto-refused" || intent === "alert-rto-noanswer" ? await rtoVerdict(store, id, ofdMe, by, intent === "alert-rto-wants" ? "wants" : intent === "alert-rto-refused" ? "refused" : "no_answer")
        : intent === "alert-stuck" ? await stuckTicket(store, id, ofdMe, by)
          : intent === "alert-flip-ticket" ? await flipTicket(store, id, by)
            : intent === "alert-flip-seen" ? await markFlipSeen([store.id], id, by).then(() => ({ ok: "Closed." }))
              : { error: "Unknown action" };
    return json("error" in r && r.error ? { ok: null, error: r.error } : { ok: ("ok" in r ? r.ok : null) ?? "Done", error: null });
  }
  if (intent.startsWith("ofd-")) {
    const ofdMe = await whoAmIOfd(viewer, store);
    const ofdManager = ofdMe === null && (await whoAmI(viewer, store)) === null && (await whoAmIAbandoned(viewer, store)) === null && can(viewer, "orders");
    if (ofdMe === null && !ofdManager) return json({ ok: null, error: "Not allowed" }, { status: 403 });
    const out = (r: { ok?: string; error?: string }) => json(r.error ? { ok: null, error: r.error } : { ok: r.ok ?? "Done", error: null });
    if (intent === "ofd-ready" || intent === "ofd-denied" || intent === "ofd-follow") {
      const mins = Number(fd.get("in")) || 60;
      const kind = intent === "ofd-ready" ? "ready" : intent === "ofd-denied" ? "denied" : "follow_up";
      const note = [String(fd.get("reason") ?? ""), String(fd.get("note") ?? "")].filter(Boolean).join(": ");
      return out(await recordOfdCall(store, id, ofdMe, by, kind, { note, followUpAt: kind === "follow_up" ? (mins === -1 ? tomorrow10() : new Date(Date.now() + Math.min(mins, 2 * 1440) * 60_000)) : null }));
    }
    if (intent === "ofd-reattempt") {
      const ids = fd.getAll("orderId").map(String);
      if (ofdMe !== null) {
        const mine = await db.select({ id: orders.id }).from(orders).where(and(eq(orders.storeId, store.id), eq(orders.ofdAssignedTo, ofdMe)));
        const own = new Set(mine.map((m) => m.id));
        if (ids.some((x) => !own.has(x))) return out({ error: "Some of these are assigned to someone else." });
      }
      const r = await reattemptOrders(store, ids, by);
      return out("error" in r ? { error: r.error } : { ok: r.ok });
    }
    if (intent === "ofd-sync") return out(await syncOfdNow(store, ofdMe));
    if (intent === "ofd-ticket") {
      const r = await createTicket(store, id, ofdMe, by, String(fd.get("note") ?? ""));
      return "error" in r ? out({ error: r.error }) : json({ ok: r.ok, error: null, ticket: r.ticket });
    }
    if (intent === "ofd-ticket-rewrite") return out(await rewriteExisting(store, Number(fd.get("ticketId"))));
    if (intent === "ofd-ticket-raise" || intent === "ofd-ticket-solve" || intent === "ofd-ticket-reopen") {
      const act = intent === "ofd-ticket-raise" ? "raise" : intent === "ofd-ticket-solve" ? "solve" : "reopen";
      return out(await updateTicket(store, Number(fd.get("ticketId")), by, act, String(fd.get("courierTicket") ?? "")));
    }
    if (intent === "ofd-reassign") {
      if (!ofdManager) return out({ error: "Only the owner or a manager can reassign." });
      return out(await reassignOfd(store, id, Number(fd.get("member"))));
    }
    return out({ error: "Unknown action" });
  }
  if (intent.startsWith("ab-")) {
    const abMe = await whoAmIAbandoned(viewer, store);
    const abManager = abMe === null && (await whoAmI(viewer, store)) === null && can(viewer, "orders");
    if (abMe === null && !abManager) return json({ ok: null, error: "Not allowed" }, { status: 403 });
    const sid = String(fd.get("sessionId") ?? "");
    const read = () => { try { return JSON.parse(String(fd.get("data") ?? "{}")); } catch { return {}; } };
    const out = (r: { ok?: string; error?: string } & Record<string, unknown>) => json(r.error ? { ok: null, error: r.error } : { error: null, ...r });
    if (intent === "ab-search") {
      try { return json({ ok: null, error: null, products: await searchDraftProducts(store, String(fd.get("q") ?? "").slice(0, 80)) }); }
      catch (e) { return json({ ok: null, error: e instanceof Error ? e.message : "Search failed", products: [] }); }
    }
    if (intent === "ab-phone") return out(await abandonPhone(store, sid, abMe));
    if (intent === "ab-save") return out(await saveAbandonEdit(store, sid, abMe, read()));
    if (intent === "ab-convert") return out(await convertAbandoned(store, sid, abMe, by, read(), !isPrincipal(viewer)));
    if (intent === "ab-follow") {
      const mins = Number(fd.get("in")) || 60;
      await saveAbandonEdit(store, sid, abMe, read()); // keep what they changed on the call
      return out(await abandonOutcome(store, sid, abMe, by, "follow_up", mins === -1 ? tomorrow10() : new Date(Date.now() + Math.min(mins, 7 * 1440) * 60_000), String(fd.get("note") ?? "")));
    }
    if (intent === "ab-lost") {
      const reason = String(fd.get("reason") ?? "").slice(0, 80);
      const note = String(fd.get("note") ?? "");
      return out(await abandonOutcome(store, sid, abMe, by, "not_interested", null, [reason, note].filter(Boolean).join(": ")));
    }
    if (intent === "ab-reassign") {
      if (!abManager) return json({ ok: null, error: "Only the owner or a manager can reassign." });
      return out(await reassignAbandoned(store, sid, Number(fd.get("member"))));
    }
    return json({ ok: null, error: "Unknown action" }, { status: 400 });
  }
  const me = await whoAmI(viewer, store);
  const manager = me === null && (await whoAmIAbandoned(viewer, store)) === null && can(viewer, "orders");
  if (me === null && !manager) return json({ ok: null, error: "Not allowed" }, { status: 403 });
  const mine = async () => {
    const [o] = await db.select().from(orders).where(and(eq(orders.id, id), eq(orders.storeId, store.id))).limit(1);
    if (!o) return null;
    if (me != null && o.assignedTo !== me) return null;
    return o;
  };
  if (intent === "skip" && me !== null) {
    const ids = [...new Set(fd.getAll("skipId").map(String))].slice(0, 300);
    const count = ids.length ? await skipOrders(store.id, me, by, ids) : 0;
    void count; // recorded for the owner only; the caller just moves on
    return json({ ok: null, error: null });
  }
  if (intent === "dial" || intent === "copy-number" || (intent === "call-info" && manager)) {
    try {
      if (intent === "call-info") {
        const info = await providerCallInfo(store.id, Number(fd.get("eventId")));
        return json({ ok: null, error: null, info });
      }
      const order = await mine();
      if (!order) return json({ ok: null, error: "Order not found." }, { status: 404 });
      const phone = order.customer.phone;
      if (!/^\d{10}$/.test(phone)) return json({ ok: null, error: "No valid customer number." }, { status: 400 });
      if (intent === "copy-number") {
        await recordAttempt(store.id, order.id, me, by); // every copy of the number is one call attempt
        return json({ ok: null, error: null, phone });
      }
      const provider = callerProvider(store.id);
      if (!provider) return json({ ok: null, error: "Use Copy number to call manually." }, { status: 400 });
      const call = await startOrderCall(store.id, order.id, phone, me, by, provider);
      return json({ ok: "Call sent to the provider.", error: null, ...call });
    } catch (error) {
      return json({ ok: null, error: error instanceof Error ? error.message : "Could not load call data." }, { status: 400 });
    }
  }
  if (intent === "confirmed" || intent === "follow_up" || intent === "cancelled") {
    const mins = Number(fd.get("in")) || 60;
    const r = await recordCall(store, id, me, by, {
      kind: intent, note: String(fd.get("note") ?? ""), reason: String(fd.get("reason") ?? ""),
      followUpAt: intent === "follow_up" ? (mins === -1 ? tomorrow10() : new Date(Date.now() + Math.min(mins, 7 * 1440) * 60_000)) : null,
    });
    return json("error" in r ? { ok: null, error: r.error } : { ok: r.ok, error: null });
  }
  if (intent === "address") {
    const o = await mine();
    if (!o) return json({ ok: null, error: "This order is assigned to someone else." });
    const r = await updateOrderAddress(store, o, { ...readAddress(fd), phone: o.customer.phone, email: o.customer.email }, by);
    return json("error" in r ? { ok: null, error: r.error } : { ok: r.ok, error: null });
  }
  if (intent === "product-search") {
    try { return json({ ok: null, error: null, products: await searchDraftProducts(store, String(fd.get("q") ?? "").slice(0, 80)) }); }
    catch (e) { return json({ ok: null, error: e instanceof Error ? e.message : "Search failed", products: [] }); }
  }
  if (intent === "items") {
    const o = await mine();
    if (!o) return json({ ok: null, error: "This order is assigned to someone else." });
    const edit = readItems(fd);
    if (!edit) return json({ ok: null, error: "Couldn't read the items." });
    const r = await updateOrderItems(o, edit, by, isPrincipal(viewer) ? null : store);
    return json("error" in r ? { ok: null, error: r.error } : { ok: r.ok, error: null });
  }
  if (intent === "notes") {
    const o = await mine();
    if (!o) return json({ ok: null, error: "This order is assigned to someone else." });
    const r = await updateOrderNotes(o, { staff: String(fd.get("staffNote") ?? ""), customer: String(fd.get("customerNote") ?? "") }, by);
    return json({ ok: r.ok, error: null });
  }
  if (intent === "reassign") {
    if (me != null) return json({ ok: null, error: "Only the owner or a manager can reassign orders." });
    const r = await reassign(store, id, Number(fd.get("member")));
    return json("error" in r ? { ok: null, error: r.error } : { ok: r.ok, error: null });
  }
  return json({ ok: null, error: "Unknown action" }, { status: 400 });
}

function providerFor(storeId: number) {
  try { return callerProvider(storeId); } catch { return null; }
}

function tomorrow10() {
  const ist = new Date(Date.now() + 5.5 * 3600_000);
  ist.setUTCDate(ist.getUTCDate() + 1); ist.setUTCHours(10, 0, 0, 0);
  return new Date(ist.getTime() - 5.5 * 3600_000);
}

type D = Extract<ReturnType<typeof useLoaderData<typeof loader>>, { mode: "orders" }>;
type O = D["board"]["orders"][number];
type Res = { ok: string | null; error: string | null; phone?: string;
  info?: { status: string; seconds: number | null; recording: string | null } };

const ago = (iso: string) => {
  const m = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.floor(m / 60)} h ago` : `${Math.floor(m / 1440)} d ago`;
};
const at = (iso: string) => new Date(iso).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });

/** Orders / Abandoned checkouts switch, for people on both calling teams (and the owner). */
function ModeSwitch({ mode, modes, alerts = 0 }: { mode: "orders" | "abandoned" | "ofd" | "tickets" | "alerts"; modes: { orders: boolean; abandoned: boolean; ofd: boolean }; alerts?: number }) {
  const list = ([["orders", "Orders", "?"], ["abandoned", "Abandoned checkouts", "?mode=abandoned"], ["ofd", "Out for delivery", "?mode=ofd"], ["alerts", "Parcel alerts", "?mode=alerts"], ["tickets", "Tickets", "?mode=tickets"]] as const)
    .filter(([id]) => modes[id === "tickets" || id === "alerts" ? "ofd" : id]);
  if (list.length < 2) return null;
  return <nav aria-label="Calling" className="inline-flex max-w-full overflow-x-auto rounded-xl bg-black/[.05] p-1">
    {list.map(([id, label, to]) => (
      <Link key={id} to={to} aria-current={mode === id ? "page" : undefined} className={`whitespace-nowrap rounded-lg px-3.5 py-1.5 text-[13px] font-semibold ${mode === id ? "bg-white text-ink shadow-sm" : "text-ink-soft hover:text-ink"}`}>{label}{id === "alerts" && alerts > 0 && <span className="ml-1.5 rounded-full bg-[#d92d20] px-1.5 py-px text-[10.5px] text-white">{alerts}</span>}</Link>
    ))}
  </nav>;
}

export default function Calls() {
  const data = useLoaderData<typeof loader>();
  if (data.mode === "abandoned") return <AbandonedPage d={data} />;
  if (data.mode === "ofd") return <OfdPage d={data} />;
  if (data.mode === "tickets") return <TicketsPage d={data} />;
  if (data.mode === "alerts") return <AlertsPage d={data} />;
  return <OrdersPage d={data} />;
}

function AlertsPage({ d }: { d: Extract<ReturnType<typeof useLoaderData<typeof loader>>, { mode: "alerts" }> }) {
  const revalidator = useRevalidator();
  const [toast, setToast] = useState<{ ok?: string | null; error?: string | null } | null>(null);
  useEffect(() => { if (!toast) return; const t = setTimeout(() => setToast(null), 3500); return () => clearTimeout(t); }, [toast]);
  useEffect(() => {
    const t = setInterval(() => { if (document.visibilityState === "visible" && revalidator.state === "idle" && !document.querySelector("[data-ofd-busy]")) revalidator.revalidate(); }, 60_000);
    return () => clearInterval(t);
  }, [revalidator]);
  return (
    <div className="mx-auto w-full max-w-6xl space-y-5 pb-8">
      <style>{CSS}</style>
      <ModeSwitch mode="alerts" modes={d.modes} alerts={d.alerts} />
      <ParcelAlerts data={d.board} onToast={setToast} />
      {toast && (toast.ok || toast.error) && (
        <div className={`cl-pop fixed bottom-5 left-1/2 z-[80] max-w-[90vw] -translate-x-1/2 rounded-lg px-3.5 py-2 text-[13px] font-medium text-white shadow-lg ${toast.error ? "bg-[#b42318]" : "bg-[#1a1a1a]"}`} role="status">{toast.error ?? toast.ok}</div>
      )}
    </div>
  );
}

function TicketsPage({ d }: { d: Extract<ReturnType<typeof useLoaderData<typeof loader>>, { mode: "tickets" }> }) {
  const [toast, setToast] = useState<{ ok?: string | null; error?: string | null } | null>(null);
  useEffect(() => { if (!toast) return; const t = setTimeout(() => setToast(null), 3500); return () => clearTimeout(t); }, [toast]);
  return (
    <div className="mx-auto w-full max-w-6xl space-y-5 pb-8">
      <style>{CSS}</style>
      <ModeSwitch mode="tickets" modes={d.modes} alerts={d.alerts} />
      <TicketList data={d.tickets} filter={d.filter} query={d.query} onToast={setToast} />
      {toast && (toast.ok || toast.error) && (
        <div className={`cl-pop fixed bottom-5 left-1/2 z-[80] max-w-[90vw] -translate-x-1/2 rounded-lg px-3.5 py-2 text-[13px] font-medium text-white shadow-lg ${toast.error ? "bg-[#b42318]" : "bg-[#1a1a1a]"}`} role="status">{toast.error ?? toast.ok}</div>
      )}
    </div>
  );
}

function OfdPage({ d }: { d: Extract<ReturnType<typeof useLoaderData<typeof loader>>, { mode: "ofd" }> }) {
  const revalidator = useRevalidator();
  const [toast, setToast] = useState<{ ok?: string | null; error?: string | null } | null>(null);
  useEffect(() => {
    const t = setInterval(() => { if (document.visibilityState === "visible" && revalidator.state === "idle" && !document.querySelector("[data-ofd-busy]")) revalidator.revalidate(); }, 30_000);
    return () => clearInterval(t);
  }, [revalidator]);
  useEffect(() => { if (!toast) return; const t = setTimeout(() => setToast(null), 3500); return () => clearTimeout(t); }, [toast]);
  return (
    <div className="mx-auto w-full max-w-6xl space-y-5 pb-8">
      <style>{CSS}</style>
      <ModeSwitch mode="ofd" modes={d.modes} alerts={d.alerts} />
      <OfdCalls data={d.ofd} tab={d.ofdTab} manager={d.manager} query={d.query} range={d.range} onToast={setToast} />
      {toast && (toast.ok || toast.error) && (
        <div className={`cl-pop fixed bottom-5 left-1/2 z-[80] max-w-[90vw] -translate-x-1/2 rounded-lg px-3.5 py-2 text-[13px] font-medium text-white shadow-lg ${toast.error ? "bg-[#b42318]" : "bg-[#1a1a1a]"}`} role="status">{toast.error ?? toast.ok}</div>
      )}
    </div>
  );
}

function AbandonedPage({ d }: { d: Extract<ReturnType<typeof useLoaderData<typeof loader>>, { mode: "abandoned" }> }) {
  const revalidator = useRevalidator();
  const [toast, setToast] = useState<{ ok?: string | null; error?: string | null } | null>(null);
  useEffect(() => {
    const t = setInterval(() => { if (document.visibilityState === "visible" && revalidator.state === "idle" && !document.querySelector("[aria-label='Abandoned checkout']")) revalidator.revalidate(); }, 30_000);
    return () => clearInterval(t);
  }, [revalidator]);
  useEffect(() => { if (!toast) return; const t = setTimeout(() => setToast(null), 3500); return () => clearTimeout(t); }, [toast]);
  return (
    <div className="mx-auto w-full max-w-6xl space-y-5 pb-8">
      <style>{CSS}</style>
      <ModeSwitch mode="abandoned" modes={d.modes} alerts={d.alerts} />
      <AbandonedCalls data={d.ab} tab={d.abTab} manager={d.manager} capped={d.capped} query={d.query} onToast={setToast} />
      {toast && (toast.ok || toast.error) && (
        <div className={`cl-pop fixed bottom-5 left-1/2 z-[80] max-w-[90vw] -translate-x-1/2 rounded-lg px-3.5 py-2 text-[13px] font-medium text-white shadow-lg ${toast.error ? "bg-[#b42318]" : "bg-[#1a1a1a]"}`} role="status">{toast.error ?? toast.ok}</div>
      )}
    </div>
  );
}

function OrdersPage({ d }: { d: D }) {
  const [params] = useSearchParams();
  const revalidator = useRevalidator();
  const [toast, setToast] = useState<Res | null>(null);
  // New orders arrive while the team works: refresh quietly every 30 seconds
  useEffect(() => {
    const t = setInterval(() => { if (document.visibilityState === "visible" && revalidator.state === "idle") revalidator.revalidate(); }, d.manager ? 5_000 : 30_000);
    return () => clearInterval(t);
  }, [revalidator, d.manager]);
  useEffect(() => { if (!toast) return; const t = setTimeout(() => setToast(null), 3500); return () => clearTimeout(t); }, [toast]);

  const c = d.board.counts;
  const tabs: { id: CallTab | "team"; label: string; n: number | null; tone: string }[] = [
    { id: "to_call", label: "To call", n: c.to_call, tone: "#b26b00" },
    { id: "follow_up", label: "Follow-up", n: c.follow_up, tone: "#5b6cf0" },
    { id: "confirmed", label: "Confirmed", n: c.confirmed, tone: "#1f8f5f" },
    { id: "cancelled", label: "Cancelled", n: c.cancelled, tone: "#c5280c" },
    { id: "shipped", label: "Shipped", n: c.shipped, tone: "#1c5cab" },
    { id: "all", label: "All", n: c.all, tone: "" },
    ...(d.manager ? [{ id: "team" as const, label: "Team", n: null, tone: "" }] : []),
  ];
  const tabLink = (t: string) => { const p = new URLSearchParams(params); p.set("tab", t); p.delete("member"); p.delete("page"); return `?${p}`; };
  const [openId, setOpenId] = useState<string | null>(null);
  const { page, pages, total, offset } = d.board.pagination;
  const pageLink = (next: number) => {
    const p = new URLSearchParams(params);
    if (next === 1) p.delete("page");
    else p.set("page", String(next));
    return `?${p}`;
  };
  useEffect(() => setOpenId(null), [page, d.tab, d.query, d.range.since, d.range.until]);
  const alerts = new URLSearchParams(params);
  if (d.showSkips) alerts.delete("activity"); else alerts.set("activity", "skips");
  const lastOrder = useRef<{ id: string; queue: string }>();
  const queue = params.toString();
  const pendingJump = useRef<string | null>(null);
  const skip = useFetcher<Res>();
  useEffect(() => {
    if (skip.state !== "idle" || !pendingJump.current || !skip.data) return;
    const next = pendingJump.current;
    pendingJump.current = null;
    if (skip.data.error) { setToast(skip.data); return; }
    lastOrder.current = { id: next, queue }; setOpenId(next);
  }, [skip.state, skip.data, queue]);
  const openFromList = (id: string, current = openId ?? (lastOrder.current?.queue === queue ? lastOrder.current.id : null)) => {
    const list = d.board.orders;
    const from = list.findIndex((o) => o.id === current);
    const to = list.findIndex((o) => o.id === id);
    if (!d.manager && from >= 0 && to > from) {
      if (pendingJump.current) return;
      const form = new FormData();
      form.set("intent", "skip");
      for (const order of list.slice(from, to)) form.append("skipId", order.id);
      pendingJump.current = id;
      skip.submit(form, { method: "post" });
      return;
    }
    lastOrder.current = { id, queue };
    setOpenId(id);
  };

  if (!d.board.team.length && d.manager) {
    return <div className="mx-auto w-full max-w-6xl space-y-5 pb-8">
      <ModeSwitch mode="orders" modes={d.modes} alerts={d.alerts} />
      <EmptyState title="Add your calling team" action={<Link to="/dashboard/team" className="btn-primary">Add a team member</Link>}>
        Give team members the "Order confirmation (calling)" role. New orders are then shared out between them in turn, and they call customers to confirm, follow up or cancel.
      </EmptyState>
    </div>;
  }

  return (
    <div className="mx-auto w-full max-w-6xl space-y-5 pb-8">
      <style>{CSS}</style>
      <ModeSwitch mode="orders" modes={d.modes} alerts={d.alerts} />
      {/* Owner / managers only: the calling team never sees these */}
      {d.manager && <section aria-label="Calling activity" className="grid grid-cols-2 gap-3">
        <QueueMetric label="Call attempts" value={d.activity.attempts} note="Each copy of a customer's number counts as one attempt" />
        <Link to={`?${alerts}`} className="group rounded-xl focus-visible:outline focus-visible:outline-2 focus-visible:outline-pine" aria-expanded={d.showSkips}>
          <QueueMetric label="Skipped orders" value={d.activity.unresolved} note={`Moved past without confirming, follow-up or cancelling · ${d.showSkips ? "Hide list" : "See who skipped"}`} alert={d.activity.unresolved > 0} />
        </Link>
      </section>}
      {d.manager && d.activity.daily.length > 0 && <details className="panel rounded-xl p-4">
        <summary className="cursor-pointer text-sm font-semibold">Daily team activity</summary>
        <div className="mt-3 max-h-64 space-y-2 overflow-auto">
          {d.activity.daily.filter((point) => point != null).map((row) => <div key={JSON.stringify([row.day, row.actor, row.kind])} className="grid grid-cols-[minmax(0,1fr)_5rem_2rem] items-center gap-3 text-xs">
            <span>{row.day} · {row.actor} · {row.kind === "skip" ? "Skipped" : row.kind === "manual" ? "Call attempts (number copied)" : "Provider calls"}</span>
            <meter className="w-full" min={0} max={Math.max(1, ...d.activity.daily.map((point) => point?.count ?? 0))} value={row.count} aria-label="Activity count" />
            <span className="text-right">{row.count}</span>
          </div>)}
        </div>
      </details>}
      {d.showSkips && <section className="panel max-h-[32rem] overflow-auto rounded-xl p-5">
        <h2 className="font-semibold">Skipped orders by employee</h2>
        <p className="mt-1 text-xs text-ink-soft">Open = still not confirmed, followed up or cancelled. When the caller acts on it later it turns Resolved and leaves the count.</p>
        {!d.activity.skips.length && <p className="mt-2 text-sm">No skipped orders in this range.</p>}
        {d.activity.skips.filter((entry) => entry != null).map((entry) => <details key={entry.id} className="border-b border-rule py-2 text-sm">
          <summary className="cursor-pointer">{entry.name ?? `#${entry.orderId.slice(-6).toUpperCase()}`} · {entry.actor} · {at(entry.at)} · {entry.resolvedAt ? "Resolved" : "Open"}</summary>
          <p>{entry.customer.firstName} {entry.customer.lastName} · {inr(entry.total)} · {entry.status}</p>
          <p>{[entry.customer.address1, entry.customer.address2, entry.customer.city, entry.customer.state, entry.customer.pincode].filter(Boolean).join(", ")}</p>
          <p>{entry.items.map((item) => `${item.title} ×${item.quantity}`).join(", ")}</p>
        </details>)}
      </section>}
      <section className="panel relative z-20 rounded-xl p-0">
        <div className="flex flex-wrap items-center gap-3 border-b border-rule p-3 sm:px-4">
          <RangePicker current={d.range} />
          <Form method="get" className="flex w-full min-w-0 items-center gap-2 sm:w-auto sm:flex-1">
            {[...params].filter(([key]) => key !== "q" && key !== "tab" && key !== "page").map(([key, value]) => <input key={key} name={key} type="hidden" value={value} />)}
            <input name="tab" type="hidden" value={d.tab === "team" ? "all" : d.tab} />
            <div className="relative min-w-0 flex-1">
              <Icon name="search" className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-faint" />
              <input className="input h-9 min-w-0 !pl-9" aria-label="Search orders" name="q" defaultValue={d.query} placeholder="Order number, name or mobile" />
            </div>
            <button type="submit" className="btn-secondary">Search</button>
          </Form>
        </div>
        {/* status tabs with counts: every assigned order is in exactly one of them */}
        <nav className="flex gap-1 overflow-x-auto px-3 pt-1 sm:px-4" aria-label="Order status">
          {tabs.map((t) => (
            <Link key={t.id} to={tabLink(t.id)} preventScrollReset aria-current={d.tab === t.id ? "page" : undefined}
              className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 px-3 py-3 text-[13px] font-medium transition ${d.tab === t.id ? "border-pine font-semibold text-pine" : "border-transparent text-ink-soft hover:border-rule hover:text-ink"}`}>
              {t.label}
              {t.n != null && <span className={`num rounded-md px-1.5 text-[11.5px] font-semibold ${d.tab === t.id ? "bg-pine-tint text-pine" : "bg-paper"}`} style={d.tab !== t.id && t.n && t.tone ? { color: t.tone } : undefined}>{t.n}</span>}
            </Link>
          ))}
        </nav>
      </section>

      {d.tab !== "team" && d.tab !== "all" && <p className="px-1 text-[12px] text-ink-faint">{{
        to_call: "Orders not called yet always show here, whatever dates you pick.",
        follow_up: "Every follow-up always shows here, whatever dates you pick. When one is due you get a yellow reminder.",
        confirmed: "Counted on the day the call confirmed it, not the day the order came in.",
        cancelled: "Counted on the day it was cancelled, not the day the order came in.",
        shipped: "Counted on the day it shipped, not the day the order came in.",
      }[d.tab]}</p>}
      {d.tab !== "team" && d.rule.mode === "confirmed" && d.rule.by !== "whatsapp" && <p className="px-1 text-[12px] text-ink-faint">Orders you confirm go to the courier automatically{d.rule.prepaidNow ? "; prepaid orders ship without a call" : ""}.</p>}

      {d.tab === "team" ? <Team d={d} /> : d.board.orders.length === 0 ? (
        <div className="panel flex flex-col items-center px-6 py-12 text-center">
          <span className="flex h-12 w-12 items-center justify-center rounded-full bg-pine-tint text-pine"><Icon name="check" className="h-5 w-5" /></span>
          <p className="mt-3 text-[14px] font-semibold">{d.tab === "to_call" ? "All caught up" : "No orders here"}</p>
          <p className="mt-1 max-w-xs text-[12.5px] text-ink-faint">{d.tab === "to_call" ? "New orders show up here on their own." : "Try another date range."}</p>
        </div>
      ) : (
        <>
          <CallList d={d} onOpen={openFromList} />
          {pages > 1 && <nav aria-label="Order pages" className="panel flex items-center justify-between gap-3 rounded-xl px-4 py-3">
            <p className="text-xs tabular-nums text-ink-soft">{offset + 1}–{offset + d.board.orders.length} of {total}</p>
            <div className="flex items-center gap-2">
              <PageArrow to={page > 1 ? pageLink(page - 1) : undefined} direction="previous" />
              <span className="text-xs tabular-nums text-ink-soft">Page {page} of {pages}</span>
              <PageArrow to={page < pages ? pageLink(page + 1) : undefined} direction="next" />
            </div>
          </nav>}
        </>
      )}

      {openId && d.tab !== "team" && <Sheet key={openId} d={d} startId={openId} onClose={() => setOpenId(null)} onDone={setToast} onSkip={openFromList} />}

      {toast && (toast.ok || toast.error) && (
        <div className={`cl-pop fixed bottom-5 left-1/2 z-[80] max-w-[90vw] -translate-x-1/2 rounded-lg px-3.5 py-2 text-[13px] font-medium text-white shadow-lg ${toast.error ? "bg-[#b42318]" : "bg-[#1a1a1a]"}`} role="status">{toast.error ?? toast.ok}</div>
      )}
    </div>
  );
}

function QueueMetric({ label, value, note, alert = false }: { label: string; value: number; note?: string; alert?: boolean }) {
  return <div className={`h-full rounded-xl border bg-surface p-4 shadow-sm transition group-hover:border-ink/25 sm:p-5 ${alert ? "border-red-200" : "border-rule"}`}>
    <p className={`text-xs font-medium sm:text-sm ${alert ? "text-red-700" : "text-ink-soft"}`}>{label}</p>
    <p className="mt-2 text-2xl font-semibold tracking-tight tabular-nums text-ink sm:text-3xl">{value.toLocaleString("en-IN")}</p>
    {note && <p className="mt-1.5 text-xs text-ink-soft">{note}</p>}
  </div>;
}

function PageArrow({ to, direction }: { to?: string; direction: "previous" | "next" }) {
  const label = direction === "previous" ? "Previous page" : "Next page";
  const className = "inline-flex h-9 w-9 items-center justify-center rounded-lg border border-rule";
  const icon = <Icon name="chevron" className={`h-4 w-4 ${direction === "previous" ? "rotate-90" : "-rotate-90"}`} />;
  return to
    ? <Link to={to} rel={direction === "previous" ? "prev" : "next"} className={`${className} hover:bg-paper`} aria-label={label}>{icon}</Link>
    : <button type="button" disabled className={`${className} opacity-30`} aria-label={label}>{icon}</button>;
}

const TAB_STYLE: Record<string, [string, string]> = {
  to_call: ["To call", "bg-[#fff1e3] text-[#8a4b00]"], follow_up: ["Follow-up", "bg-[#eef0fe] text-[#3442b8]"],
  confirmed: ["Confirmed", "bg-[#e3f1ea] text-[#1f6f4a]"], cancelled: ["Cancelled", "bg-[#fdeceb] text-[#b42318]"],
};
/** Why an order is in its tab when it wasn't the call that put it there. */
function via(o: O) {
  if (o.tab === "cancelled" && o.call !== "cancelled") return o.status === "cancelled" ? "by the store" : "";
  return o.callBy ? `by ${o.callBy}` : "";
}

/** Each row opens the order's detail panel. */
function CallList({ d, onOpen }: { d: D; onOpen: (id: string) => void }) {
  const now = Date.now();
  const columns = d.manager
    ? "md:grid-cols-[minmax(0,2fr)_minmax(0,1.1fr)_minmax(0,1.2fr)_minmax(0,1.05fr)_1.75rem]"
    : "md:grid-cols-[minmax(0,2fr)_minmax(0,1.1fr)_minmax(0,1.2fr)_1.75rem]";
  return <div className="panel overflow-hidden rounded-xl p-0">
    <div aria-hidden="true" className={`hidden items-center gap-4 border-b border-rule bg-paper px-5 py-3 text-xs font-semibold text-ink-soft md:grid ${columns}`}>
      <span>Customer / Order</span>
      <span>Payment</span>
      <span>Status</span>
      {d.manager && <span>Assigned to</span>}
    </div>
    <ul className="divide-y divide-rule">
      {d.board.orders.map((o) => {
        const due = o.tab === "follow_up" && o.followUpAt && Date.parse(o.followUpAt) <= now;
        const status = TAB_STYLE[o.tab] ?? [o.tab, "bg-paper text-ink-soft"];
        const meta = o.followUpAt && o.tab === "follow_up" ? (due ? "Call now" : at(o.followUpAt))
          : o.tab === "to_call" ? `Placed ${ago(o.at)}` : via(o);
        const payment = o.method === "prepaid" ? "Prepaid" : o.method === "partial" ? "Partial COD" : "COD";
        return <li key={o.id}>
          <button type="button" onClick={() => onOpen(o.id)} className={`group grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 px-4 py-3.5 text-left transition hover:bg-paper focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-pine md:gap-4 md:px-5 ${columns}`}>
            <span className="flex min-w-0 items-center gap-3">
              <span aria-hidden="true" className="grid h-9 w-9 shrink-0 place-items-center rounded-lg border border-rule bg-paper text-xs font-semibold text-ink-soft">
                {(o.customer.firstName[0] ?? "?").toUpperCase()}{(o.customer.lastName[0] ?? "").toUpperCase()}
              </span>
              <span className="min-w-0">
                <span className="block truncate text-sm font-semibold text-ink">{o.customer.firstName} {o.customer.lastName}{o.outsource && <span className="ml-1 rounded bg-[#7c3aed] px-1.5 py-px align-middle text-[10px] font-bold uppercase tracking-wide text-white">{o.outsource}</span>}</span>
                <span className="block truncate text-xs text-ink-soft">{[o.name, o.customer.city].filter(Boolean).join(" · ")}</span>
              </span>
            </span>
            <span className="text-right md:text-left">
              <span className="block text-sm font-semibold tabular-nums">{inr(o.total)}</span>
              <span className="block text-xs text-ink-soft">{payment}</span>
            </span>
            <span className="col-span-2 flex min-w-0 items-center gap-2 pl-12 md:col-span-1 md:block md:pl-0">
              <span className={`inline-flex shrink-0 rounded-full px-2 py-0.5 text-[11px] font-semibold ${status[1]}`}>{o.shipped ? "Shipped" : status[0]}</span>
              {meta && <span className="block truncate text-xs text-ink-soft md:mt-1">{meta}</span>}
              <span className="flex flex-wrap gap-x-2 text-[11px] md:mt-0.5">
                <span className={o.attempts ? "font-medium text-ink" : "text-ink-faint"}>{o.attempts ? `${o.attempts} attempt${o.attempts === 1 ? "" : "s"}` : "Not tried"}</span>
                {o.wa === "confirmed" && <span className="font-medium text-[#1f6f4a]">WA confirmed</span>}
                {o.wa === "cancelled" && <span className="font-medium text-[#b42318]">WA cancelled</span>}
              </span>
            </span>
            {d.manager && <span className="col-span-2 truncate pl-12 text-xs text-ink-soft md:col-span-1 md:pl-0 md:text-sm">{o.assignee ?? "Unassigned"}</span>}
            <Icon name="chevron" className="ml-auto hidden h-4 w-4 shrink-0 -rotate-90 text-ink-faint group-hover:text-pine md:block" />
          </button>
        </li>;
      })}
    </ul>
  </div>;
}

/**
 * The order card over the list (full screen on a phone, a side panel on a computer). Swipe or use the arrows for the
 * next / previous order of the same list. After Confirmed / Follow-up / Cancel the order moves to its tab and the next one opens.
 */
function Sheet({ d, startId, onClose, onDone, onSkip }: { d: D; startId: string; onClose: () => void; onDone: (r: Res) => void; onSkip: (id: string, current: string) => void }) {
  const list = d.board.orders;
  const [curId, setCurId] = useState(startId);
  const [dir, setDir] = useState<1 | -1>(1);
  const [dx, setDx] = useState(0);
  const lastIdx = useRef(Math.max(0, list.findIndex((o) => o.id === startId)));
  const advanceFrom = useRef<string | null>(null);
  const start = useRef<{ x: number; y: number; lock: "x" | "y" | null } | null>(null);
  let i = list.findIndex((o) => o.id === curId);
  // The order left this list (moved to another tab): show the one that took its place
  if (i < 0) i = Math.min(lastIdx.current, list.length - 1);
  useEffect(() => {
    if (i >= 0) lastIdx.current = i;
    const o = list[i];
    if (!o) { if (!list.length) onClose(); return; }
    if (o.id !== curId) { setDir(1); setCurId(o.id); }
    // After an action on a list that keeps the order (e.g. "All"), go to the next one
    if (advanceFrom.current && advanceFrom.current === o.id && i < list.length - 1) { advanceFrom.current = null; setDir(1); setCurId(list[i + 1].id); }
    else if (advanceFrom.current && advanceFrom.current !== o.id) advanceFrom.current = null;
  }, [list, i, curId, onClose]);
  const go = useCallback((step: 1 | -1) => {
    const j = Math.max(0, Math.min(list.length - 1, i + step));
    if (j === i || !list[i]) return;
    if (step === 1 && !d.manager) { onSkip(list[j].id, list[i].id); return; }
    setDir(step);
    setCurId(list[j].id);
  }, [i, list, d.manager, onSkip]);
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest("input, textarea, select")) return;
      if (e.key === "ArrowRight") go(1); else if (e.key === "ArrowLeft") go(-1); else if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", k);
    const prev = document.body.style.overflow; document.body.style.overflow = "hidden";
    return () => { window.removeEventListener("keydown", k); document.body.style.overflow = prev; };
  }, [go, onClose]);
  const o = list[i];
  if (!o) return null;
  const onTouchStart = (e: React.TouchEvent) => { const t = e.touches[0]; start.current = { x: t.clientX, y: t.clientY, lock: null }; };
  const onTouchMove = (e: React.TouchEvent) => {
    const s0 = start.current; if (!s0) return;
    const t = e.touches[0]; const x = t.clientX - s0.x, y = t.clientY - s0.y;
    if (!s0.lock && (Math.abs(x) > 10 || Math.abs(y) > 10)) s0.lock = Math.abs(x) > Math.abs(y) * 1.2 ? "x" : "y";
    if (s0.lock === "x") setDx((i === 0 && x > 0) || (i === list.length - 1 && x < 0) ? x / 4 : x);
  };
  const onTouchEnd = () => { const s0 = start.current; start.current = null; if (s0?.lock === "x" && Math.abs(dx) > 70) go(dx < 0 ? 1 : -1); setDx(0); };
  return (
    <div className="fixed inset-0 z-[60] flex justify-end bg-slate-950/35" onClick={onClose}>
      <aside className="cl-sheet flex h-full w-full flex-col border-l border-rule bg-paper sm:max-w-[34rem] sm:shadow-2xl" onClick={(e) => e.stopPropagation()} aria-label="Order card">
        <div className="flex items-center gap-2 border-b border-rule bg-surface px-4 py-4">
          <button type="button" onClick={onClose} aria-label="Back to list" className="flex h-8 items-center gap-1 rounded-lg px-2 text-[13px] font-medium text-ink-soft hover:bg-black/5"><Icon name="chevron" className="h-4 w-4 rotate-90" />List</button>
          <div className="min-w-0 flex-1">
            <p className="text-center text-[12.5px] font-medium"><span className="num">{i + 1}</span> of <span className="num">{list.length}</span></p>
            <div className="mx-auto mt-1 h-1 max-w-[160px] overflow-hidden rounded-full bg-black/[.06]"><div className="h-full rounded-full bg-pine transition-[width] duration-300" style={{ width: `${((i + 1) / list.length) * 100}%` }} /></div>
          </div>
          <button type="button" onClick={() => go(-1)} disabled={i === 0} aria-label="Previous order" className="flex h-8 w-8 items-center justify-center rounded-lg text-ink-soft shadow-[inset_0_0_0_1px_#e3e3e3] disabled:opacity-30"><Icon name="chevron" className="h-4 w-4 rotate-90" /></button>
          <button type="button" onClick={() => go(1)} disabled={i >= list.length - 1} aria-label="Next order" className="flex h-8 w-8 items-center justify-center rounded-lg text-ink-soft shadow-[inset_0_0_0_1px_#e3e3e3] disabled:opacity-30"><Icon name="chevron" className="h-4 w-4 -rotate-90" /></button>
        </div>
        <div className="flex-1 touch-pan-y overflow-y-auto overflow-x-hidden p-4 sm:p-5" onTouchStart={onTouchStart} onTouchMove={onTouchMove} onTouchEnd={onTouchEnd} onTouchCancel={onTouchEnd}>
          <ul key={o.id} className={dir > 0 ? "cl-next" : "cl-prev"} style={dx ? { transform: `translateX(${dx}px) rotate(${dx / 60}deg)`, transition: "none" } : { transition: "transform .2s ease-out" }}>
            <OrderCall o={o} d={d} onDone={(r, outcome) => {
              // Confirmed / Follow-up / Cancelled: straight to the next order (not counted as a skip)
              if (r.ok && outcome) { if (i < list.length - 1) { setDir(1); setCurId(list[i + 1].id); } else advanceFrom.current = o.id; }
              onDone(r);
            }} onNext={i < list.length - 1 ? () => go(1) : undefined} />
          </ul>
          <p className="mt-2 text-center text-[11.5px] text-ink-faint sm:hidden">Swipe left for the next order</p>
        </div>
      </aside>
    </div>
  );
}

function CallRecord({ entry }: { entry: NonNullable<D["activity"]["calls"][number]> }) {
  const info = useFetcher<Res>();
  const data = info.data?.info;
  return <li className="border-t border-rule py-2 text-xs">
    {at(entry.at)} · {entry.actor} · {entry.kind === "manual" ? "Copied the number (call attempt)" : entry.linked ? "Provider request" : "No provider reference"}
    {entry.linked && <button type="button" className="ml-2 underline" disabled={info.state !== "idle"}
      onClick={() => info.submit({ intent: "call-info", eventId: String(entry.id) }, { method: "post" })}>Load call details</button>}
    {data && <p>{data.status}{data.seconds != null ? ` · ${Math.floor(data.seconds / 60)}m ${data.seconds % 60}s talk time` : ""}
      {data.recording && <> · <a href={data.recording} target="_blank" rel="noreferrer" className="underline">Play recording</a></>}</p>}
    {info.data?.error && <p className="text-red-700">{info.data.error}</p>}
  </li>;
}

function OrderCall({ o, d, onDone, onNext }: { o: O; d: D; onDone: (r: Res, outcome: boolean) => void; onNext?: () => void }) {
  const f = useFetcher<Res>();
  const [panel, setPanel] = useState<null | "follow" | "cancel" | "address" | "notes">(null);
  const [note, setNote] = useState("");
  const thenNext = useRef(false);
  const outcome = useRef(false);
  const busy = f.state !== "idle";
  useEffect(() => {
    if (f.state !== "idle" || !f.data) return;
    onDone(f.data, outcome.current);
    outcome.current = false;
    if (f.data.ok) { setPanel(null); if (thenNext.current && onNext) onNext(); }
    thenNext.current = false;
  }, [f.state, f.data]); // eslint-disable-line react-hooks/exhaustive-deps
  const c = o.customer;
  const send = (intent: string, extra: Record<string, string> = {}) => {
    outcome.current = ["confirmed", "follow_up", "cancelled"].includes(intent);
    f.submit({ intent, orderId: o.id, note, ...extra }, { method: "post" });
  };
  const dial = useFetcher<Res>();
  const phone = dial.data?.phone;
  const copyPending = useRef<((value: string | null) => void) | null>(null);
  const [copyFeedback, setCopyFeedback] = useState("");
  const copyText = (value: string) => {
    void navigator.clipboard.writeText(value).then(
      () => setCopyFeedback("Number copied"),
      () => setCopyFeedback("Couldn’t copy. Select the number to copy it."),
    );
  };
  const copyNumber = () => {
    setCopyFeedback("");
    if (phone && typeof navigator.clipboard?.writeText === "function") {
      copyText(`+91${phone}`);
      dial.submit({ intent: "copy-number", orderId: o.id }, { method: "post" }); // still counts as another attempt
      return;
    }
    if (typeof ClipboardItem !== "undefined" && typeof navigator.clipboard?.write === "function") {
      // Start the clipboard write during the tap, then supply the authorized number from the server.
      const text = new Promise<Blob>((resolve, reject) => {
        copyPending.current = (value) => value
          ? resolve(new Blob([value], { type: "text/plain" }))
          : reject(new Error("Customer number unavailable"));
      });
      void navigator.clipboard.write([new ClipboardItem({ "text/plain": text })]).then(
        () => setCopyFeedback("Number copied"),
        () => setCopyFeedback("Couldn’t copy. Try Copy number again or select the number."),
      );
    } else {
      copyPending.current = (value) => {
        if (value && typeof navigator.clipboard?.writeText === "function") copyText(value);
        else if (value) setCopyFeedback("Select the number to copy it.");
      };
    }
    dial.submit({ intent: "copy-number", orderId: o.id }, { method: "post" });
  };
  useEffect(() => {
    if (dial.state !== "idle" || !dial.data || !copyPending.current) return;
    const finish = copyPending.current;
    copyPending.current = null;
    finish(dial.data.phone ? `+91${dial.data.phone}` : null);
  }, [dial.state, dial.data]);
  const items = o.items.map((l) => `${l.title}${l.variant ? ` (${l.variant})` : ""} ×${l.qty}`).join(", ");
  const due = o.call === "follow_up" && o.followUpAt;
  return (
    <li className={`panel cl-in overflow-hidden rounded-xl p-0 ${busy ? "opacity-60" : ""}`}>
      {d.manager && <details className="border-b border-rule bg-paper px-5 py-3 text-sm">
        <summary className="cursor-pointer font-medium">Call history · {d.activity.calls.filter((entry) => entry?.orderId === o.id && entry.verifiedAt).length} verified</summary>
        <ul>{d.activity.calls.filter((entry): entry is NonNullable<typeof entry> => entry != null && entry.orderId === o.id).map((entry) => <CallRecord key={entry.id} entry={entry} />)}</ul>
      </details>}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-rule px-5 py-3 text-[12px]">
        <b className="num text-[13px]">{o.name}</b>
        {o.outsource && <span className="rounded bg-[#7c3aed] px-1.5 py-px align-middle text-[10px] font-bold uppercase tracking-wide text-white">{o.outsource}</span>}
        <span className="text-ink-faint">{ago(o.at)}</span>
        <span className={`rounded-md px-1.5 py-px font-semibold ${o.method === "prepaid" ? "bg-[#e9eef5] text-[#1c5cab]" : o.method === "partial" ? "bg-violet-50 text-violet-700" : "bg-[#fff1e3] text-[#8a4b00]"}`}>
          {o.method === "prepaid" ? `Paid ${inr(o.total)}` : `${o.method === "partial" ? "Partial COD · " : "COD · "}collect ${inr(o.toCollect)}`}
        </span>
        {o.wa && <span title={o.wa === "confirmed" ? "The customer confirmed on WhatsApp. Still call to confirm." : o.wa === "cancelled" ? "The customer cancelled on WhatsApp. Call to check: if they still want it, mark Confirmed." : undefined} className={`inline-flex items-center gap-1 rounded-md px-1.5 py-px font-medium ${o.wa === "confirmed" ? "bg-[#e3f1ea] text-[#1f6f4a]" : o.wa === "cancelled" ? "bg-[#fdeceb] text-[#b42318]" : "bg-black/[.05] text-ink-soft"}`}>{o.wa === "confirmed" && <svg viewBox="0 0 18 12" className="h-2.5 w-[15px]" fill="none" stroke="#1d9bf0" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M1 6.5 4 9.5 10.5 2.5M7.5 9.5 14 2.5"/></svg>}{o.wa === "sent" ? "WhatsApp: no reply yet" : o.wa === "confirmed" ? "Customer confirmed on WhatsApp" : o.wa === "cancelled" ? "Customer cancelled on WhatsApp" : `WhatsApp: ${o.wa}`}</span>}
        {o.shipped && <span className="rounded-md bg-[#e9eef5] px-1.5 py-px font-medium text-[#1c5cab]">Shipped · {o.shipped.awb}</span>}
        {o.risk?.customer && <span title={`This mobile number across Growpefy stores: ${o.risk.customer.rto} RTO, ${o.risk.customer.delivered} delivered${o.risk.customer.stores > 1 ? ` (${o.risk.customer.stores} stores)` : ""}.`}
          className={`rounded-md px-1.5 py-px font-semibold ${o.risk.customer.level === "high" ? "bg-[#d92d20] text-white" : "bg-[#fef0c7] text-[#93370d]"}`}>{o.risk.customer.level === "high" ? "High risk customer" : "Risky customer"} · {o.risk.customer.rto} RTO</span>}
        {o.risk?.area && <span title={`${o.risk.area.courier} on ${o.risk.area.where} across Growpefy: ${o.risk.area.delivered} delivered, ${o.risk.area.rto} RTO.`}
          className={`rounded-md px-1.5 py-px font-semibold ${o.risk.area.level === "high" ? "bg-[#fef3f2] text-[#b42318] ring-1 ring-[#fda29b]" : "bg-[#fffaeb] text-[#b54708]"}`}>{o.risk.area.level === "high" ? "High risk" : "Risky"} with {o.risk.area.courier} · {Math.round((o.risk.area.delivered / Math.max(1, o.risk.area.delivered + o.risk.area.rto)) * 100)}% delivered</span>}
        {due && <span className="font-medium text-[#5b6cf0]">· call at {at(o.followUpAt!)}</span>}
        {o.call === "confirmed" && <span className="ml-auto rounded-md bg-[#e3f1ea] px-1.5 py-px font-semibold text-[#1f6f4a]">Confirmed</span>}
        {o.call === "cancelled" && <span className="ml-auto rounded-md bg-[#fdeceb] px-1.5 py-px font-semibold text-[#b42318]">Cancelled</span>}
        {d.manager && o.assignee && o.call !== "confirmed" && o.call !== "cancelled" && (
          <select aria-label="Assigned to" className="ml-auto h-6 rounded-md border border-rule bg-white px-1 text-[11.5px]" value={d.board.team.find((t) => t.name === o.assignee)?.id ?? ""} onChange={(e) => f.submit({ intent: "reassign", orderId: o.id, member: e.target.value }, { method: "post" })}>
            {d.board.team.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
        )}
      </div>

      <div className="space-y-3 px-5 py-4">
        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <p className="text-lg font-semibold leading-tight tracking-tight">{c.firstName} {c.lastName}</p>
            {copyFeedback && <p role="status" className="mt-1 text-xs text-ink-soft">{copyFeedback}</p>}
            <p className="mt-0.5 text-[12px] text-ink-faint">{o.attempts ? `${o.attempts} call attempt${o.attempts === 1 ? "" : "s"}` : "Not called yet"}</p>
          </div>
          <button type="button" disabled={dial.state !== "idle" && !phone} onClick={d.providerLabel ? () => dial.submit({ intent: "dial", orderId: o.id }, { method: "post" }) : copyNumber} className="flex h-10 items-center gap-2 rounded-lg bg-pine px-3.5 text-sm font-semibold text-white disabled:opacity-60">{d.providerLabel && <Icon name="phone" className="h-4 w-4" />}{dial.state !== "idle" && !phone ? (d.providerLabel ? "Starting…" : "Copying…") : d.providerLabel ? `Call via ${d.providerLabel}` : "Copy number"}</button>
          {phone && <a href={`https://wa.me/91${phone}`} target="_blank" rel="noreferrer" aria-label="WhatsApp"><Icon name="chat" className="h-5 w-5" /></a>}
          {dial.data?.error && <p role="alert" className="text-xs text-red-700">{dial.data.error}</p>}
        </div>
        <p className="text-[13px] leading-snug"><Icon name="route" className="mr-1 inline h-3.5 w-3.5 text-ink-faint" />{[c.address1, c.address2, c.city, c.state, c.pincode].filter(Boolean).join(", ")}
          {o.status !== "cancelled" && <button type="button" onClick={() => setPanel(panel === "address" ? null : "address")} className="ml-1.5 text-[12px] font-medium text-[#005bd3]">Edit</button>}</p>
        <p className="text-[12.5px] text-ink-soft"><Icon name="bag" className="mr-1 inline h-3.5 w-3.5 text-ink-faint" />{items}</p>
        {o.status !== "cancelled" && o.call !== "cancelled" && (
          <ItemsEditor lines={o.items.map((l) => ({ variantId: l.variantId, productId: l.productId, title: l.title, variantTitle: l.variant, image: l.image, quantity: l.qty, pricePaise: l.pricePaise, comparePaise: l.comparePaise }))}
            total={o.total} subtotal={o.subtotal} shipping={o.shippingPaise} hidden={{ orderId: o.id }} compact capped={d.capped}
            blocked={o.method !== "cod" ? "Only cash on delivery orders can be changed (a paid order's amount is fixed)." : o.shipped ? `Already booked with the courier (AWB ${o.shipped.awb}), so the amount to collect can't change now.` : null}
            onSaved={(r) => onDone({ ok: r.ok ?? null, error: r.error ?? null }, false)} />
        )}
        {(o.staffNote || o.customerNote) && panel !== "notes" && (
          <div className="rounded-lg bg-[#fffbeb] px-3 py-2 text-[12.5px] text-[#6b5a27]">
            {o.staffNote && <p className="whitespace-pre-line"><b className="font-medium">Staff note:</b> {o.staffNote}</p>}
            {o.customerNote && <p className="whitespace-pre-line"><b className="font-medium">For customer:</b> {o.customerNote}</p>}
          </div>
        )}
        {o.log.length > 0 && <p className="text-[11.5px] text-ink-faint">{o.log[0].text} · {o.log[0].by} · {at(o.log[0].at)}</p>}

        {panel === "address" && <AddressForm o={o} f={f} onNext={onNext ? () => { thenNext.current = true; } : undefined} />}
        {panel === "notes" && (
          <f.Form method="post" className="space-y-2 rounded-xl bg-[#f6f6f7] p-3">
            <input type="hidden" name="intent" value="notes" /><input type="hidden" name="orderId" value={o.id} />
            <label className="block"><span className="label">Staff note (only your team sees it)</span><textarea name="staffNote" defaultValue={o.staffNote} rows={2} maxLength={1000} className="input mt-1 text-[13px]" /></label>
            <label className="block"><span className="label">Note for the customer (shows on their order page)</span><textarea name="customerNote" defaultValue={o.customerNote} rows={2} maxLength={500} className="input mt-1 text-[13px]" /></label>
            <div className="flex justify-end gap-2"><button type="button" className="btn-secondary btn h-8" onClick={() => setPanel(null)}>Close</button><button type="submit" className="btn-secondary btn h-8" disabled={busy}>Save</button>{onNext && <button type="submit" className="btn-primary btn h-8" disabled={busy} onClick={() => { thenNext.current = true; }}>Save &amp; next</button>}</div>
          </f.Form>
        )}
        {panel === "follow" && (
          <div className="rounded-xl bg-[#eef0fe] p-3">
            <p className="text-[12.5px] font-medium text-[#3442b8]">Call again</p>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {[["30 min", 30], ["1 hour", 60], ["3 hours", 180], ["Tomorrow 10 AM", -1]].map(([l, m]) => (
                <button key={l} type="button" disabled={busy} onClick={() => send("follow_up", { in: String(m) })} className="rounded-lg bg-white px-3 py-1.5 text-[12.5px] font-medium shadow-[0_0_0_1px_#d5d9fb] hover:bg-[#f7f8ff]">{l}</button>
              ))}
            </div>
            <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} placeholder="Note (optional): e.g. didn't pick up, asked to call later" className="input mt-2 h-8 text-[12.5px]" />
          </div>
        )}
        {panel === "cancel" && (
          <div className="rounded-xl bg-[#fdeceb] p-3">
            <p className="text-[12.5px] font-medium text-[#8e1f0b]">Why is it cancelled?</p>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {d.reasons.map((r) => (
                <button key={r} type="button" disabled={busy} onClick={() => send("cancelled", { reason: r })} className="rounded-lg bg-white px-3 py-1.5 text-[12.5px] font-medium shadow-[0_0_0_1px_#f3c7c2] hover:bg-[#fff7f6]">{r}</button>
              ))}
            </div>
            <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} placeholder="Note (optional)" className="input mt-2 h-8 text-[12.5px]" />
            {o.method !== "cod" && <p className="mt-1.5 text-[11.5px] text-[#8e1f0b]">This order is paid online, so it stays open for the owner to cancel and refund.</p>}
          </div>
        )}
      </div>

      {o.status !== "cancelled" && (
        <div className="grid grid-cols-[1.3fr_1fr_1fr_auto] gap-1.5 border-t border-rule bg-[#fafafa] p-2">
          <button type="button" disabled={busy || o.call === "confirmed"} onClick={() => send("confirmed")} className="flex h-10 items-center justify-center gap-1.5 rounded-xl bg-[#1f8f5f] text-[13px] font-semibold text-white active:scale-[.98] disabled:opacity-60"><Icon name="check" className="h-4 w-4" />{o.call === "confirmed" ? "Confirmed ✓" : "Confirmed"}</button>
          <button type="button" disabled={busy} onClick={() => setPanel(panel === "follow" ? null : "follow")} aria-expanded={panel === "follow"} className={`flex h-10 items-center justify-center gap-1 rounded-xl text-[13px] font-semibold ${panel === "follow" ? "bg-[#5b6cf0] text-white" : "bg-white text-[#3442b8] shadow-[inset_0_0_0_1px_#d5d9fb]"}`}><Icon name="clock" className="h-4 w-4" />Follow-up</button>
          <button type="button" disabled={busy} onClick={() => setPanel(panel === "cancel" ? null : "cancel")} aria-expanded={panel === "cancel"} className={`flex h-10 items-center justify-center gap-1 rounded-xl text-[13px] font-semibold ${panel === "cancel" ? "bg-[#c5280c] text-white" : "bg-white text-[#b42318] shadow-[inset_0_0_0_1px_#f3c7c2]"}`}><Icon name="close" className="h-4 w-4" />Cancel</button>
          <button type="button" onClick={() => setPanel(panel === "notes" ? null : "notes")} aria-label="Notes" className={`flex h-10 w-10 items-center justify-center rounded-xl ${panel === "notes" ? "bg-ink text-white" : "bg-white text-ink-soft shadow-[inset_0_0_0_1px_#e3e3e3]"}`}><Icon name="book" className="h-4 w-4" /></button>
        </div>
      )}
    </li>
  );
}

function AddressForm({ o, f, onNext }: { o: O; f: ReturnType<typeof useFetcher<Res>>; onNext?: () => void }) {
  const c = o.customer;
  const formRef = useRef<HTMLFormElement>(null);
  usePincodeFormFill(formRef);
  return (
    <f.Form ref={formRef} method="post" className="grid grid-cols-2 gap-2 rounded-xl bg-[#f6f6f7] p-3">
      <input type="hidden" name="intent" value="address" /><input type="hidden" name="orderId" value={o.id} />
      <input name="firstName" defaultValue={c.firstName} placeholder="First name" className="input h-9 text-[13px]" aria-label="First name" />
      <input name="lastName" defaultValue={c.lastName} placeholder="Last name" className="input h-9 text-[13px]" aria-label="Last name" />
      <input name="address1" defaultValue={c.address1} placeholder="House, street, area" className="input col-span-2 h-9 text-[13px]" aria-label="Address" />
      <input name="address2" defaultValue={c.address2} placeholder="Landmark (optional)" className="input col-span-2 h-9 text-[13px]" aria-label="Landmark" />
      <input name="city" defaultValue={c.city} placeholder="City" className="input h-9 text-[13px]" aria-label="City" />
      <input name="pincode" defaultValue={c.pincode} inputMode="numeric" maxLength={6} placeholder="Pincode" className="input h-9 text-[13px]" aria-label="Pincode" />
      <select name="state" defaultValue={c.state} className="input col-span-2 h-9 text-[13px]" aria-label="State">{INDIAN_STATES.map((s) => <option key={s.code} value={s.code}>{s.name}</option>)}</select>
      <div className="col-span-2 flex justify-end gap-2"><button type="submit" className="btn-secondary btn h-8" disabled={f.state !== "idle"}>Save address</button>{onNext && <button type="submit" className="btn-primary btn h-8" disabled={f.state !== "idle"} onClick={onNext}>Save &amp; next</button>}</div>
    </f.Form>
  );
}

function Team({ d }: { d: D }) {
  const [params] = useSearchParams();
  const pick = (id: number) => { const p = new URLSearchParams(params); p.set("tab", "team"); p.set("member", String(id)); return `?${p}`; };
  const sel = d.teammate;
  const label = useMemo(() => ({ confirmed: ["Confirmed", "bg-[#e3f1ea] text-[#1f6f4a]"], follow_up: ["Follow-up", "bg-[#eef0fe] text-[#3442b8]"], cancelled: ["Cancelled", "bg-[#fdeceb] text-[#b42318]"] }) as Record<string, [string, string]>, []);
  return (
    <div className="space-y-3">
      <section className="panel overflow-hidden p-0">
        <table className="table">
          <thead><tr><th>Team member</th><th className="text-right">To call</th><th className="text-right">Follow-up</th><th className="text-right">Confirmed today</th><th className="text-right">Cancelled today</th></tr></thead>
          <tbody>
            {d.board.team.map((t) => (
              <tr key={t.id} className={sel?.id === t.id ? "[&>td]:bg-paper" : ""}>
                <td><Link to={pick(t.id)} preventScrollReset className="font-medium text-[#005bd3] hover:underline">{t.name}</Link>{t.you && <span className="ml-1.5 rounded bg-black/[.05] px-1.5 py-px text-[11px] text-ink-soft">You</span>}</td>
                <td className="num text-right">{t.waiting}</td><td className="num text-right">{t.follow}</td>
                <td className="num text-right text-[#1f6f4a]">{t.confirmed}</td><td className="num text-right text-[#b42318]">{t.cancelled}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      {sel && (
        <section className="panel cl-in overflow-hidden p-0">
          <div className="flex items-center justify-between border-b border-rule px-4 py-2.5">
            <h2 className="text-[14px] font-semibold">{d.board.team.find((t) => t.id === sel.id)?.name}'s orders · last 14 days</h2>
            {!d.manager && sel.id !== d.me && <span className="text-[11.5px] text-ink-faint">Mobile numbers are hidden</span>}
          </div>
          {sel.orders.length ? (
            <ul className="divide-y divide-rule">
              {sel.orders.map((o) => (
                <li key={o.id} className="flex items-center gap-3 px-4 py-2 text-[12.5px]">
                  <span className="num w-16 shrink-0 font-medium">{o.name}</span>
                  <span className="min-w-0 flex-1 truncate"><b className="font-medium">{o.customer}</b><span className="text-ink-faint"> · {o.city}{o.phone ? ` · +91 ${o.phone}` : ""}</span></span>
                  <span className="hidden shrink-0 text-ink-faint sm:inline">{o.method === "prepaid" ? "Prepaid" : "COD"} {inr(o.total)}</span>
                  <span className={`shrink-0 rounded-md px-1.5 py-px text-[11px] font-semibold ${o.call ? label[o.call]?.[1] : "bg-[#fff1e3] text-[#8a4b00]"}`}>{o.call ? label[o.call]?.[0] : "To call"}</span>
                </li>
              ))}
            </ul>
          ) : <p className="px-4 py-6 text-center text-[12.5px] text-ink-faint">No orders in the last 14 days.</p>}
        </section>
      )}
    </div>
  );
}

const CSS = `
@keyframes cl-in { from { opacity: 0; transform: translateY(6px) } to { opacity: 1; transform: none } }
@keyframes cl-pop { from { opacity: 0; transform: translate(-50%, 6px) } to { opacity: 1; transform: translate(-50%, 0) } }
@keyframes cl-sheet { from { transform: translateY(16px); opacity: .5 } to { transform: none; opacity: 1 } }
.cl-sheet { animation: cl-sheet .22s cubic-bezier(.2,.7,.2,1) both }
@keyframes cl-next { from { opacity: 0; transform: translateX(40px) } to { opacity: 1; transform: none } }
@keyframes cl-prev { from { opacity: 0; transform: translateX(-40px) } to { opacity: 1; transform: none } }
.cl-next { animation: cl-next .25s cubic-bezier(.2,.7,.2,1) both }
.cl-prev { animation: cl-prev .25s cubic-bezier(.2,.7,.2,1) both }
.cl-in { animation: cl-in .25s ease-out both }
.cl-pop { animation: cl-pop .2s ease-out both }
@media (prefers-reduced-motion: reduce) { .cl-in, .cl-pop, .cl-next, .cl-prev { animation: none } }
`;
