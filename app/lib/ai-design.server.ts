// Wai's website design tools: read the design and change the DRAFT only (the owner previews and publishes in the editor).
// Deliberately limited: colours, fonts, layout numbers, toggles and text in the theme settings and in home page sections,
// moving / hiding / showing home page sections. No images, links, custom CSS, scripts, products, or adding/removing sections.
import { db, storeThemes, type Store, type ThemeData, type ThemeSection } from "~/db.server";
import { eq } from "drizzle-orm";
import { BASE_THEME, defaultThemeData, themeManifest, themeOf } from "./storefront.server";
import { saveDraft } from "./themes.server";

type Def = { id: string; type: string; label?: string; options?: { value: string; label?: string }[]; min?: number; max?: number };
const SETTING_TYPES = new Set(["color", "select", "range", "checkbox", "text", "textarea", "number"]);
const BLOCKED_SETTINGS = new Set(["custom_css", "whatsapp_number", "google_verification", "favicon", "logo", "logo_badge"]);
// Keys inside sections Wai may never touch
const BLOCKED_KEY = /image|img|video|url|link|href|src|collection|product|css|script|html|code|embed|map|id$/i;
const MAX_TEXT = 300;

function cleanText(v: string) {
  // Plain text; only <b>, <strong>, <i>, <em>, <br> survive (some theme headings use them)
  return v.replace(/<(?!\/?(b|strong|i|em|br)\s*\/?>)[^>]*>/gi, "").replace(/javascript:/gi, "").slice(0, MAX_TEXT);
}

async function current(storeId: number) {
  const [row] = await db.select().from(storeThemes).where(eq(storeThemes.storeId, storeId)).limit(1);
  const data = (row?.draft ?? row?.live ?? defaultThemeData(BASE_THEME)) as ThemeData;
  return { data, hasDraft: Boolean(row?.draft) };
}

function globalDefs(data: ThemeData) {
  const m = themeManifest(themeOf(data));
  const defs: (Def & { group: string })[] = [];
  for (const g of m.settingsSchema) for (const d of g.settings as Def[]) if (d.id && SETTING_TYPES.has(d.type) && !BLOCKED_SETTINGS.has(d.id)) defs.push({ ...d, group: g.name });
  return { m, defs };
}

const scalar = (v: unknown) => typeof v === "string" || typeof v === "number" || typeof v === "boolean";

/** Editable scalar fields of a section, flattened ("heading", "slides.0.heading"). */
function editableFields(settings: Record<string, unknown>, prefix = "", out: Record<string, unknown> = {}, depth = 0) {
  for (const [k, v] of Object.entries(settings ?? {})) {
    if (BLOCKED_KEY.test(k)) continue;
    const p = prefix ? `${prefix}.${k}` : k;
    if (scalar(v)) out[p] = typeof v === "string" ? v.slice(0, 200) : v;
    else if (depth < 2 && Array.isArray(v)) v.slice(0, 12).forEach((it, i) => { if (it && typeof it === "object") editableFields(it as Record<string, unknown>, `${p}.${i}`, out, depth + 1); });
    else if (depth < 2 && v && typeof v === "object") editableFields(v as Record<string, unknown>, p, out, depth + 1);
  }
  return out;
}

export async function designOverview(store: Store) {
  const { data, hasDraft } = await current(store.id);
  const { m, defs } = globalDefs(data);
  const names = new Map(m.sections.map((s) => [s.type, s.name]));
  const home = data.templates?.index;
  return {
    theme: themeOf(data), workingOn: hasDraft ? "the unpublished draft" : "a copy of the live design (a draft is created on the first change)",
    globalSettings: defs.map((d) => ({
      key: d.id, group: d.group, label: d.label ?? d.id, type: d.type, value: data.settings?.[d.id] ?? null,
      ...(d.type === "select" && d.options ? { options: d.options.map((o) => o.value) } : {}),
      ...(d.type === "range" ? { min: d.min, max: d.max } : {}),
    })),
    homePage: (home?.order ?? []).map((id, i) => {
      const s = home!.sections[id];
      return { position: i, sectionId: id, type: s.type, name: names.get(s.type) ?? s.type, hidden: Boolean(s.disabled), fields: editableFields(s.settings ?? {}) };
    }),
    note: "Only these keys/fields can be changed. Changes go to the draft; the owner previews and publishes in the editor.",
  };
}

type Change =
  | { kind: "setting"; key: string; value: unknown }
  | { kind: "section_field"; sectionId: string; field: string; value: unknown }
  | { kind: "move_section"; sectionId: string; toPosition: number }
  | { kind: "hide_section" | "show_section"; sectionId: string };

function coerceSetting(d: Def, v: unknown): unknown {
  switch (d.type) {
    case "color": { const s = String(v ?? "").trim(); if (!/^#[0-9a-f]{6}$/i.test(s)) throw new Error(`${d.id}: colour must look like #1a2b3c`); return s.toLowerCase(); }
    case "select": { const s = String(v); if (d.options && !d.options.some((o) => o.value === s)) throw new Error(`${d.id}: must be one of ${d.options.map((o) => o.value).join(", ")}`); return s; }
    case "range": case "number": {
      const n = Number(v); if (!Number.isFinite(n)) throw new Error(`${d.id}: must be a number`);
      if (d.min != null && n < d.min) throw new Error(`${d.id}: minimum is ${d.min}`); if (d.max != null && n > d.max) throw new Error(`${d.id}: maximum is ${d.max}`); return n;
    }
    case "checkbox": return v === true || v === "true";
    default: return cleanText(String(v ?? ""));
  }
}

export async function updateDesignDraft(store: Store, input: { changes?: unknown }) {
  const changes = (Array.isArray(input.changes) ? input.changes : []).slice(0, 25) as Change[];
  if (!changes.length) return { ok: false, error: "No changes given." };
  const { data: base } = await current(store.id);
  const data = structuredClone(base);
  const { defs } = globalDefs(data);
  const home = data.templates?.index;
  const done: string[] = [];
  const failed: string[] = [];
  for (const c of changes) {
    try {
      if (c.kind === "setting") {
        const d = defs.find((x) => x.id === c.key);
        if (!d) throw new Error(`${c.key}: can't be changed`);
        data.settings[c.key] = coerceSetting(d, c.value);
        done.push(`${d.label ?? c.key} → ${String(data.settings[c.key])}`);
        continue;
      }
      const s: ThemeSection | undefined = home?.sections?.[(c as { sectionId: string }).sectionId];
      if (!home || !s) throw new Error(`section ${(c as { sectionId: string }).sectionId} not found on the home page`);
      if (c.kind === "hide_section" || c.kind === "show_section") {
        if (s.type.startsWith("main-")) throw new Error("the main section can't be hidden");
        if (c.kind === "hide_section") s.disabled = true; else delete s.disabled;
        done.push(`${c.kind === "hide_section" ? "Hid" : "Showed"} section ${c.sectionId}`);
      } else if (c.kind === "move_section") {
        const from = home.order.indexOf(c.sectionId);
        const to = Math.max(0, Math.min(home.order.length - 1, Math.round(Number(c.toPosition))));
        home.order.splice(from, 1); home.order.splice(to, 0, c.sectionId);
        done.push(`Moved ${c.sectionId} to position ${to}`);
      } else if (c.kind === "section_field") {
        const parts = String(c.field).split(".");
        if (parts.some((p) => BLOCKED_KEY.test(p) && !/^\d+$/.test(p))) throw new Error(`${c.field}: can't be changed`);
        let obj: Record<string, unknown> = s.settings ?? (s.settings = {});
        for (const p of parts.slice(0, -1)) {
          const next = obj[p];
          if (!next || typeof next !== "object") throw new Error(`${c.field}: not found`);
          obj = next as Record<string, unknown>;
        }
        const last = parts.at(-1)!;
        const old = obj[last];
        if (!scalar(old)) throw new Error(`${c.field}: not an editable field`);
        let v: unknown;
        if (typeof old === "boolean") v = c.value === true || c.value === "true";
        else if (typeof old === "number") { v = Number(c.value); if (!Number.isFinite(v)) throw new Error(`${c.field}: must be a number`); }
        else {
          v = cleanText(String(c.value ?? ""));
          if (/^#[0-9a-f]{3,8}$/i.test(String(old)) && !/^#[0-9a-f]{6}$/i.test(String(v))) throw new Error(`${c.field}: colour must look like #1a2b3c`);
        }
        obj[last] = v;
        done.push(`${c.sectionId}.${c.field} → ${String(v).slice(0, 80)}`);
      } else throw new Error("unknown change");
    } catch (e) { failed.push(e instanceof Error ? e.message : String(e)); }
  }
  if (done.length) await saveDraft(store.id, data);
  return {
    ok: done.length > 0, changed: done, notChanged: failed,
    next: done.length ? "Saved to the DRAFT only. Tell the owner to open Storefront → Themes → Customize to preview, then Publish (or Discard to undo). The live website has not changed." : undefined,
  };
}

export const DESIGN_TOOLS = [
  {
    name: "website_design",
    description: "Reads the store website's design (draft if any, else live): global theme settings that can be changed (colours, fonts, layout numbers, product card options, cart/product page text, SEO text) with their current values, and the home page sections in order with their editable text/number/toggle fields.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "update_website_draft",
    description: "Changes the website DRAFT (never the live site). Call website_design first and use only keys/fields it lists. Each change is one of: {kind:'setting', key, value} | {kind:'section_field', sectionId, field (e.g. 'heading' or 'slides.0.heading'), value} | {kind:'move_section', sectionId, toPosition} | {kind:'hide_section'|'show_section', sectionId}. Colours as #rrggbb. Max 25 changes. Images, links, custom CSS and adding/removing sections are not possible.",
    input_schema: {
      type: "object",
      properties: {
        changes: {
          type: "array",
          items: {
            type: "object",
            properties: {
              kind: { type: "string", enum: ["setting", "section_field", "move_section", "hide_section", "show_section"] },
              key: { type: "string" }, sectionId: { type: "string" }, field: { type: "string" },
              value: { type: "string", description: "New value (numbers and true/false as text are fine)." },
              toPosition: { type: "number" },
            },
            required: ["kind"],
          },
        },
      },
      required: ["changes"],
    },
  },
] as const;
