// Product photos and videos that Wai sends on WhatsApp when a customer asks ("packing video bhejo", "chalta hua
// dikhao", "SIM kaise lagti hai"). Each item has a type; custom items carry their own name and "when to send" line.
// Shared by the product page (client) and the WhatsApp AI (server).

export type WaMediaKind = "video" | "photo";
export type WaMediaItem = { slot: string; kind: WaMediaKind; url: string; label?: string; when?: string };

/** Fixed slots per product. Custom items use slot "custom". */
export const WA_SLOTS: { slot: string; kind: WaMediaKind; label: string; when: string }[] = [
  { slot: "packing", kind: "video", label: "Packing video", when: "Packing kaisi hai, box mein kya aata hai, unboxing" },
  { slot: "demo", kind: "video", label: "Product working (demo)", when: "Chalta hua dikhao, features dikhao, kaisa chalta hai" },
  { slot: "sim", kind: "video", label: "Tutorial: SIM setup", when: "SIM kaise lagaye, calling kaise hogi, 5G/4G kaise chalega" },
  { slot: "connect", kind: "video", label: "Tutorial: connect to phone", when: "Phone se kaise connect karein, app, Bluetooth pairing" },
  { slot: "wrist", kind: "video", label: "Worn on the wrist", when: "Haath par kaisi lagti hai, size kitna bada hai" },
  { slot: "charging", kind: "video", label: "Charging", when: "Charge kaise hoti hai, charger kaisa hai" },
  { slot: "front", kind: "photo", label: "Front", when: "Photo dikhao, product kaisa dikhta hai" },
  { slot: "side", kind: "photo", label: "Side / back", when: "Side ya peeche se kaisi hai" },
  { slot: "wrist_photo", kind: "photo", label: "On the wrist", when: "Haath par pehni hui photo" },
  { slot: "camera", kind: "photo", label: "Camera close-up", when: "Camera dikhao, camera kahan hai, camera kaisa hai" },
  { slot: "sim_photo", kind: "photo", label: "SIM slot close-up", when: "SIM kahan daalte hain, SIM slot dikhao" },
  { slot: "box", kind: "photo", label: "What's in the box (open box)", when: "Box mein kya-kya milta hai, khula box dikhao" },
  { slot: "box_packed", kind: "photo", label: "Packed box", when: "Box kaisa dikhta hai, packing ka dabba, parcel kaisa aayega" },
  { slot: "colours", kind: "photo", label: "Colours", when: "Kaun-kaun se colour hain" },
  { slot: "size", kind: "photo", label: "Size comparison", when: "Size ka andaaza, kitni badi hai" },
  { slot: "faces", kind: "photo", label: "Watch faces / screens", when: "Screen, watch faces, display kaisa hai" },
  { slot: "charger", kind: "photo", label: "Charger and cable", when: "Charger, cable kaisa hai" },
];

export const WA_VIDEO_MAX = 16 * 1024 * 1024; // WhatsApp's video limit
export const WA_PHOTO_MAX = 5 * 1024 * 1024; // WhatsApp's image limit

/** Clean what the product form sent: only http(s) links, known slots (or custom with a name), max 40 items. */
export function readWaMedia(raw: string): WaMediaItem[] {
  let list: unknown = [];
  try { list = JSON.parse(raw || "[]"); } catch { list = []; }
  if (!Array.isArray(list)) return [];
  const slots = new Set(WA_SLOTS.map((s) => s.slot));
  return list.slice(0, 40).flatMap((m): WaMediaItem[] => {
    const url = typeof m?.url === "string" && /^https?:\/\//.test(m.url.trim()) ? m.url.trim() : "";
    const kind: WaMediaKind | null = m?.kind === "video" || m?.kind === "photo" ? m.kind : null;
    const slot = typeof m?.slot === "string" ? m.slot : "";
    if (!url || !kind || !(slots.has(slot) || slot === "custom")) return [];
    const label = typeof m?.label === "string" ? m.label.trim().slice(0, 60) : "";
    const when = typeof m?.when === "string" ? m.when.trim().slice(0, 200) : "";
    if (slot === "custom" && !label) return [];
    return [{ slot, kind, url, ...(label ? { label } : {}), ...(when ? { when } : {}) }];
  });
}
