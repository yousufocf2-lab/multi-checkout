// Order confirmation → All stores: a caller's orders from every store they call for, in one list.
// Each order keeps its store's name; every action (call, confirm, address, items…) runs on that order's own store.
import { hostLinkOf } from "~/lib/served.server";
import type { ActionFunctionArgs, LoaderFunctionArgs, MetaFunction } from "@remix-run/node";
import { json, redirect } from "@remix-run/node";
import { useLoaderData } from "@remix-run/react";
import { inArray } from "drizzle-orm";
import { db, orderCallEvents, orders, type Store } from "~/db.server";
import { can, isPrincipal, requireViewer, viewerStores, type Viewer } from "~/lib/auth.server";
import { callersFor } from "~/lib/calls.server";
import { ordersPayload, type OrdersPayload } from "~/lib/calls-orders.server";
import { storeCode, storePath } from "~/lib/store-code";
import { OrdersPage, type D } from "~/components/CallOrders";
import { action as storeAction } from "./store.$id.calls";

export const meta: MetaFunction = () => [{ title: "Order confirmation · All stores · Growpefy" }];

/** The stores this login confirms orders for, with its caller id on each (null = owner / manager, sees every order). */
async function callingStores(v: Viewer) {
  if (v.role !== "owner") return [];
  const list = await viewerStores(v);
  const manager = !v.member || can(v, "orders");
  const out: { store: Store; me: number | null }[] = [];
  for (const store of list) {
    const team = await callersFor(store);
    const me = v.member && team.some((t) => t.id === v.member!.id) ? v.member.id : null;
    if (me !== null || (manager && team.length)) out.push({ store, me });
  }
  return out;
}

export async function loader({ request }: LoaderFunctionArgs) {
  const viewer = await requireViewer(request);
  const list = await callingStores(viewer);
  if (list.length === 0) return redirect("/dashboard/stores?next=calls");
  if (list.length === 1) return redirect(`${storePath(list[0].store.id)}/calls${new URL(request.url).search}`);
  const sp = new URL(request.url).searchParams;
  const floor = list.map((s) => s.store.createdAt.toISOString().slice(0, 10)).sort()[0];
  const parts = await Promise.all(list.map(async ({ store, me }) => ({
    store, p: await ordersPayload(store, me, me === null, new URLSearchParams(sp), floor),
  })));
  return json({ mode: "orders" as const, modes: { orders: true, abandoned: false, ofd: false }, alerts: 0, capped: !isPrincipal(viewer), allStores: true, ...merge(parts) });
}

/** One board out of several stores' boards: counts and team numbers added up, orders in one list. */
function merge(parts: { store: Store; p: OrdersPayload }[]): OrdersPayload {
  const first = parts[0].p;
  const tab = first.tab;
  const orderList = parts.flatMap(({ store, p }) => p.board.orders.map((o) => ({ ...o, storeName: store.name })));
  const time = (iso: string | null | undefined) => (iso ? Date.parse(iso) : 0);
  orderList.sort((a, b) => tab === "follow_up" ? (time(a.followUpAt) || Infinity) - (time(b.followUpAt) || Infinity)
    : tab === "confirmed" || tab === "cancelled" ? time(b.callAt ?? b.at) - time(a.callAt ?? a.at)
      : time(b.at) - time(a.at));
  const counts = { ...first.board.counts };
  for (const { p } of parts.slice(1)) for (const k of Object.keys(counts) as (keyof typeof counts)[]) counts[k] += p.board.counts[k];
  const team = new Map<number, OrdersPayload["board"]["team"][number]>();
  for (const { p } of parts) for (const t of p.board.team) {
    const had = team.get(t.id);
    team.set(t.id, had ? { ...had, waiting: had.waiting + t.waiting, follow: had.follow + t.follow, confirmed: had.confirmed + t.confirmed, cancelled: had.cancelled + t.cancelled } : t);
  }
  const act = first.activity;
  const activity = {
    ...act,
    warnings: parts.reduce((n, { p }) => n + p.activity.warnings, 0),
    skipped: parts.reduce((n, { p }) => n + p.activity.skipped, 0),
    unresolved: parts.reduce((n, { p }) => n + p.activity.unresolved, 0),
    attempts: parts.reduce((n, { p }) => n + p.activity.attempts, 0),
    skips: parts.flatMap(({ p }) => p.activity.skips),
    calls: parts.flatMap(({ p }) => p.activity.calls),
    daily: parts.flatMap(({ p }) => p.activity.daily),
  } as OrdersPayload["activity"];
  const pages = Math.max(...parts.map(({ p }) => p.board.pagination.pages));
  const page = Math.max(...parts.map(({ p }) => p.board.pagination.page));
  const total = parts.reduce((n, { p }) => n + p.board.pagination.total, 0);
  return {
    ...first,
    base: "/dashboard",
    me: parts.find(({ p }) => p.me !== null)?.p.me ?? null,
    manager: parts.every(({ p }) => p.manager),
    providerLabel: parts.find(({ p }) => p.providerLabel)?.p.providerLabel ?? null,
    activity,
    board: { ...first.board, counts, team: [...team.values()], orders: orderList, pagination: { page, pages, total, offset: 0 } },
    teammate: null,
    report: mergeReports(parts.map(({ p }) => p.report)),
  };
}

/** Sends each action to the store the order belongs to, as if it was made on that store's calling page. */
export async function action({ request, context }: ActionFunctionArgs) {
  const viewer = await requireViewer(request);
  const allowed = new Set((await viewerStores(viewer)).map((s) => s.id));
  const fd = await request.formData();
  const orderIds = [String(fd.get("orderId") ?? ""), ...fd.getAll("skipId").map(String)].filter(Boolean).slice(0, 300);
  const storeOf = new Map<string, number>();
  if (orderIds.length) {
    for (const r of await db.select({ id: orders.id, storeId: orders.storeId }).from(orders).where(inArray(orders.id, orderIds))) storeOf.set(r.id, r.storeId);
    // An order of a store this team serves (e.g. A One Market) is worked from the host store's board
    for (const [id, sid] of storeOf) {
      if (allowed.has(sid)) continue;
      const link = await hostLinkOf(sid);
      if (link && allowed.has(link.host)) storeOf.set(id, link.host);
    }
  }
  const eventId = Number(fd.get("eventId"));
  let eventStore: number | null = null;
  if (eventId) eventStore = (await db.select({ s: orderCallEvents.storeId }).from(orderCallEvents).where(inArray(orderCallEvents.id, [eventId])).limit(1))[0]?.s ?? null;

  const main = storeOf.get(String(fd.get("orderId") ?? "")) ?? eventStore;
  const skipIds = fd.getAll("skipId").map(String);
  // Skips can cover orders of several stores: send each store its own
  const targets = skipIds.length && !main ? [...new Set(skipIds.map((id) => storeOf.get(id)).filter((s): s is number => s != null))] : main ? [main] : [];
  if (!targets.length) return json({ ok: null, error: "Order not found." }, { status: 404 });
  if (targets.some((s) => !allowed.has(s))) return json({ ok: null, error: "Not allowed" }, { status: 403 });

  const headers = new Headers(request.headers);
  headers.delete("content-type");
  headers.delete("content-length");
  let last: Response | null = null;
  for (const storeId of targets) {
    const body = new FormData();
    for (const [k, v] of fd.entries()) if (k !== "skipId" || storeOf.get(String(v)) === storeId) body.append(k, v);
    const req = new Request(new URL(`${storePath(storeId)}/calls`, request.url), { method: "POST", headers, body });
    last = await storeAction({ request: req, params: { id: storeCode(storeId) }, context });
  }
  return last!;
}

/** Each caller's (and Wai's) numbers added up across the stores. */
function mergeReports(list: OrdersPayload["report"][]): OrdersPayload["report"] {
  const ok = list.filter((r): r is NonNullable<typeof r> => r != null);
  if (!ok.length) return null;
  type Row = NonNullable<OrdersPayload["report"]>["rows"][number];
  const by = new Map<string, Row>();
  for (const r of ok.flatMap((x) => x.rows)) {
    const had = by.get(r.key);
    if (!had) { by.set(r.key, { ...r, reasons: [...r.reasons] }); continue; }
    const reasons = new Map(had.reasons);
    for (const [k, n] of r.reasons) reasons.set(k, (reasons.get(k) ?? 0) + n);
    const delivered30 = had.delivered30 + r.delivered30, rto30 = had.rto30 + r.rto30;
    by.set(r.key, { ...had, confirmed: had.confirmed + r.confirmed, cancelled: had.cancelled + r.cancelled, wrong: had.wrong + r.wrong, noAnswer: had.noAnswer + r.noAnswer, followUp: had.followUp + r.followUp,
      reasons: [...reasons.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4), shipped30: had.shipped30 + r.shipped30, delivered30, rto30,
      deliveredPct: delivered30 + rto30 ? Math.round((delivered30 / (delivered30 + rto30)) * 100) : 0 });
  }
  return { day: ok[0].day, rows: [...by.values()] };
}

export default function AllStoresCalls() {
  const d = useLoaderData<typeof loader>();
  return <OrdersPage d={d as unknown as D} />;
}
