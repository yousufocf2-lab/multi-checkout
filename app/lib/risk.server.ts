// Delivery risk from every store's shipments on Growpefy (like GoKwik's network):
import { stateName } from "./states";
//   • customer – the same mobile number's returns across all stores (no store names are shown)
//   • area – how a courier does on a pincode and on its delivery centre (hub), network-wide
// Nothing is blocked automatically: stores see the flag and decide.
import { and, eq, gt, inArray, isNotNull, sql } from "drizzle-orm";
import { courierAccounts, db, orders } from "~/db.server";
import type { ShipStatus } from "./rto-shield";

type Stat = { d: number; r: number };
export type Level = "high" | "medium";
export type CustomerRisk = { level: Level; delivered: number; rto: number; stores: number };
export type AreaRisk = { level: Level; courier: string; delivered: number; rto: number; where: string };

const RTO: ShipStatus[] = ["rto", "rto_transit", "returned"];
const FINAL: ShipStatus[] = ["delivered", ...RTO];
const PHONE10 = sql`right(regexp_replace(${orders.customer}->>'phone', '\\D', '', 'g'), 10)`;
const courierKey = (c: string | null | undefined) => String(c ?? "").toLowerCase().split(/[\s_-]/)[0];

let net: { at: number; pin: Map<string, Stat & { hub: string | null; hubN: number }>; hub: Map<string, Stat> } | null = null;
let loading: Promise<void> | null = null;

/** Network stats by courier + pincode and courier + hub, last 180 days (refreshed every 6 hours). */
async function network() {
  if (net && Date.now() - net.at < 6 * 3600_000) return net;
  if (!loading) loading = (async () => {
    const rows = await db.select({
      c: sql<string>`lower(split_part(${orders.courier}, ' ', 1))`, pin: sql<string>`${orders.customer}->>'pincode'`, hub: orders.hub,
      d: sql<number>`count(*) filter (where ${orders.shipStatus} = 'delivered')::int`,
      r: sql<number>`count(*) filter (where ${orders.shipStatus} in ('rto', 'rto_transit', 'returned'))::int`,
    }).from(orders).where(and(isNotNull(orders.awb), gt(orders.createdAt, new Date(Date.now() - 180 * 86400_000)), inArray(orders.shipStatus, FINAL)))
      .groupBy(sql`1`, sql`2`, orders.hub);
    const pin = new Map<string, Stat & { hub: string | null; hubN: number }>(), hub = new Map<string, Stat>();
    for (const x of rows) {
      const k = `${x.c}:${x.pin}`;
      const p = pin.get(k) ?? { d: 0, r: 0, hub: null, hubN: 0 };
      p.d += x.d; p.r += x.r;
      if (x.hub && x.d + x.r > p.hubN) { p.hub = x.hub; p.hubN = x.d + x.r; }
      pin.set(k, p);
      if (x.hub) { const h = hub.get(`${x.c}:${x.hub}`) ?? { d: 0, r: 0 }; h.d += x.d; h.r += x.r; hub.set(`${x.c}:${x.hub}`, h); }
    }
    net = { at: Date.now(), pin, hub };
  })().finally(() => { loading = null; });
  await loading;
  return net!;
}

/** Every Growpefy store's results by city and by state, per courier (180 days, cached 6 hours). */
let places: { at: number; city: Map<string, Stat>; state: Map<string, Stat> } | null = null;
async function networkPlaces() {
  if (places && Date.now() - places.at < 6 * 3600_000) return places;
  const rows = await db.select({
    c: sql<string>`lower(split_part(${orders.courier}, ' ', 1))`, city: sql<string>`lower(trim(${orders.customer}->>'city'))`, state: sql<string>`${orders.customer}->>'state'`,
    d: sql<number>`count(*) filter (where ${orders.shipStatus} = 'delivered')::int`,
    r: sql<number>`count(*) filter (where ${orders.shipStatus} in ('rto', 'rto_transit', 'returned'))::int`,
  }).from(orders).where(and(isNotNull(orders.awb), gt(orders.createdAt, new Date(Date.now() - 180 * 86400_000)), inArray(orders.shipStatus, FINAL)))
    .groupBy(sql`1`, sql`2`, sql`3`);
  const city = new Map<string, Stat>(), state = new Map<string, Stat>();
  for (const x of rows) {
    const add = (m: Map<string, Stat>, k: string) => { const s = m.get(k) ?? { d: 0, r: 0 }; s.d += x.d; s.r += x.r; m.set(k, s); };
    if (x.city) add(city, `${x.c}:${x.city}`);
    if (x.state) add(state, `${x.c}:${x.state}`);
  }
  places = { at: Date.now(), city, state };
  return places;
}

function areaLevel(s: Stat, min: number): Level | null {
  const n = s.d + s.r;
  if (n < min) return null;
  const rate = s.d / n;
  return rate < 0.4 ? "high" : rate < 0.55 ? "medium" : null;
}

function customerLevel(s: Stat): Level | null {
  const n = s.d + s.r;
  if (s.r >= 3 && s.r / n >= 0.6) return "high";
  if (s.r >= 2 && s.r / n >= 0.5) return "medium";
  return null;
}

/** Risk flags for a list of orders: by mobile number and by pincode with the store's courier. */
export async function riskFor(storeId: number, list: { id: string; phone: string; pin: string; courier?: string | null }[]) {
  const out = new Map<string, { customer?: CustomerRisk; area?: AreaRisk }>();
  if (!list.length) return out;
  const phones = [...new Set(list.map((o) => o.phone.replace(/\D/g, "").slice(-10)).filter((p) => p.length === 10))];
  const [cust, n, acc] = await Promise.all([
    phones.length ? db.select({ p: sql<string>`${PHONE10}`, d: sql<number>`count(*) filter (where ${orders.shipStatus} = 'delivered')::int`,
      r: sql<number>`count(*) filter (where ${orders.shipStatus} in ('rto', 'rto_transit', 'returned'))::int`, s: sql<number>`count(distinct ${orders.storeId})::int` })
      .from(orders).where(and(sql`${PHONE10} in (${sql.join(phones.map((p) => sql`${p}`), sql`, `)})`, isNotNull(orders.awb))).groupBy(sql`1`) : [],
    network(),
    db.select({ c: courierAccounts.courier }).from(courierAccounts).where(and(eq(courierAccounts.storeId, storeId), eq(courierAccounts.status, "connected"))).orderBy(courierAccounts.priority).limit(1),
  ]);
  const byPhone = new Map(cust.map((c) => [c.p, c]));
  const defCourier = courierKey(acc[0]?.c);
  for (const o of list) {
    const flags: { customer?: CustomerRisk; area?: AreaRisk } = {};
    const c = byPhone.get(o.phone.replace(/\D/g, "").slice(-10));
    const cl = c ? customerLevel(c) : null;
    if (c && cl) flags.customer = { level: cl, delivered: c.d, rto: c.r, stores: c.s };
    const courier = courierKey(o.courier) || defCourier;
    if (courier && /^\d{6}$/.test(o.pin)) {
      const p = n.pin.get(`${courier}:${o.pin}`);
      const pl = p ? areaLevel(p, 10) : null;
      const h = p?.hub ? n.hub.get(`${courier}:${p.hub}`) : undefined;
      const hl = h ? areaLevel(h, 40) : null;
      const name = courier.replace(/^./, (x) => x.toUpperCase());
      if (pl && p) flags.area = { level: pl, courier: name, delivered: p.d, rto: p.r, where: `pincode ${o.pin}` };
      else if (hl && h) flags.area = { level: hl, courier: name, delivered: h.d, rto: h.r, where: `${p!.hub!.split("_")[0]} delivery centre` };
    }
    if (flags.customer || flags.area) out.set(o.id, flags);
  }
  return out;
}

/** Report card for the store's own shipments (last 90 days) by delivery centre and by pincode, with the network rate. */
export async function reportCard(storeId: number) {
  const since = new Date(Date.now() - 90 * 86400_000);
  const base = and(eq(orders.storeId, storeId), isNotNull(orders.awb), gt(orders.createdAt, since), inArray(orders.shipStatus, FINAL));
  const cols = {
    c: sql<string>`lower(split_part(${orders.courier}, ' ', 1))`,
    d: sql<number>`count(*) filter (where ${orders.shipStatus} = 'delivered')::int`,
    r: sql<number>`count(*) filter (where ${orders.shipStatus} in ('rto', 'rto_transit', 'returned'))::int`,
    days: sql<number | null>`round(avg(extract(epoch from (${orders.deliveredAt} - ${orders.shippedAt})) / 86400) filter (where ${orders.shipStatus} = 'delivered' and ${orders.deliveredAt} is not null and ${orders.shippedAt} is not null)::numeric, 1)::float`,
  };
  const [hubs, pins, n, cities, states, np] = await Promise.all([
    // City / state: the most common one among the shipments there
    db.select({ ...cols, k: orders.hub, city: sql<string>`mode() within group (order by initcap(trim(${orders.customer}->>'city')))`, state: sql<string>`mode() within group (order by ${orders.customer}->>'state')` })
      .from(orders).where(and(base, isNotNull(orders.hub))).groupBy(sql`1`, orders.hub),
    db.select({ ...cols, k: sql<string>`${orders.customer}->>'pincode'`, city: sql<string>`mode() within group (order by initcap(trim(${orders.customer}->>'city')))`, state: sql<string>`mode() within group (order by ${orders.customer}->>'state')` })
      .from(orders).where(base).groupBy(sql`1`, sql`${orders.customer}->>'pincode'`),
    network(),
    db.select({ ...cols, k: sql<string>`mode() within group (order by initcap(trim(${orders.customer}->>'city')))`, n: sql<string>`lower(trim(${orders.customer}->>'city'))`, state: sql<string>`mode() within group (order by ${orders.customer}->>'state')` })
      .from(orders).where(base).groupBy(sql`1`, sql`lower(trim(${orders.customer}->>'city'))`),
    db.select({ ...cols, k: sql<string>`${orders.customer}->>'state'` }).from(orders).where(base).groupBy(sql`1`, sql`${orders.customer}->>'state'`),
    networkPlaces(),
  ]);
  const row = (x: { c: string; k: string; d: number; r: number; days: number | null; city?: string | null; state?: string | null }, netStat?: Stat) => {
    const total = x.d + x.r;
    const nt = netStat ? netStat.d + netStat.r : 0;
    return {
      courier: x.c.replace(/^./, (m) => m.toUpperCase()), key: x.k, city: x.city || null, state: x.state ? (x.state.length <= 3 ? stateName(x.state) || x.state : x.state) : null, total, delivered: x.d, rto: x.r,
      rate: total ? Math.round((x.d / total) * 100) : 0, days: x.days, netTotal: nt, netRate: nt ? Math.round((netStat!.d / nt) * 100) : null,
      flag: netStat ? areaLevel(netStat, 20) : null,
    };
  };
  // Best delivery first (the page can sort any column); the busiest places when it's a tie
  const sort = <T extends { rate: number; total: number }>(a: T[]) => a.sort((x, y) => y.rate - x.rate || y.total - x.total);
  return {
    hubs: sort(hubs.filter((h) => h.k).map((h) => row({ ...h, k: h.k! }, n.hub.get(`${h.c}:${h.k}`)))).slice(0, 500),
    pins: sort(pins.filter((p) => p.k).map((p) => row(p, n.pin.get(`${p.c}:${p.k}`)))).slice(0, 500),
    cities: sort(cities.filter((c) => c.k && c.n).map((c) => row({ ...c, city: null }, np.city.get(`${c.c}:${c.n}`)))).slice(0, 500),
    states: sort(states.filter((s) => s.k).map((s) => ({ ...row(s, np.state.get(`${s.c}:${s.k}`)), key: s.k.length <= 3 ? stateName(s.k) || s.k : s.k, state: null }))).slice(0, 500),
  };
}
