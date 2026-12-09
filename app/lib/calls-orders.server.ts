// Order confirmation board data for one store (the "Orders" mode of the calling page).
// Used by the store's calling page and by the All stores calling page, which merges several stores.
import type { Store } from "~/db.server";
import { CALL_TABS, callBoard, teammateOrders, type CallTab } from "./calls.server";
import { resolveRange } from "./dates";
import { attemptCounts, callActivity } from "./order-call-events.server";
import { callerProvider } from "./calling-providers.server";
import { CANCEL_REASONS } from "./order-actions.server";
import { shipRuleOf } from "./ship-rule";
import { storePath } from "./store-code";
import { callReport, NO_ANSWER, WRONG_NUMBER } from "./wai-calls.server";

const istToday = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);

export function providerFor(storeId: number) {
  try { return callerProvider(storeId); } catch { return null; }
}

export function callTabOf(sp: URLSearchParams) {
  return [...CALL_TABS, "team"].includes(sp.get("tab") as CallTab) ? (sp.get("tab") as CallTab | "team") : "to_call";
}

/** Everything the Orders mode shows for one store. `me` = the caller's team member id (null = owner / manager). */
export async function ordersPayload(store: Store, me: number | null, manager: boolean, sp: URLSearchParams, rangeFloor?: string) {
  const tab = callTabOf(sp);
  const query = (sp.get("q") ?? "").trim().slice(0, 100);
  if (!sp.get("range")) sp.set("range", "today");
  const range = resolveRange(sp, rangeFloor ?? store.createdAt.toISOString().slice(0, 10));
  // Owner / manager can look at one caller's board (their list and numbers)
  const caller = manager ? Number(sp.get("caller")) || null : null;
  const board = await callBoard(store, caller ?? me, tab === "team" ? "to_call" : tab, range.since, range.until, query, tab === "team" ? 1 : Number(sp.get("page") ?? 1));
  const showSkips = manager && sp.get("activity") === "skips";
  const activity = await callActivity(store.id, manager ? caller : me, range.since, range.until, showSkips, board.orders.map((o) => o.id));
  const attempts = await attemptCounts(store.id, board.orders.map((o) => o.id));
  const providerLabel = providerFor(store.id)?.label ?? null;
  const member = Number(sp.get("member")) || null;
  const rule = shipRuleOf(store);
  return {
    base: storePath(store.id), tab, me, manager, caller, rule, range, query, activity: manager ? activity : { ...activity, warnings: 0 }, showSkips, providerLabel,
    board: tab === "team" ? { ...board, orders: [] } : {
      ...board,
      orders: board.orders.map((o) => ({ ...o, attempts: attempts[o.id] ?? 0, storeName: null as string | null, storeProvider: providerLabel })),
    },
    teammate: manager && tab === "team" && member && board.team.some((t) => t.id === member)
      ? { id: member, orders: await teammateOrders(store, member, me != null && member !== me) } : null,
    reasons: [...[...CANCEL_REASONS].filter((r) => r !== "Duplicate order" && r !== "Other"), WRONG_NUMBER, "Other"],
    noAnswer: Object.entries(NO_ANSWER).map(([key, label]) => ({ key, label })),
    report: await callReport(store, range.until || istToday(), manager ? caller : me).catch(() => null),
  };
}

export type OrdersPayload = Awaited<ReturnType<typeof ordersPayload>>;
