// One-off (read only): what Delhivery's tracking, shipping cost and TAT APIs return, for building costs and the tracking page.
import { and, eq } from "drizzle-orm";
import { courierAccounts, db, orders, storeLocations, stores } from "~/db.server";

let done = false;
export async function probeDelhivery() {
  if (done) return; done = true;
  const T = "[probe-dl]";
  try {
    const [acc] = await db.select().from(courierAccounts).where(and(eq(courierAccounts.storeId, 8), eq(courierAccounts.courier, "delhivery"), eq(courierAccounts.status, "connected"))).limit(1);
    const token = acc?.creds.token;
    if (!token) { console.log(T, "no token"); return; }
    const h = { Authorization: `Token ${token}`, Accept: "application/json" };
    const [st] = await db.select({ b: stores.business }).from(stores).where(eq(stores.id, 8));
    const locs = await db.select({ a: storeLocations.address, d: storeLocations.isDefault }).from(storeLocations).where(eq(storeLocations.storeId, 8));
    console.log(T, "business pin", st?.b?.address?.pincode, "locations", JSON.stringify(locs.map((l) => [l.a.pincode, l.a.city, l.d])));
    const awb = "45596510089633";
    const [o] = await db.select({ pin: orders.customer, status: orders.shipStatus }).from(orders).where(eq(orders.awb, awb)).limit(1);
    const r = await fetch(`https://track.delhivery.com/api/v1/packages/json/?waybill=${awb}`, { headers: h });
    const j = await r.json() as { ShipmentData?: { Shipment?: Record<string, unknown> }[] };
    const sh = j.ShipmentData?.[0]?.Shipment ?? {};
    const safe: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(sh)) {
      if (["Consignee", "Scans"].includes(k)) continue;
      safe[k] = typeof v === "object" ? JSON.stringify(v)?.slice(0, 200) : v;
    }
    console.log(T, "shipment keys", JSON.stringify(safe).slice(0, 2500));
    const scans = (sh.Scans as { ScanDetail: Record<string, unknown> }[] | undefined) ?? [];
    console.log(T, "scans", scans.length, JSON.stringify(scans.slice(0, 3).map((s) => s.ScanDetail)).slice(0, 1500));
    console.log(T, "last scans", JSON.stringify(scans.slice(-2).map((s) => s.ScanDetail)).slice(0, 1000));
    const cons = sh.Consignee as Record<string, unknown> | undefined;
    console.log(T, "consignee keys", cons ? Object.keys(cons).join(",") : "-", "pin", cons?.PinCode, "order pin", (o?.pin as { pincode?: string } | undefined)?.pincode, o?.status);
    const dpin = String(cons?.PinCode ?? (o?.pin as { pincode?: string } | undefined)?.pincode ?? "110001");
    const opin = String(st?.b?.address?.pincode ?? locs[0]?.a.pincode ?? "226001");
    for (const ss of ["Delivered", "RTO"]) {
      for (const pt of ["COD", "Pre-paid"]) {
        const u = `https://track.delhivery.com/api/kinko/v1/invoice/charges/.json?md=S&ss=${ss}&d_pin=${dpin}&o_pin=${opin}&cgm=500&pt=${pt}`;
        const c = await fetch(u, { headers: h });
        console.log(T, "charges", ss, pt, c.status, (await c.text()).slice(0, 1200));
      }
    }
    const t = await fetch(`https://track.delhivery.com/api/dc/expected_tat?origin_pin=${opin}&destination_pin=${dpin}&mot=S&pdt=B2C`, { headers: h });
    console.log(T, "tat", t.status, (await t.text()).slice(0, 600));
  } catch (e) { console.error(T, e instanceof Error ? e.message : e); }
}
