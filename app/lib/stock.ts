// Stock rules shared by the server and the Stock page (no server code here).
import type { LotState, PackKey, PackStyle, ReturnCondition } from "~/db/schema";

export const PACK_KEYS: { key: PackKey; label: string }[] = [
  { key: "label", label: "Label" },
  { key: "outer_box", label: "Outer box" },
  { key: "inner_box", label: "Inner box" },
  { key: "heat_panni", label: "Heat-gun panni" },
  { key: "meesho_panni", label: "Courier panni (Meesho)" },
];
/** What a new piece is packed with, per style. */
export const NEW_PACK: Record<PackStyle, PackKey[]> = {
  box: ["inner_box", "heat_panni", "outer_box", "label"],
  panni: ["inner_box", "heat_panni", "meesho_panni", "label"],
};
export const STYLE_LABEL: Record<PackStyle, string> = { box: "Box (inner box + heat panni + outer box)", panni: "Panni (inner box + heat panni + courier panni)" };
export const CONDITION_LABEL: Record<ReturnCondition, string> = {
  ok: "Good", outer_damaged: "Outer box damaged", inner_damaged: "Inner box damaged", product_damaged: "Product damaged", stolen: "Stolen / missing",
};
/** What gets replaced when an RTO piece goes out again, and the style it then has. null = can't go out again. */
export function repackFor(style: PackStyle, c: ReturnCondition): { keys: PackKey[]; style: PackStyle } | null {
  if (c === "product_damaged" || c === "stolen") return null;
  if (style === "box") return c === "outer_damaged" ? { keys: ["outer_box", "label"], style: "box" } : { keys: ["label"], style: "box" };
  return c === "inner_damaged" ? { keys: ["outer_box", "label"], style: "box" } : { keys: ["meesho_panni", "label"], style: "panni" };
}
export const conditionsFor = (style: PackStyle): ReturnCondition[] =>
  style === "box" ? ["ok", "outer_damaged", "product_damaged", "stolen"] : ["ok", "inner_damaged", "product_damaged", "stolen"];


/** What a lot's pieces are when they come in, and what they cost to pack when they go out. */
export const LOT_STATES: { id: LotState; label: string; first?: boolean }[] = [
  { id: "raw", label: "Not packed yet" },
  { id: "box", label: "Packed in box" },
  { id: "panni", label: "Packed in courier panni" },
  { id: "rto_box", label: "RTO, goes in a box (outer box + label)", first: true },
  { id: "rto_panni", label: "RTO, new courier panni + label", first: true },
  { id: "rto_label", label: "RTO, label only", first: true },
];
export function lotPack(state: LotState, styleToday: PackStyle): { style: PackStyle; keys: PackKey[] } {
  if (state === "box" || state === "panni") return { style: state, keys: NEW_PACK[state] };
  if (state === "rto_box") return { style: "box", keys: ["outer_box", "label"] };
  if (state === "rto_panni") return { style: "panni", keys: ["meesho_panni", "label"] };
  if (state === "rto_label") return { style: "box", keys: ["label"] };
  return { style: styleToday, keys: NEW_PACK[styleToday] };
}
/** Order pieces leave the shelf: RTO first, then already packed, then the rest. */
export const lotRank = (s: LotState) => (s.startsWith("rto") ? 0 : s === "raw" ? 2 : 1);
