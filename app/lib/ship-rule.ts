// When a store's orders go to the courier on their own. Shared by the server (auto-ship) and the settings page.
import type { Order, Store } from "~/db/schema";

export type ShipRule = {
  mode: "off" | "all" | "confirmed"; // off = ship by hand from Orders; all = every order; confirmed = only confirmed orders
  by: "whatsapp" | "team" | "either"; // with "confirmed": who confirms (customer on WhatsApp, the calling team, or either)
  prepaidNow: boolean; // prepaid orders ship right away, without any confirmation
  at?: string | null; // "22:00": orders go to the courier once a day at this time (India time); empty = as soon as they're ready
  /** Shipping paused: nothing goes to the courier on its own. "YYYY-MM-DD" = starts again that day (India time); "manual" = until Resume. null = not paused. */
  pausedUntil?: string | null;
};

const istToday = (now = new Date()) => new Date(now.getTime() + 5.5 * 3600_000).toISOString().slice(0, 10);
/** Is shipping paused right now? (When the pause ends, every order that waited is booked on the next run.) */
export function shipPaused(rule: Pick<ShipRule, "pausedUntil">, now = new Date()) {
  const p = rule.pausedUntil;
  if (!p) return false;
  if (p === "manual") return true;
  return istToday(now) < p;
}

/** Is it the store's shipping time yet today? (no time set: always) */
export function shipTimeReached(rule: ShipRule, now = new Date()) {
  if (shipPaused(rule, now)) return false;
  if (!rule.at) return true;
  const ist = new Date(now.getTime() + 5.5 * 3600_000);
  const hm = `${String(ist.getUTCHours()).padStart(2, "0")}:${String(ist.getUTCMinutes()).padStart(2, "0")}`;
  return hm >= rule.at;
}

/** The store's rule; stores from before rules existed keep their old behaviour (WhatsApp confirmation if it was on). */
export function shipRuleOf(store: Pick<Store, "shipRule" | "autoShip" | "confirmEnabled" | "confirmWhatsapp" | "confirmWaCod">): ShipRule {
  if (store.shipRule) return store.shipRule;
  if (!store.autoShip) return { mode: "off", by: "whatsapp", prepaidNow: true };
  const wa = store.confirmEnabled && store.confirmWhatsapp && store.confirmWaCod;
  return { mode: wa ? "confirmed" : "all", by: "whatsapp", prepaidNow: true };
}

export function cleanShipRule(v: Partial<ShipRule>): ShipRule {
  return {
    mode: v.mode === "off" || v.mode === "confirmed" ? v.mode : "all",
    by: v.by === "team" || v.by === "either" ? v.by : "whatsapp",
    prepaidNow: Boolean(v.prepaidNow),
    at: typeof v.at === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(v.at) ? v.at : null,
    pausedUntil: v.pausedUntil === "manual" || (typeof v.pausedUntil === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v.pausedUntil)) ? v.pausedUntil : null,
  };
}

/** Is this order cleared to ship by the rule (ignoring the 10-minute wait)? */
export function ruleAllows(rule: ShipRule, o: Pick<Order, "paymentMethod" | "confirmStatus" | "callStatus">) {
  if (o.callStatus === "cancelled") return false; // cancelled on a call: never
  if (o.confirmStatus === "cancelled" && o.callStatus !== "confirmed") return false; // cancelled on WhatsApp, unless the team confirmed it on a call later
  if (rule.mode === "off") return false;
  if (rule.mode === "all") return true;
  if (o.paymentMethod === "prepaid" && rule.prepaidNow) return true;
  const wa = o.confirmStatus === "confirmed", team = o.callStatus === "confirmed";
  return rule.by === "whatsapp" ? wa : rule.by === "team" ? team : wa || team;
}

/** Does the calling team need to call this order? (Not when it ships without them.) */
export function needsCall(rule: ShipRule, o: Pick<Order, "paymentMethod" | "confirmStatus">) {
  if (o.confirmStatus === "cancelled") return false;
  if (o.paymentMethod === "prepaid" && (rule.prepaidNow || rule.mode === "all")) return false;
  if (rule.mode === "confirmed" && rule.by !== "team" && o.confirmStatus === "confirmed") return false; // WhatsApp already confirmed it
  return true;
}
