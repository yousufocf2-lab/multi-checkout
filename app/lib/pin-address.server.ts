// A WhatsApp location pin → a delivery address the way couriers like it:
//   address  "House No. 12, Gali No. 3, Katiya Tola, Ward 5"   (house the customer gave + road + locality)
//   landmark "Near Jama Masjid"                                   (nearest named place, if any)
//   city / state / pincode from the map
// OpenStreetMap's Nominatim (free; at most one lookup a second, so lookups queue up here).
import { stateCodeFromName } from "./states";

type Nom = {
  name?: string; display_name?: string; category?: string; type?: string;
  address?: Record<string, string>;
};

let last = 0;
async function nominatim(lat: number, lng: number): Promise<Nom | null> {
  const wait = Math.max(0, last + 1100 - Date.now());
  last = Date.now() + wait;
  if (wait) await new Promise((r) => setTimeout(r, wait));
  const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&addressdetails=1&namedetails=0&zoom=18&lat=${lat}&lon=${lng}`;
  const res = await fetch(url, { headers: { "User-Agent": "Growpefy/1.0 (orders@growpefy.com)", "Accept-Language": "en" }, signal: AbortSignal.timeout(12_000) }).catch(() => null);
  if (!res?.ok) return null;
  return (await res.json().catch(() => null)) as Nom | null;
}

const clean = (v: string | undefined) => String(v ?? "").replace(/\s+/g, " ").trim();
const uniq = (parts: string[]) => {
  const out: string[] = [];
  for (const p of parts.map(clean).filter(Boolean)) if (!out.some((o) => o.toLowerCase() === p.toLowerCase() || o.toLowerCase().includes(p.toLowerCase()))) out.push(p);
  return out;
};

export type PinAddress = { address: string; landmark: string; city: string; state: string; pincode: string; map: string; full: string };

/** Address from a location pin (and the house number / gali the customer typed, if any). null if the map has nothing. */
export async function addressFromPin(lat: number, lng: number, house = ""): Promise<PinAddress | null> {
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  const j = await nominatim(lat, lng);
  const a = j?.address;
  if (!a) return null;
  const road = a.road ?? a.pedestrian ?? a.footway ?? a.residential ?? "";
  const locality = a.neighbourhood ?? a.quarter ?? a.suburb ?? a.hamlet ?? a.village ?? a.city_district ?? "";
  const area = a.suburb && a.suburb !== locality ? a.suburb : a.village && a.village !== locality ? a.village : "";
  const house0 = clean(house) || (a.house_number ? `House No. ${a.house_number}` : "");
  const address = uniq([house0, a.building ?? "", road, locality, area]).join(", ").slice(0, 200);
  // A named place right at the pin (shop, school, temple…) makes a good landmark
  const named = j?.name && j.category && !["highway", "boundary", "place", "landuse"].includes(j.category) && !address.toLowerCase().includes(j.name.toLowerCase()) ? j.name : "";
  const landmark = named ? `Near ${clean(named)}`.slice(0, 120) : "";
  const city = clean(a.city ?? a.town ?? a.state_district ?? a.county ?? a.village ?? "").replace(/ District$/i, "");
  const stateName = clean(a.state);
  const pincode = /^[1-9]\d{5}$/.test(clean(a.postcode).replace(/\s/g, "")) ? clean(a.postcode).replace(/\s/g, "") : "";
  const map = `https://maps.google.com/?q=${lat.toFixed(6)},${lng.toFixed(6)}`;
  return {
    address, landmark, city, state: stateCodeFromName(stateName) ?? stateName, pincode, map,
    full: uniq([address, landmark, city, stateName, pincode]).join(", "),
  };
}

/** "📍 Location 26.123,79.456 …" in a chat message → the pin. */
export function pinFromText(text: string): { lat: number; lng: number } | null {
  const m = /(-?\d{1,2}\.\d{3,})\s*,\s*(-?\d{1,3}\.\d{3,})/.exec(text);
  return m ? { lat: Number(m[1]), lng: Number(m[2]) } : null;
}
