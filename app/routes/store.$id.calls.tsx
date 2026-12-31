// Order confirmation: the calling team's queue. Each caller gets new orders in turn (round-robin), calls the customer
// and marks the order confirmed, follow-up or cancelled; fixes the address; adds notes. Teammates' work is visible
// as numbers and customer names, never their customers' mobile numbers.
import { storeForOrder } from "~/lib/served.server";
import { setDeliverOn } from "~/lib/future-delivery.server";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/node";
import { json } from "@remix-run/node";
import { Form, Link, useFetcher, useLoaderData, useRevalidator, useSearchParams } from "@remix-run/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { and, eq } from "drizzle-orm";
import { Icon } from "~/components/Icons";
import { EmptyState } from "~/components/ui";
import { db, orders } from "~/db.server";
import { can, isPrincipal, requireStore, requireViewer, type Viewer } from "~/lib/auth.server";
import { callersFor, moveOpenOrders, moveOrders, reassign, recordCall, undoConfirm, type CallTab } from "~/lib/calls.server";
import { ordersPayload, providerFor } from "~/lib/calls-orders.server";
import { resolveRange } from "~/lib/dates";
import { RangePicker } from "~/components/Overview";
import { readAddress, readItems, updateOrderAddress, updateOrderItems, updateOrderNotes } from "~/lib/order-edit.server";
import { providerCallInfo, recordAttempt, skipOrders, startOrderCall } from "~/lib/order-call-events.server";
import { callerProvider } from "~/lib/calling-providers.server";
import { INDIAN_STATES } from "~/lib/states";
import { formatINR as inr } from "~/lib/pricing";
import { AbandonedCalls } from "~/components/AbandonedCalls";
import { CSS, ModeSwitch, OrdersPage } from "~/components/CallOrders";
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
import { storePath } from "~/lib/store-code";
import { closeIssue, issueBoard, issueCount, ticketCopied } from "~/lib/delivery-issues.server";
import { alertBoard, alertCounts, ndrVerdict, rtoVerdict, stuckTicket } from "~/lib/parcel-alerts.server";
import { flipTicket, markFlipSeen } from "~/lib/delivery-flips.server";
import { deliveryReport, noAnswer } from "~/lib/wai-calls.server";
import { previewWaAi } from "~/lib/wa-ai.server";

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
  const alerts = modes.ofd ? (await alertCounts(store.id, ofdMe).catch(() => 0)) + (await issueCount(store.id, ofdMe).catch(() => 0)) : 0;
  // Parcel alerts: doubtful NDRs, RTO just started, stuck parcels
  if (sp.get("mode") === "alerts" && modes.ofd) {
    const [board, issues, report] = await Promise.all([alertBoard(store, ofdMe), issueBoard(store, ofdMe), deliveryReport(store).catch(() => null)]);
    return json({ mode: "alerts" as const, modes, alerts, manager, capped: !isPrincipal(viewer), board: { ...board, issues, inbox: storePath(params.id, "inbox") }, report });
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
    // Dates: the work done in that time (Ordered / Not interested / All tabs and the team's numbers). Default: today
    if (!sp.get("range")) sp.set("range", "today");
    const range = resolveRange(sp, store.createdAt.toISOString().slice(0, 10));
    const span = range.preset === "max" ? null : { from: new Date(`${range.since}T00:00:00+05:30`), to: new Date(new Date(`${range.until}T00:00:00+05:30`).getTime() + 86400_000) };
    const ab = await abandonBoard(store, abMe, abTab === "team" ? "all" : abTab, query, Number(sp.get("page")) || 1, span);
    return json({ mode: "abandoned" as const, modes, alerts, manager, capped: !isPrincipal(viewer), abTab, query, range, ab: abTab === "team" ? { ...ab, items: [] } : ab });
  }
  return json({ mode: "orders" as const, modes, alerts, capped: !isPrincipal(viewer), allStores: false, ...(await ordersPayload(store, me, manager, sp)) });
}

export async function action({ request, params }: ActionFunctionArgs) {
  const viewer = await requireViewer(request);
  const store = await requireStore(viewer, params.id);
  if (!can(viewer, "confirm") && !can(viewer, "orders") && !can(viewer, "abandoned_calls") && !can(viewer, "ofd_calls")) return json({ ok: null, error: "Not allowed" }, { status: 403 });
  const fd = await request.formData();
  const intent = String(fd.get("intent") ?? "");
  const id = String(fd.get("orderId") ?? "");
  const by = byName(viewer);
  // Store owner: book every confirmed order without a tracking number now (no retry wait)
  if (intent === "ship-all") {
    if (!isPrincipal(viewer)) return json({ ok: null, error: "Only the store owner can do this" }, { status: 403 });
    const { shipAllConfirmed } = await import("~/lib/auto-ship.server");
    const r = await shipAllConfirmed(store);
    const booked = r.filter((x) => x.ok).length, failed = r.filter((x) => !x.ok);
    return json({ ok: r.length ? `${booked} booked${failed.length ? `, ${failed.length} failed` : ""}` : "No confirmed orders waiting", error: null,
      shipAll: { booked, failed: failed.map((x) => ({ id: x.id, name: x.name, message: x.message })) } });
  }
  // Customer complaints from WhatsApp (Wai): ticket copied → Wai tells the customer; done
  if (intent === "issue-copied" || intent === "issue-done") {
    if (!can(viewer, "ofd_calls") && !can(viewer, "orders")) return json({ ok: null, error: "Not allowed" }, { status: 403 });
    const iid = Number(fd.get("issueId"));
    const r: { ok?: string; error?: string } = intent === "issue-copied" ? await ticketCopied(store, iid, by) : await closeIssue(store, iid, by);
    return json({ ok: r.ok ?? null, error: r.error ?? null });
  }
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
    const ostore = await storeForOrder(store, id || String(fd.getAll("orderId")[0] ?? ""));
    const out = (r: { ok?: string; error?: string }) => json(r.error ? { ok: null, error: r.error } : { ok: r.ok ?? "Done", error: null });
    if (intent === "ofd-ready" || intent === "ofd-denied" || intent === "ofd-follow") {
      const mins = Number(fd.get("in")) || 60;
      const kind = intent === "ofd-ready" ? "ready" : intent === "ofd-denied" ? "denied" : "follow_up";
      const note = [String(fd.get("reason") ?? ""), String(fd.get("note") ?? "")].filter(Boolean).join(": ");
      return out(await recordOfdCall(ostore, id, ofdMe, by, kind, { note, followUpAt: kind === "follow_up" ? (mins === -1 ? tomorrow10() : new Date(Date.now() + Math.min(mins, 2 * 1440) * 60_000)) : null }));
    }
    if (intent === "ofd-reattempt") {
      const ids = fd.getAll("orderId").map(String);
      if (ofdMe !== null) {
        const mine = await db.select({ id: orders.id }).from(orders).where(and(eq(orders.storeId, ostore.id), eq(orders.ofdAssignedTo, ofdMe)));
        const own = new Set(mine.map((m) => m.id));
        if (ids.some((x) => !own.has(x))) return out({ error: "Some of these are assigned to someone else." });
      }
      const r = await reattemptOrders(ostore, ids, by);
      return out("error" in r ? { error: r.error } : { ok: r.ok });
    }
    if (intent === "ofd-sync") return out(await syncOfdNow(ostore, ofdMe));
    if (intent === "ofd-ticket") {
      const r = await createTicket(ostore, id, ofdMe, by, String(fd.get("note") ?? ""));
      return "error" in r ? out({ error: r.error }) : json({ ok: r.ok, error: null, ticket: r.ticket });
    }
    if (intent === "ofd-ticket-rewrite") return out(await rewriteExisting(ostore, Number(fd.get("ticketId"))));
    if (intent === "ofd-ticket-raise" || intent === "ofd-ticket-solve" || intent === "ofd-ticket-reopen") {
      const act = intent === "ofd-ticket-raise" ? "raise" : intent === "ofd-ticket-solve" ? "solve" : "reopen";
      return out(await updateTicket(ostore, Number(fd.get("ticketId")), by, act, String(fd.get("courierTicket") ?? "")));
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
  // An order of a store this team serves (e.g. A One Market): act on it in its own store
  const ostore = await storeForOrder(store, id);
  const mine = async () => {
    const [o] = await db.select().from(orders).where(and(eq(orders.id, id), eq(orders.storeId, ostore.id))).limit(1);
    if (!o) return null;
    if (me != null && o.assignedTo !== me) return null;
    return o;
  };
  if (intent === "skip" && me !== null) {
    const ids = [...new Set(fd.getAll("skipId").map(String))].slice(0, 300);
    const count = ids.length ? await skipOrders(ostore.id, me, by, ids) : 0;
    void count; // recorded for the owner only; the caller just moves on
    return json({ ok: null, error: null });
  }
  if (intent === "dial" || intent === "copy-number" || (intent === "call-info" && manager)) {
    try {
      if (intent === "call-info") {
        const info = await providerCallInfo(ostore.id, Number(fd.get("eventId")));
        return json({ ok: null, error: null, info });
      }
      const order = await mine();
      if (!order) return json({ ok: null, error: "Order not found." }, { status: 404 });
      const phone = order.customer.phone;
      if (!/^\d{10}$/.test(phone)) return json({ ok: null, error: "No valid customer number." }, { status: 400 });
      if (intent === "copy-number") {
        await recordAttempt(ostore.id, order.id, me, by); // every copy of the number is one call attempt
        return json({ ok: null, error: null, phone });
      }
      const provider = callerProvider(store.id); // the team's own calling line
      if (!provider) return json({ ok: null, error: "Use Copy number to call manually." }, { status: 400 });
      const call = await startOrderCall(ostore.id, order.id, phone, me, by, provider);
      return json({ ok: "Call sent to the provider.", error: null, ...call });
    } catch (error) {
      return json({ ok: null, error: error instanceof Error ? error.message : "Could not load call data." }, { status: 400 });
    }
  }
  if (intent === "no_answer") {
    const r = await noAnswer(ostore, id, me, by, String(fd.get("reason") ?? ""));
    return json("error" in r ? { ok: null, error: r.error } : { ok: r.ok, error: null });
  }
  // A caller asks Wai what to tell the customer (same rules and training as Wai on WhatsApp)
  if (intent === "ask-wai") {
    const q = String(fd.get("q") ?? "").trim().slice(0, 600);
    if (!q) return json({ ok: null, error: "Type the customer's question." });
    const r = await previewWaAi(ostore, [{ role: "user", text: q }]);
    return json("error" in r ? { ok: null, error: r.error ?? "Wai couldn't answer." } : { ok: null, error: null, answer: r.text });
  }
  if (intent === "confirmed" || intent === "follow_up" || intent === "cancelled") {
    const mins = Number(fd.get("in")) || 60;
    const r = await recordCall(ostore, id, me, by, {
      kind: intent, note: String(fd.get("note") ?? ""), reason: String(fd.get("reason") ?? ""),
      followUpAt: intent === "follow_up" ? (mins === -1 ? tomorrow10() : new Date(Date.now() + Math.min(mins, 7 * 1440) * 60_000)) : null,
    });
    return json("error" in r ? { ok: null, error: r.error } : { ok: r.ok, error: null, undo: intent === "confirmed" ? id : undefined });
  }
  if (intent === "undo-confirm") {
    const r = await undoConfirm(ostore, id, me, by);
    return json("error" in r ? { ok: null, error: r.error } : { ok: r.ok, error: null });
  }
  if (intent === "address") {
    const o = await mine();
    if (!o) return json({ ok: null, error: "This order is assigned to someone else." });
    const r = await updateOrderAddress(ostore, o, { ...readAddress(fd), phone: o.customer.phone, email: o.customer.email }, by);
    return json("error" in r ? { ok: null, error: r.error } : { ok: r.ok, error: null });
  }
  if (intent === "deliver-on") {
    const o = await mine();
    if (!o) return json({ ok: null, error: "This order is assigned to someone else." });
    const r = await setDeliverOn(o, String(fd.get("deliverOn") ?? ""), by);
    return json("error" in r ? { ok: null, error: r.error } : { ok: r.ok, error: null });
  }
  if (intent === "product-search") {
    try { return json({ ok: null, error: null, products: await searchDraftProducts(ostore, String(fd.get("q") ?? "").slice(0, 80)) }); }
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
  if (intent === "move-open") {
    if (me != null) return json({ ok: null, error: "Only the owner or a manager can move orders." });
    const r = await moveOpenOrders(store, Number(fd.get("from")), Number(fd.get("to")));
    return json("error" in r ? { ok: null, error: r.error } : { ok: r.ok, error: null });
  }
  if (intent === "move-selected") {
    if (me != null) return json({ ok: null, error: "Only the owner or a manager can move orders." });
    const r = await moveOrders(store, String(fd.get("ids") ?? "").split(","), Number(fd.get("to")));
    return json("error" in r ? { ok: null, error: r.error } : { ok: r.ok, error: null });
  }
  if (intent === "reassign") {
    if (me != null) return json({ ok: null, error: "Only the owner or a manager can reassign orders." });
    const r = await reassign(store, id, Number(fd.get("member")));
    return json("error" in r ? { ok: null, error: r.error } : { ok: r.ok, error: null });
  }
  return json({ ok: null, error: "Unknown action" }, { status: 400 });
}

function tomorrow10() {
  const ist = new Date(Date.now() + 5.5 * 3600_000);
  ist.setUTCDate(ist.getUTCDate() + 1); ist.setUTCHours(10, 0, 0, 0);
  return new Date(ist.getTime() - 5.5 * 3600_000);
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
      {d.report && <DeliveryReport r={d.report} />}
      <ParcelAlerts data={d.board} onToast={setToast} />
      {toast && (toast.ok || toast.error) && (
        <div className={`cl-pop fixed bottom-5 left-1/2 z-[80] max-w-[90vw] -translate-x-1/2 rounded-lg px-3.5 py-2 text-[13px] font-medium text-white shadow-lg ${toast.error ? "bg-[#b42318]" : "bg-[#1a1a1a]"}`} role="status">{toast.error ?? toast.ok}</div>
      )}
    </div>
  );
}

/** Delivery manager's day in numbers, and the week's courier complaints as a ready email to Delhivery. */
function DeliveryReport({ r }: { r: NonNullable<Extract<ReturnType<typeof useLoaderData<typeof loader>>, { mode: "alerts" }>["report"]> }) {
  const [copied, setCopied] = useState(false);
  const t = r.today;
  const cells: [string, number, string?][] = [
    ["Out for delivery today", t.ofd], ["Delivered today", t.delivered, "#1f6f4a"], ["Failed (NDR) today", t.ndr, "#b42318"], ["RTO started today", t.rto, "#b42318"],
    ["Wai asked after NDR", t.waiNdr], ["Wai asked before RTO", t.waiRto], ["Complaints today", t.complaints], ["Solved today", t.solved, "#1f6f4a"],
  ];
  return (
    <details className="panel rounded-xl p-4">
      <summary className="cursor-pointer text-sm font-semibold">Today's delivery report{t.open ? <span className="ml-2 rounded-full bg-[#fef3f2] px-2 py-px text-[11.5px] font-semibold text-[#b42318]">{t.open} complaints open</span> : null}</summary>
      <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
        {cells.map(([label, n, tone]) => (
          <div key={label} className="rounded-lg bg-paper px-3 py-2"><p className="text-[11.5px] text-ink-soft">{label}</p><p className="num text-[18px] font-bold" style={tone ? { color: tone } : undefined}>{n}</p></div>
        ))}
      </div>
      <h3 className="mt-4 text-[13.5px] font-semibold">Last 7 days: complaints against the courier, by delivery centre</h3>
      {r.week.hubs.length ? (
        <>
          <ul className="mt-2 space-y-1 text-[12.5px]">
            {r.week.hubs.map((h) => <li key={h.hub} className="flex gap-2"><b className="min-w-0 flex-1 truncate">{h.hub}</b><span className="num">{h.count} complaint{h.count === 1 ? "" : "s"}</span><span className="text-ink-faint">{h.awbs.length} AWB</span></li>)}
          </ul>
          <p className="mt-3 text-[12px] text-ink-soft">Ready email for your Delhivery account manager (English):</p>
          <pre className="mt-1 max-h-56 overflow-auto whitespace-pre-wrap rounded-lg bg-[#f6f6f7] p-3 text-[12px]">{r.week.email}</pre>
          <button type="button" onClick={() => { void navigator.clipboard?.writeText(r.week.email).then(() => setCopied(true)); }} className="btn-secondary mt-2 h-8 px-3 text-[12.5px]">{copied ? "Copied ✓" : "Copy email"}</button>
        </>
      ) : <p className="mt-1 text-[12.5px] text-ink-faint">No courier complaints in the last 7 days.</p>}
    </details>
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
      <AbandonedCalls data={d.ab} tab={d.abTab} manager={d.manager} capped={d.capped} query={d.query} range={d.range} onToast={setToast} />
      {toast && (toast.ok || toast.error) && (
        <div className={`cl-pop fixed bottom-5 left-1/2 z-[80] max-w-[90vw] -translate-x-1/2 rounded-lg px-3.5 py-2 text-[13px] font-medium text-white shadow-lg ${toast.error ? "bg-[#b42318]" : "bg-[#1a1a1a]"}`} role="status">{toast.error ?? toast.ok}</div>
      )}
    </div>
  );
}
