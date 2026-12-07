// How many days a parcel takes after shipping, by where it goes (dispatch from UP / Delhi). Used by Wai and by
// future-delivery orders (they ship this many days, plus one, before the date the customer wants).
const FAR = new Set(["JK", "LA", "AS", "AR", "MN", "ML", "MZ", "NL", "TR", "SK", "AN", "LD"]);
const NEAR = new Set(["UP", "DL"]);
const STATE_CODE: Record<string, string> = {
  "uttar pradesh": "UP", delhi: "DL", "new delhi": "DL", "jammu and kashmir": "JK", "jammu & kashmir": "JK", ladakh: "LA", assam: "AS",
  "arunachal pradesh": "AR", manipur: "MN", meghalaya: "ML", mizoram: "MZ", nagaland: "NL", tripura: "TR", sikkim: "SK",
  "andaman and nicobar islands": "AN", lakshadweep: "LD",
};
export function deliveryWindow(c: { state?: string | null; pincode?: string | null }) {
  const raw = String(c.state ?? "").trim();
  let st = raw.length <= 3 ? raw.toUpperCase() : STATE_CODE[raw.toLowerCase()] ?? "";
  const pin = String(c.pincode ?? "");
  if (!st && /^\d{6}$/.test(pin)) st = /^11/.test(pin) ? "DL" : /^(2[0-35-8]|24[0-7]|26[0-2])/.test(pin) ? "UP" : /^1[89]/.test(pin) ? "JK" : /^7[89]/.test(pin) ? "AS" : "";
  const [min, max] = NEAR.has(st) ? [3, 5] : FAR.has(st) ? [8, 10] : [5, 8];
  return { min, max, text: `${min}–${max} days after it ships` };
}


/** The day a future-delivery order should ship (IST date): the wanted date minus the longest delivery time plus one day. */
export function shipDayFor(deliverOn: string, c: { state?: string | null; pincode?: string | null }) {
  const d = new Date(`${deliverOn}T00:00:00+05:30`);
  d.setUTCDate(d.getUTCDate() - (deliveryWindow(c).max + 1));
  return new Date(d.getTime() + 5.5 * 3600_000).toISOString().slice(0, 10);
}
