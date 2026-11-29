// One-off (delete after it has run): what Delhivery's tracking API says for shipments stuck in "Ready for pickup"
// for more than 12 hours, to see how shipments cancelled on the Delhivery portal show up. Logs AWB + statuses only.
import { and, eq, isNotNull, lt, sql } from "drizzle-orm";
import { courierAccounts, db, orders } from "~/db.server";

const TAG = "[pickup-probe]";
const BASE = () => (process.env.DELHIVERY_BASE_URL || "https://track.delhivery.com").replace(/\/+$/, "");

let ran = false;
export async function probePickup() {
  if (ran) return;
  ran = true;
  try {
    const stuck = await db.select({ id: orders.id, storeId: orders.storeId, awb: orders.awb, acc: orders.courierAccountId, raw: orders.shipStatusRaw, checked: orders.shipCheckedAt, booked: orders.shipBookAt, status: orders.status })
      .from(orders).where(and(eq(orders.courier, "delhivery"), eq(orders.shipStatus, "pickup_pending"), isNotNull(orders.awb),
        lt(orders.shipStatusAt, new Date(Date.now() - 12 * 3600_000)), sql`${orders.createdAt} > now() - interval '30 days'`));
    const byStore = new Map<number, number>();
    for (const o of stuck) byStore.set(o.storeId, (byStore.get(o.storeId) ?? 0) + 1);
    console.log(`${TAG} stuck >12h: ${stuck.length} ${JSON.stringify(Object.fromEntries(byStore))}`);
    const accs = await db.select().from(courierAccounts).where(eq(courierAccounts.courier, "delhivery"));
    const statusTally = new Map<string, number>();
    let shown = 0;
    for (const [storeId] of byStore) {
      const mine = stuck.filter((o) => o.storeId === storeId);
      for (const acc of accs.filter((a) => a.storeId === storeId)) {
        const token = (acc.creds as { token?: string }).token;
        if (!token) continue;
        const list = mine.filter((o) => !o.acc || o.acc === acc.id).slice(0, 50);
        if (!list.length) continue;
        const r = await fetch(`${BASE()}/api/v1/packages/json/?waybill=${encodeURIComponent(list.map((o) => o.awb).join(","))}`, { headers: { Authorization: `Token ${token}`, Accept: "application/json" }, signal: AbortSignal.timeout(20_000) });
        const body = (await r.json().catch(() => ({}))) as { ShipmentData?: { Shipment?: { AWB?: string; Status?: Record<string, string>; Scans?: { ScanDetail?: Record<string, string> }[] } }[] };
        const got = body.ShipmentData ?? [];
        console.log(`${TAG} store ${storeId} account ${acc.id}: asked ${list.length}, http ${r.status}, answered ${got.length}`);
        for (const d of got) {
          const sh = d.Shipment ?? {};
          const st = sh.Status ?? {};
          const last = (sh.Scans ?? []).map((x) => x.ScanDetail ?? {}).at(-1) ?? {};
          const key = `${st.StatusType ?? "-"} | ${st.Status ?? "-"} | ${(st.Instructions ?? "").slice(0, 60)}`;
          statusTally.set(key, (statusTally.get(key) ?? 0) + 1);
          if (shown < 25) {
            shown++;
            const o = list.find((x) => x.awb === sh.AWB);
            console.log(`${TAG} ${sh.AWB} order=${o?.status} ours="${o?.raw}" checked=${o?.checked?.toISOString()} | delhivery: ${JSON.stringify({ type: st.StatusType, status: st.Status, instr: st.Instructions, at: st.StatusDateTime, lastScan: { type: last.ScanType, scan: last.Scan, instr: last.Instructions, at: last.ScanDateTime }, scans: (sh.Scans ?? []).length })}`);
          }
        }
      }
    }
    for (const [k, n] of [...statusTally.entries()].sort((a, b) => b[1] - a[1])) console.log(`${TAG} tally ${n} × ${k}`);
  } catch (e) {
    console.error(TAG, e instanceof Error ? e.message : e);
  }
}
