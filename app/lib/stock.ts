// Stock rules shared by the server and the Stock page (no server code here).
import type { PackKey, PackStyle, ReturnCondition } from "~/db/schema";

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

