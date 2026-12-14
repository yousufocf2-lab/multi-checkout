// Delhivery: token check and shipment tracking. Token = Delhivery One → Settings → API Setup.
import type { ShipStatus } from "../rto-shield";
import { istDate, type TrackResult } from "./common.server";

const BASE = () => (process.env.DELHIVERY_BASE_URL || "https://track.delhivery.com").replace(/\/+$/, "");
const headers = (token: string) => ({ Authorization: `Token ${token}`, Accept: "application/json" });

/** Checks the token with a cheap call (pincode serviceability). */
export async function testDelhiveryToken(token: string): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const res = await fetch(`${BASE()}/c/api/pin-codes/json/?filter_codes=110001`, { headers: headers(token), signal: AbortSignal.timeout(12_000) });
    if (res.status === 401 || res.status === 403) return { ok: false, error: "Delhivery didn't accept this token. Copy it again from Delhivery One → Settings → API Setup." };
    if (!res.ok) return { ok: false, error: `Delhivery returned an error (${res.status}). Try again in a minute.` };
    const body = (await res.json().catch(() => null)) as { delivery_codes?: unknown[] } | null;
    if (!body || !Array.isArray(body.delivery_codes)) return { ok: false, error: "Delhivery didn't accept this token. Check that it's the live token, not staging." };
    return { ok: true };
  } catch (e) {
    return { ok: false, error: `Couldn't reach Delhivery: ${e instanceof Error ? e.message : "network error"}` };
  }
}

/** A shipment cancelled on the Delhivery portal before pickup stays "UD · Not Picked", only its note says so. */
const SELLER_CANCEL = /\b(seller|client|shipper|vendor|merchant)\s+cancel|cancel+ed\s+by\s+(the\s+)?(seller|client|shipper|vendor|merchant)/i;
const NOT_PICKED = /manifest|not picked|pickup|ready to ship|^open$|^pending$/;
/** Delhivery cancels the AWB when its pickup boy didn't get the parcel (portal: "Cancelled"); the API only says this. */
const NOT_RECEIVED = /not received from (the )?(client|seller|shipper|vendor|merchant)/i;
const CANCEL_NOTE = (note: string) => SELLER_CANCEL.test(note) || NOT_RECEIVED.test(note);

/** Delhivery Status + StatusType (+ its note) → our status. null = no change (e.g. a reverse pickup in progress). */
export function mapDelhivery(status: string, type: string, note = ""): ShipStatus | null {
  const s = status.trim().toLowerCase();
  const t = type.trim().toUpperCase();
  if (t === "CN" || s.includes("cancel")) return "cancelled";
  if (NOT_PICKED.test(s) && CANCEL_NOTE(note)) return "cancelled";
  if (t === "DL") {
    if (s === "rto" || s.includes("rto")) return "rto";
    if (s === "dto" || s.includes("dto")) return "returned";
    return "delivered";
  }
  if (t === "RT") return "rto_transit";
  if (t === "PU") return null;
  if (s === "delivered") return "delivered";
  if (s.includes("rto")) return "rto_transit";
  if (t === "UD" && s === "dispatched") return "out_for_delivery";
  // Booked but the courier hasn't picked the parcel up yet
  if (/manifest|not picked|pickup|ready to ship|^open$/.test(s)) return "pickup_pending";
  return "in_transit"; // UD: in transit, pending, dispatched…
}

/** "Patna_Kankarbagh_D (Bihar)" → "Patna". Empty when it doesn't look like a place. */
/** Distance in km between two points. */
function km(a1: number, o1: number, a2: number, o2: number) {
  const r = (d: number) => (d * Math.PI) / 180;
  const x = Math.sin(r(a2 - a1) / 2) ** 2 + Math.cos(r(a1)) * Math.cos(r(a2)) * Math.sin(r(o2 - o1) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(x));
}

function hubCityOf(loc: string) {
  const c = loc.split(/[_(,]/)[0].replace(/\b(hub|dc|dpc|ipc|facility)\b/gi, "").trim();
  if (!/^[a-z][a-z .'-]{1,40}$/i.test(c)) return "";
  return c.toLowerCase().replace(/\b[a-z]/g, (m) => m.toUpperCase());
}

/** Tracks up to 50 AWBs in one call. */
export async function trackDelhivery(token: string, awbs: string[]): Promise<TrackResult[]> {
  const list = [...new Set(awbs.filter(Boolean))].slice(0, 50);
  if (!list.length) return [];
  const res = await fetch(`${BASE()}/api/v1/packages/json/?waybill=${encodeURIComponent(list.join(","))}`, { headers: headers(token), signal: AbortSignal.timeout(20_000) });
  if (res.status === 401 || res.status === 403) throw new Error("Delhivery token was rejected. Reconnect Delhivery.");
  if (!res.ok) throw new Error(`Delhivery tracking error ${res.status}`);
  type Scan = { ScanDetail?: { Scan?: string; ScanType?: string; Instructions?: string; ScanDateTime?: string; ScannedLocation?: string; StatusCode?: string; geo_location?: { lat?: number; long?: number } } };
  const body = (await res.json().catch(() => ({}))) as { ShipmentData?: { Shipment?: {
    AWB?: string; ExpectedDeliveryDate?: string | null; PromisedDeliveryDate?: string | null; RTOStartedDate?: string | null;
    Status?: { Status?: string; StatusType?: string; StatusDateTime?: string; Instructions?: string; StatusLocation?: string }; Scans?: Scan[];
  } }[] };
  return (body.ShipmentData ?? []).map((d) => {
    const sh = d.Shipment ?? {};
    const st = sh.Status ?? {};
    // Delhivery sends Indian time with no zone ("2026-12-13T18:56:10.123"): read it as IST, not as the server's UTC
    const at = istDate(st.StatusDateTime);
    // Cancelled on the portal before pickup: the note says so (on the status, or on the latest scan)
    const allScans = (sh.Scans ?? []).map((x) => x.ScanDetail ?? {});
    const note = st.Instructions || allScans.at(-1)?.Instructions || "";
    let status = mapDelhivery(st.Status ?? "", st.StatusType ?? "", note);
    // Scan history: "Dispatched" (UD) scans are trips out for delivery; a "Pending" scan after one is a failed attempt (NDR).
    // One day = one attempt: however many times it's dispatched in a day (handed to another boy, run sheet made again),
    // it counts once; dispatched again on a later day = the next attempt. Delhivery's scan times are Indian time.
    const scans = (sh.Scans ?? []).map((x) => x.ScanDetail ?? {}).filter((x) => x.Scan);
    let lastOfd = -1;
    const ofdDays = new Set<string>();
    scans.forEach((x, i) => { if ((x.ScanType ?? "").toUpperCase() === "UD" && /^dispatched$/i.test(x.Scan ?? "")) { ofdDays.add((x.ScanDateTime ?? "").slice(0, 10) || `scan${i}`); lastOfd = i; } });
    let attempts = ofdDays.size;
    let ndrReason: string | null = null;
    if (status === "in_transit" && attempts > 0 && lastOfd >= 0) {
      const after = scans.slice(lastOfd + 1).find((x) => (x.ScanType ?? "").toUpperCase() === "UD" && x.Instructions && !/dispatched|out for delivery/i.test(x.Instructions));
      if (after || /pending/i.test(st.Status ?? "")) { status = "ndr"; ndrReason = (after?.Instructions ?? st.Instructions ?? "").slice(0, 160) || null; }
    }
    if (status === "out_for_delivery" && attempts === 0) attempts = 1;
    const eddRaw = sh.ExpectedDeliveryDate || sh.PromisedDeliveryDate;
    const edd = istDate(eddRaw);
    // Reached the delivery centre, not yet out: Delhivery says "Pending" (or the scan says it reached the destination)
    const lastNote = scans.at(-1)?.Instructions ?? "";
    const atHub = status === "in_transit" && attempts === 0 && (/^pending$/i.test(st.Status ?? "") || /reached (at )?destination|received at (destination|delivery)/i.test(lastNote));
    const hubCity = atHub ? hubCityOf(st.StatusLocation ?? scans.at(-1)?.ScannedLocation ?? "") : null;
    // Delivery centre: where it was last sent out for delivery, or where it waits (Pending) at the destination
    const dc = [...scans].reverse().find((x) => (x.ScanType ?? "").toUpperCase() === "UD" && /^(dispatched|pending)$/i.test(x.Scan ?? ""));
    const hub = (dc?.ScannedLocation ?? "").split(" (")[0].trim().slice(0, 80) || null;
    // Latest failed attempt, and why it may be fake: marked where the rider left from (never reached the customer),
    // marked at night, or no trip out that day
    let ndr: TrackResult["ndr"] = null;
    if (status === "ndr") {
      const iNdr = scans.map((x, i) => [x, i] as const).reverse().find(([x, i]) => i > lastOfd && (x.ScanType ?? "").toUpperCase() === "UD" && /^pending$/i.test(x.Scan ?? ""))?.[1] ?? -1;
      const n = iNdr >= 0 ? scans[iNdr] : null;
      const trip = lastOfd >= 0 ? scans[lastOfd] : null;
      const flags: string[] = [];
      const hour = Number((n?.ScanDateTime ?? "").slice(11, 13));
      if (n?.ScanDateTime && (hour >= 20 || hour < 8)) flags.push("night");
      if (n && trip && n.ScanDateTime?.slice(0, 10) !== trip.ScanDateTime?.slice(0, 10)) flags.push("no_trip_that_day");
      const g1 = n?.geo_location, g2 = trip?.geo_location;
      if (g1?.lat && g1.long && g2?.lat && g2.long && km(g1.lat, g1.long, g2.lat, g2.long) < 0.3) flags.push("marked_at_hub");
      const ta = istDate(trip?.ScanDateTime), na = istDate(n?.ScanDateTime);
      if (ta && na && na.getTime() - ta.getTime() < 20 * 60_000) flags.push("too_quick");
      ndr = { code: n?.StatusCode ?? null, at: na, flags };
    }
    return {
      scanAt: istDate(scans.at(-1)?.ScanDateTime), hub, rtoStartedAt: istDate(sh.RTOStartedDate), ndr,
      awb: String(sh.AWB ?? ""), status, raw: [st.StatusType, st.Status, status === "cancelled" && CANCEL_NOTE(note) ? note : null].filter(Boolean).join(" · "),
      at: at && !isNaN(at.getTime()) ? at : null, attempts: scans.length ? attempts : undefined, ndrReason,
      edd: edd && !isNaN(edd.getTime()) ? edd : null, hubCity: atHub ? hubCity || "" : null,
    };
  }).filter((r) => r.awb);
}

/** NDR action: ask Delhivery to try delivering again (up to 50 AWBs per call). */
export async function delhiveryReattempt(token: string, awbs: string[]): Promise<{ ok: true; ref: string | null } | { ok: false; error: string }> {
  const list = [...new Set(awbs.filter(Boolean))].slice(0, 50);
  if (!list.length) return { ok: false, error: "No AWB" };
  try {
    const res = await fetch(`${BASE()}/api/p/update`, {
      method: "POST", headers: { ...headers(token), "Content-Type": "application/json" },
      body: JSON.stringify({ data: list.map((waybill) => ({ waybill, act: "RE-ATTEMPT" })) }), signal: AbortSignal.timeout(20_000),
    });
    const text = await res.text();
    let body: Record<string, unknown> = {};
    try { body = JSON.parse(text); } catch { /* not JSON */ }
    if (res.status === 401 || res.status === 403) return { ok: false, error: "Delhivery rejected the token." };
    if (!res.ok || body.error || body.success === false) return { ok: false, error: String(body.error ?? body.message ?? body.rmk ?? `Delhivery error ${res.status}: ${text.slice(0, 160)}`) };
    return { ok: true, ref: String(body.request_id ?? body.upl ?? body.UPL ?? "") || null };
  } catch (e) {
    return { ok: false, error: `Couldn't reach Delhivery: ${e instanceof Error ? e.message : "network error"}` };
  }
}

export type DelhiveryShipment = {
  order: string; name: string; phone: string; address: string; city: string; state: string; pin: string;
  cod: boolean; codAmount: number; total: number; products: string; quantity: number; weightGrams: number; email?: string;
};

/**
 * Creates one forward shipment in Delhivery (manifest). Delhivery assigns the AWB (waybill).
 * pickup = the pickup location (warehouse) name exactly as registered in Delhivery One.
 */
export async function createDelhiveryShipment(token: string, pickup: string, s: DelhiveryShipment): Promise<{ ok: true; awb: string } | { ok: false; error: string; unserviceable?: boolean }> {
  const data = {
    shipments: [{
      name: s.name.slice(0, 100), add: s.address.slice(0, 250), pin: s.pin, city: s.city, state: s.state, country: "India", phone: s.phone,
      order: s.order, payment_mode: s.cod ? "COD" : "Prepaid", cod_amount: s.cod ? s.codAmount.toFixed(2) : "0", total_amount: s.total.toFixed(2),
      products_desc: s.products.slice(0, 250), quantity: String(s.quantity), weight: String(Math.max(1, Math.round(s.weightGrams))),
      shipping_mode: "Surface", ...(s.email ? { email: s.email } : {}),
    }],
    pickup_location: { name: pickup },
  };
  try {
    const res = await fetch(`${BASE()}/api/cmu/create.json`, {
      method: "POST",
      headers: { ...headers(token), "Content-Type": "application/x-www-form-urlencoded" },
      body: `format=json&data=${encodeURIComponent(JSON.stringify(data))}`,
      signal: AbortSignal.timeout(25_000),
    });
    if (res.status === 401 || res.status === 403) return { ok: false, error: "Delhivery token was rejected. Reconnect Delhivery." };
    const body = (await res.json().catch(() => null)) as { success?: boolean; rmk?: string; packages?: { waybill?: string; status?: string; remarks?: string[] | string }[] } | null;
    const pkg = body?.packages?.[0];
    if (pkg?.waybill && String(pkg.status ?? "").toLowerCase() === "success") return { ok: true, awb: String(pkg.waybill) };
    const why = [pkg?.remarks, body?.rmk].flat().filter(Boolean).join(" ").slice(0, 300);
    // "Crashing while saving package due to exception '332602 is non serviceable pincode'…" → plain words
    const pin = /(\d{6})\s+is\s+non[-\s]?serviceable/i.exec(why)?.[1];
    if (pin) return { ok: false, error: `Delhivery doesn't deliver to pincode ${pin}${s.cod ? " for COD" : ""} from your pickup location (${pickup}).`, unserviceable: true };
    return { ok: false, error: why || `Delhivery couldn't create the shipment (${res.status}).` };
  } catch (e) {
    return { ok: false, error: `Couldn't reach Delhivery: ${e instanceof Error ? e.message : "network error"}` };
  }
}

/** Cancels a shipment that hasn't been picked up yet. */
export async function cancelDelhiveryShipment(token: string, awb: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch(`${BASE()}/api/p/edit`, {
      method: "POST", headers: { ...headers(token), "Content-Type": "application/json" },
      body: JSON.stringify({ waybill: awb, cancellation: "true" }), signal: AbortSignal.timeout(20_000),
    });
    const body = (await res.json().catch(() => null)) as { status?: boolean | string; remark?: string; error?: string } | null;
    if (res.ok && (body?.status === true || String(body?.status).toLowerCase() === "true")) return { ok: true };
    return { ok: false, error: String(body?.remark ?? body?.error ?? `Delhivery error ${res.status}`).slice(0, 200) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "network error" };
  }
}

/** New delivery name / phone / address for a booked shipment. Delhivery allows it until the parcel is picked up. */
export async function editDelhiveryAddress(token: string, awb: string, a: { name: string; phone: string; address: string }): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch(`${BASE()}/api/p/edit`, {
      method: "POST", headers: { ...headers(token), "Content-Type": "application/json" },
      body: JSON.stringify({ waybill: awb, name: a.name.slice(0, 60), phone: a.phone, add: a.address.slice(0, 250) }), signal: AbortSignal.timeout(20_000),
    });
    const body = (await res.json().catch(() => null)) as { status?: boolean | string; remark?: string; error?: string } | null;
    if (res.ok && (body?.status === true || String(body?.status).toLowerCase() === "true")) return { ok: true };
    return { ok: false, error: String(body?.remark ?? body?.error ?? `Delhivery error ${res.status}`).slice(0, 200) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "network error" };
  }
}

/** New cash-to-collect amount for a booked COD shipment (Delhivery's edit API; it accepts until the parcel is delivered). */
export async function editDelhiveryCod(token: string, awb: string, codRupees: number): Promise<{ ok: boolean; error?: string; raw?: string }> {
  try {
    const res = await fetch(`${BASE()}/api/p/edit`, {
      method: "POST", headers: { ...headers(token), "Content-Type": "application/json" },
      body: JSON.stringify({ waybill: awb, pt: "COD", cod: Math.round(codRupees * 100) / 100 }), signal: AbortSignal.timeout(20_000),
    });
    const raw = await res.text();
    let body: { status?: boolean | string; remark?: string; error?: string } | null = null;
    try { body = JSON.parse(raw); } catch { /* not json */ }
    if (res.ok && (body?.status === true || String(body?.status).toLowerCase() === "true")) return { ok: true, raw: raw.slice(0, 300) };
    return { ok: false, error: String(body?.remark ?? body?.error ?? `Delhivery error ${res.status}`).slice(0, 200), raw: raw.slice(0, 300) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "network error" };
  }
}

/** A booked COD shipment the customer has now paid online: Delhivery stops collecting cash (edit API, COD → Pre-paid; before delivery). */
export async function editDelhiveryPrepaid(token: string, awb: string): Promise<{ ok: boolean; error?: string; raw?: string }> {
  try {
    const res = await fetch(`${BASE()}/api/p/edit`, {
      method: "POST", headers: { ...headers(token), "Content-Type": "application/json" },
      body: JSON.stringify({ waybill: awb, pt: "Pre-paid", cod: 0 }), signal: AbortSignal.timeout(20_000),
    });
    const raw = await res.text();
    let body: { status?: boolean | string; remark?: string; error?: string } | null = null;
    try { body = JSON.parse(raw); } catch { /* not json */ }
    if (res.ok && (body?.status === true || String(body?.status).toLowerCase() === "true")) return { ok: true, raw: raw.slice(0, 300) };
    return { ok: false, error: String(body?.remark ?? body?.error ?? `Delhivery error ${res.status}`).slice(0, 200), raw: raw.slice(0, 300) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "network error" };
  }
}

export type PackingSlip = { awb: string; sortCode: string | null; destination: string | null; sellerName: string | null; sellerAddress: string | null; returnAddress: string | null; returnCity?: string | null; returnState?: string | null; returnPin?: string | null };

let loggedSlipKeys = false;
/** Label data Delhivery has for booked shipments (routing / sort code, hub). Up to 100 AWBs per call. */
export async function delhiveryPackingSlips(token: string, awbs: string[]): Promise<Map<string, PackingSlip>> {
  const out = new Map<string, PackingSlip>();
  const str = (v: unknown) => (v == null || v === "" ? null : String(v).trim() || null);
  for (let i = 0; i < awbs.length; i += 100) {
    const part = awbs.slice(i, i + 100);
    try {
      const res = await fetch(`${BASE()}/api/p/packing_slip?wbns=${encodeURIComponent(part.join(","))}`, { headers: headers(token), signal: AbortSignal.timeout(20_000) });
      const body = (await res.json().catch(() => null)) as { packages?: Record<string, unknown>[] } | null;
      if (!loggedSlipKeys && body?.packages?.[0]) {
        loggedSlipKeys = true;
        console.log("[labels] delhivery packing slip fields:", Object.keys(body.packages[0]).join(","));
      }
      for (const p of body?.packages ?? []) {
        const awb = str(p.wbn ?? p.waybill ?? p.awb);
        if (!awb) continue;
        out.set(awb, {
          awb,
          sortCode: str(p.sort_code ?? p.sortcode ?? p.sc),
          destination: str(p.destination ?? p.dest ?? p.destination_city),
          sellerName: str(p.snm ?? p.seller_name ?? p.cl),
          sellerAddress: str(p.sadd ?? p.seller_add ?? p.seller_address),
          returnAddress: str(p.radd ?? p.return_add ?? p.rto_add),
          returnCity: str(p.rcty ?? p.return_city),
          returnState: str(p.rst ?? p.return_state),
          returnPin: str(p.rpin ?? p.return_pin ?? p.rpcod),
        });
      }
      if (!res.ok) console.error("[labels] packing slip", res.status);
    } catch (e) {
      console.error("[labels] packing slip", e instanceof Error ? e.message : e);
    }
  }
  return out;
}

/** Shipping cost estimate (rupees incl. GST) from Delhivery's rate API. ss: Delivered (forward) or RTO (out + back). */
export async function delhiveryRate(token: string, q: { from: string; to: string; grams: number; cod: boolean; ss: "Delivered" | "RTO"; mode?: "S" | "E" }): Promise<{ ok: true; rupees: number } | { ok: false; error: string }> {
  const u = `${BASE()}/api/kinko/v1/invoice/charges/.json?md=${q.mode ?? "S"}&ss=${q.ss}&d_pin=${q.to}&o_pin=${q.from}&cgm=${Math.max(1, Math.round(q.grams))}&pt=${q.cod ? "COD" : "Pre-paid"}`;
  try {
    const res = await fetch(u, { headers: headers(token), signal: AbortSignal.timeout(20_000) });
    if (res.status === 401 || res.status === 403) return { ok: false, error: "Delhivery token was rejected" };
    if (res.status === 429) return { ok: false, error: "rate limit" };
    const body = (await res.json().catch(() => null)) as { total_amount?: number }[] | { error?: string } | null;
    const row = Array.isArray(body) ? body[0] : null;
    if (!row || typeof row.total_amount !== "number") return { ok: false, error: `No rate from Delhivery (${res.status})` };
    return { ok: true, rupees: row.total_amount };
  } catch (e) { return { ok: false, error: e instanceof Error ? e.message : "Delhivery rate failed" }; }
}

/** Days in transit after pickup (Delhivery's expected TAT for the lane). */
export async function delhiveryTat(token: string, from: string, to: string, mode: "S" | "E" = "S"): Promise<number | null> {
  try {
    const res = await fetch(`${BASE()}/api/dc/expected_tat?origin_pin=${from}&destination_pin=${to}&mot=${mode}&pdt=B2C`, { headers: headers(token), signal: AbortSignal.timeout(8_000) });
    const j = (await res.json().catch(() => null)) as { data?: { tat?: number } } | null;
    const t = Number(j?.data?.tat);
    return Number.isFinite(t) && t > 0 && t < 30 ? t : null;
  } catch { return null; }
}

export type ScanStep = { at: string | null; status: string; note: string; place: string; type: string };
/** Full scan history of one AWB, oldest first (tracking page). */
export async function delhiveryScans(token: string, awb: string): Promise<{ steps: ScanStep[]; edd: string | null; destination: string | null; origin: string | null } | null> {
  try {
    const res = await fetch(`${BASE()}/api/v1/packages/json/?waybill=${encodeURIComponent(awb)}`, { headers: headers(token), signal: AbortSignal.timeout(12_000) });
    if (!res.ok) return null;
    type S = { ScanDetail?: { Scan?: string; ScanType?: string; Instructions?: string; ScanDateTime?: string; ScannedLocation?: string } };
    const j = (await res.json().catch(() => null)) as { ShipmentData?: { Shipment?: { Scans?: S[]; ExpectedDeliveryDate?: string; PromisedDeliveryDate?: string; Destination?: string; Origin?: string } }[] } | null;
    const sh = j?.ShipmentData?.[0]?.Shipment;
    if (!sh) return null;
    const steps = (sh.Scans ?? []).map((x) => x.ScanDetail ?? {}).filter((x) => x.Scan).map((x) => ({
      at: istDate(x.ScanDateTime)?.toISOString() ?? null, status: x.Scan ?? "", note: x.Instructions ?? "", type: (x.ScanType ?? "").toUpperCase(),
      place: hubCityOf((x.ScannedLocation ?? "").split(" (")[0]) || (x.ScannedLocation ?? "").split(/[_(]/)[0].trim(),
    }));
    const edd = istDate(sh.ExpectedDeliveryDate || sh.PromisedDeliveryDate);
    return { steps, edd: edd?.toISOString() ?? null, destination: sh.Destination ?? null, origin: hubCityOf(sh.Origin ?? "") || null };
  } catch { return null; }
}
