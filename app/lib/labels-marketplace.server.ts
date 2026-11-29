// "Marketplace" shipping label: the plain horizontal 6×4 layout the big marketplaces print (customer address,
// return address, courier, destination / return code, 2D code, AWB barcode, product details). No logo, no price:
// a courier sees an ordinary marketplace parcel. Drawn in a 432 × 288 box (6 × 4 inch); the caller scales it.
import type { PackingSlip } from "./couriers/delhivery.server";
import type { LabelConfig } from "./label-config";
import type { LabelOrder } from "./labels.server";
import { INDIAN_STATES } from "./states";

export const MP_W = 432;
export const MP_H = 288;

export type MarketplaceStore = { id: number; name: string; pickupName: string | null; skus: Map<string, string>; courierName: string };

const stateName = (code: string) => INDIAN_STATES.find((s) => s.code === code)?.name ?? code;
const R = "Helvetica", B = "Helvetica-Bold";
// Helvetica (built into PDF readers) only has Latin letters: anything else is dropped rather than printed as boxes
const latin = (s: string) => s.split("\n").map((l) => l.replace(/[^\x20-\x7E\u00A0-\u00FF]/g, "").replace(/\s{2,}/g, " ").trim()).filter(Boolean).join("\n");

const COLORS = ["rose gold", "space grey", "space gray", "sky blue", "navy blue", "dark blue", "light blue", "dark green", "light green", "off white", "black", "white", "grey", "gray", "silver", "gold", "blue", "navy", "red", "maroon", "green", "olive", "teal", "pink", "purple", "violet", "lavender", "yellow", "orange", "brown", "beige", "cream", "peach", "wine", "mint", "copper", "bronze", "charcoal", "transparent"];
/** The colour part of a variant ("Black Strap / Medium" → "Black Strap"); "Multicolor" when there is none. */
export function colorOf(variantTitle: string | null | undefined) {
  const parts = String(variantTitle ?? "").split(/\s*[/|,]\s*/).map((p) => p.trim()).filter((p) => p && p.toLowerCase() !== "default" && p.toLowerCase() !== "default title");
  for (const p of parts) {
    const low = p.toLowerCase();
    if (COLORS.some((c) => new RegExp(`\\b${c}\\b`).test(low))) return p.length > 14 ? (COLORS.find((c) => new RegExp(`\\b${c}\\b`).test(low))!.replace(/\b\w/g, (m) => m.toUpperCase())) : p;
  }
  return "Multicolor";
}

/** Return address lines: the design's, else Delhivery's (from the pickup location), else the pickup location name. */
function returnLines(cfg: LabelConfig, slip: PackingSlip | undefined, st: MarketplaceStore) {
  const own = (cfg.returnAddress || cfg.pickupAddress).trim();
  if (own) return { text: own, pin: own.match(/\b\d{6}\b/g)?.at(-1) ?? slip?.returnPin ?? null };
  if (slip?.returnAddress) {
    const tail = [slip.returnCity, slip.returnState, slip.returnPin].filter(Boolean).join(", ");
    const text = [slip.returnAddress, tail && !slip.returnAddress.includes(slip.returnPin ?? "~") ? tail : ""].filter(Boolean).join("\n");
    return { text, pin: slip.returnPin ?? slip.returnAddress.match(/\b\d{6}\b/g)?.at(-1) ?? null };
  }
  return { text: st.pickupName ?? "", pin: null };
}

/**
 * Draws one label. `codes` holds the 2D code (PNG) per AWB, made beforehand (bwip-js is async).
 * Coordinates are in points inside the 432 × 288 box.
 */
export function marketplaceLabel(doc: PDFKit.PDFDocument, o: LabelOrder, slip: PackingSlip | undefined, cfg: LabelConfig, st: MarketplaceStore, codes: Map<string, Buffer>, barcode: (doc: PDFKit.PDFDocument, text: string, x: number, y: number, w: number, h: number) => void) {
  const W = MP_W, H = MP_H, M = 3; // outer margin
  const t = (s: string, x: number, y: number, o2: PDFKit.Mixins.TextOptions & { bold?: boolean; size?: number; color?: string } = {}) => {
    const { bold, size = 8.5, color = "#000", ...rest } = o2;
    doc.font(bold ? B : R).fontSize(size).fillColor(color).text(latin(s), x, y, { lineGap: 1.1, ...rest });
    return doc.y;
  };
  const line = (x1: number, y1: number, x2: number, y2: number, w = 1.5) => doc.moveTo(x1, y1).lineTo(x2, y2).lineWidth(w).strokeColor("#000").stroke();

  // ---- bottom: product details (grows with the number of rows) ----
  const MAX_ROWS = 3;
  const rows = o.items.slice(0, MAX_ROWS);
  const more = o.items.length - rows.length;
  const rowH = 11;
  const bandH = 15 + 12 + rows.length * rowH + (more > 0 ? rowH : 0) + 3;
  const YB = H - M - bandH;
  const L = 191; // left column right edge

  doc.rect(M, M, W - 2 * M, H - 2 * M).lineWidth(1.6).strokeColor("#000").stroke();
  line(M, YB, W - M, YB);
  line(L, M, L, YB);

  // ---- left top: customer address ----
  const cu = o.customer;
  const LX = 10, LW = L - LX - 6;
  let y = t("Customer Address", LX, 9, { bold: true, size: 8.6 });
  y = t(`${cu.firstName} ${cu.lastName}`.trim() || "Customer", LX, y + 2, { bold: true, size: 10.2, width: LW, height: 13, ellipsis: true });
  const addr = [cu.address1, cu.address2].map((s) => latin(s ?? "")).filter(Boolean).join(", ");
  y = t(addr, LX, y + 2.5, { size: 8.6, width: LW, height: 44, ellipsis: true });
  y = t(`${cu.city}, ${stateName(cu.state)}, ${cu.pincode}`, LX, y + 0.5, { size: 8.6, width: LW, height: 22, ellipsis: true });
  const split = Math.max(86, Math.min(126, y + 7));
  line(M, split, L, split);

  // ---- left bottom: return address ----
  const ret = returnLines(cfg, slip, st);
  let ry = t("If undelivered, return to:", LX, split + 8, { bold: true, size: 8.6 });
  ry = t(cfg.brandName || st.name, LX, ry + 2.5, { size: 8.6, width: LW, height: 11, ellipsis: true });
  if (ret.text) t(ret.text, LX, ry + 0.5, { size: 8.6, width: LW, height: Math.max(11, YB - ry - 8), ellipsis: true });

  // ---- right: payment bar, courier, codes, 2D code, AWB ----
  const RX = L + 7, RW = W - M - L;
  doc.rect(L, M, RW, 22).fill("#000");
  const prepaid = o.paymentMethod !== "cod" && o.paymentMethod !== "partial";
  t(prepaid ? "PREPAID: Do not collect cash" : "COD: Check the payable amount on the app", L + 5, M + 6, { size: 10.6, color: "#fff", width: RW - 8, height: 13, ellipsis: true });

  t(st.courierName, RX, 40, { bold: true, size: 15.5, width: 128, height: 19, ellipsis: true });
  const tag = "Pickup";
  doc.font(R).fontSize(8.6);
  const tagW = doc.widthOfString(tag) + 8;
  doc.rect(RX, 63, tagW, 12).fill("#000");
  t(tag, RX + 4, 65.5, { size: 8.6, color: "#fff" });

  t("Destination Code", RX, 84, { size: 8.4 });
  t(slip?.sortCode ?? slip?.destination ?? cu.pincode, RX, 95, { bold: true, size: 8.8, width: 128, height: 11, ellipsis: true });
  t("Return Code", RX, 111, { size: 8.4 });
  t([ret.pin, String(800000 + st.id)].filter(Boolean).join(","), RX, 122, { bold: true, size: 8.8, width: 128, height: 11, ellipsis: true });

  const code = o.awb ? codes.get(o.awb) : undefined;
  if (code) { try { doc.image(code, W - M - 8 - 84, 32, { width: 84, height: 84 }); } catch { /* no 2D code */ } }

  if (o.awb) {
    t(o.awb, L, 144, { size: 12.8, width: RW, align: "center", characterSpacing: 0.3 });
    const bh = Math.max(22, Math.min(40, YB - 6 - 162));
    barcode(doc, o.awb, L + 6, 162, RW - 12, bh);
  }

  // ---- product details ----
  const cols = [10, 138, 210, 252, 318];
  let py = t("Product Details", 10, YB + 5, { bold: true, size: 8.6 }) + 2;
  ["SKU", "Size", "Qty", "Color", "Order No."].forEach((h, i) => t(h, cols[i], py, { bold: true, size: 8.4 }));
  py += 12;
  const orderNo = (o.shopifyOrderName ?? o.id).replace(/^#/, "");
  rows.forEach((l, i) => {
    const sku = st.skus.get(l.variantId) ?? l.title;
    t(sku, cols[0], py, { size: 8.4, width: cols[1] - cols[0] - 8, height: 10, ellipsis: true });
    t("Free Size", cols[1], py, { size: 8.4 });
    t(String(l.quantity), cols[2], py, { size: 8.4 });
    t(colorOf(l.variantTitle), cols[3], py, { size: 8.4, width: cols[4] - cols[3] - 6, height: 10, ellipsis: true });
    t(`${orderNo}_${i + 1}`, cols[4], py, { size: 8.4, width: W - M - 6 - cols[4], height: 10, ellipsis: true });
    py += rowH;
  });
  if (more > 0) t(`+${more} more`, cols[0], py, { size: 8.4 });
}
