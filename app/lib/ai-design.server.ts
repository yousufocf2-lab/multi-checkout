// Wai's website design tools: read the design and change the DRAFT only (the owner previews and publishes in the editor).
// Wai can change theme settings, and on every page (home, product, category, cart, pages) and in the header and footer:
// edit section fields (text, colours, numbers, toggles, links, photos already in the store), add, remove, move,
// hide and show sections. Never: custom CSS / code, outside images, scripts, the page's main section, publishing.
import { db, storeThemes, type Store, type ThemeData, type ThemeSection, type ThemeTemplate } from "~/db.server";
import { eq } from "drizzle-orm";
import { isStoreImage } from "./ai-actions.server";
import { BASE_THEME, defaultThemeData, themeManifest, themeOf } from "./storefront.server";
import { saveDraft } from "./themes.server";

type Def = { id: string; type: string; label?: string; default?: unknown; options?: unknown[]; min?: number; max?: number };
const SETTING_TYPES = new Set(["color", "select", "range", "checkbox", "text", "textarea", "number", "image", "url"]);
const BLOCKED_SETTINGS = new Set(["custom_css", "google_verification", "favicon"]);
const BLOCKED_KEY = /css|script|html|liquid|code|embed/i;
const MAX_TEXT = 600;
const PAGES = ["index", "product", "collection", "cart", "page"] as const;
type PageKey = (typeof PAGES)[number] | "header" | "footer";

function cleanText(v: string) {
  return v.replace(/<(?!\/?(b|strong|i|em|br)\s*\/?>)[^>]*>/gi, "").replace(/javascript:/gi, "").slice(0, MAX_TEXT);
}
const isImageKey = (k: string) => /image|img|logo|photo|picture|poster|bg$|background/i.test(k);
const isLinkKey = (k: string) => /link|url|href/i.test(k);
function checkLink(v: string) {
  const s = v.trim();
  if (s === "" || /^\/[^\s<>"]*$/.test(s) || /^https:\/\/[^\s<>"]+$/.test(s) || /^#[a-z0-9_-]*$/i.test(s) || /^(tel|mailto):[^\s<>"]+$/i.test(s)) return s.slice(0, 300);
  throw new Error("links must start with / (a page of this website) or https://");
}

async function current(storeId: number) {
  const [row] = await db.select().from(storeThemes).where(eq(storeThemes.storeId, storeId)).limit(1);
  const data = (row?.draft ?? row?.live ?? defaultThemeData(BASE_THEME)) as ThemeData;
  return { data, hasDraft: Boolean(row?.draft) };
}

function manifestOf(data: ThemeData) {
  const m = themeManifest(themeOf(data));
  const defs: (Def & { group: string })[] = [];
  for (const g of m.settingsSchema) for (const d of g.settings as Def[]) if (d.id && SETTING_TYPES.has(d.type) && !BLOCKED_SETTINGS.has(d.id)) defs.push({ ...d, group: g.name });
  return { m, defs };
}

function templateOf(data: ThemeData, page: string): ThemeTemplate | undefined {
  if (page === "header" || page === "footer") return data.groups?.[page];
  return data.templates?.[page];
}

const scalar = (v: unknown) => typeof v === "string" || typeof v === "number" || typeof v === "boolean";

/** Editable fields of a section, flattened ("heading", "slides.0.heading"). */
function fieldsOf(settings: Record<string, unknown>, prefix = "", out: Record<string, unknown> = {}, depth = 0) {
  for (const [k, v] of Object.entries(settings ?? {})) {
    if (BLOCKED_KEY.test(k)) continue;
    const p = prefix ? `${prefix}.${k}` : k;
    if (scalar(v)) out[p] = typeof v === "string" ? v.slice(0, 160) : v;
    else if (depth < 2 && Array.isArray(v)) v.slice(0, 12).forEach((it, i) => { if (it && typeof it === "object") fieldsOf(it as Record<string, unknown>, `${p}.${i}`, out, depth + 1); else if (scalar(it)) out[`${p}.${i}`] = it; });
    else if (depth < 2 && v && typeof v === "object") fieldsOf(v as Record<string, unknown>, p, out, depth + 1);
  }
  return out;
}

export async function designOverview(store: Store, input: { page?: unknown } = {}) {
  const { data, hasDraft } = await current(store.id);
  const { m, defs } = manifestOf(data);
  const names = new Map(m.sections.map((s) => [s.type, s.name]));
  const page = (typeof input.page === "string" && [...PAGES, "header", "footer"].includes(input.page) ? input.page : "index") as PageKey;
  const t = templateOf(data, page);
  const where = page === "header" ? "header" : page === "footer" ? "footer" : "template";
  return {
    theme: themeOf(data), workingOn: hasDraft ? "the unpublished draft" : "a copy of the live design (a draft is made on the first change)",
    pages: "index (home), product, collection (category page), cart, page (info pages), header, footer",
    ...(page === "index" ? {
      globalSettings: defs.map((d) => ({
        key: d.id, group: d.group, type: d.type, value: data.settings?.[d.id] ?? null,
        ...(d.type === "select" && d.options ? { options: d.options.map((o) => (typeof o === "object" && o ? (o as { value: string }).value : o)) } : {}),
        ...(d.type === "range" ? { min: d.min, max: d.max } : {}),
      })),
    } : {}),
    page,
    sections: (t?.order ?? []).map((id, i) => {
      const s = t!.sections[id];
      return { position: i, sectionId: id, type: s.type, name: names.get(s.type) ?? s.type, hidden: Boolean(s.disabled), main: s.type.startsWith("main-"), fields: fieldsOf(s.settings ?? {}) };
    }),
    canAdd: m.sections.filter((k) => k.where === where && !k.type.startsWith("main-"))
      .map((k) => ({ type: k.type, name: k.name, ...(k.description ? { about: String(k.description).slice(0, 100) } : {}) })),
    note: "Use page + sectionId in changes. Photos: only URLs from store_images. Changes go to the draft; the owner previews and publishes in the editor.",
  };
}

type Change =
  | { kind: "setting"; key: string; value: unknown }
  | { kind: "section_field"; page?: string; sectionId: string; field: string; value: unknown }
  | { kind: "move_section"; page?: string; sectionId: string; toPosition: number }
  | { kind: "hide_section" | "show_section" | "remove_section"; page?: string; sectionId: string }
  | { kind: "add_section"; page?: string; type: string; toPosition?: number };

function coerceSetting(storeId: number, d: Def, v: unknown): unknown {
  switch (d.type) {
    case "color": { const s = String(v ?? "").trim(); if (!/^#[0-9a-f]{6}$/i.test(s)) throw new Error(`${d.id}: colour must look like #1a2b3c`); return s.toLowerCase(); }
    case "select": {
      const s = String(v); const vals = (d.options ?? []).map((o) => (typeof o === "object" && o ? (o as { value: string }).value : String(o)));
      if (vals.length && !vals.includes(s)) throw new Error(`${d.id}: must be one of ${vals.join(", ")}`); return s;
    }
    case "range": case "number": {
      const n = Number(v); if (!Number.isFinite(n)) throw new Error(`${d.id}: must be a number`);
      if (d.min != null && n < d.min) throw new Error(`${d.id}: minimum is ${d.min}`); if (d.max != null && n > d.max) throw new Error(`${d.id}: maximum is ${d.max}`); return n;
    }
    case "checkbox": return v === true || v === "true";
    case "image": { if (v === "" || v == null) return ""; if (!isStoreImage(storeId, v)) throw new Error(`${d.id}: use a photo URL from store_images`); return String(v); }
    case "url": return checkLink(String(v ?? ""));
    default: return cleanText(String(v ?? ""));
  }
}

function sectionDefaults(kind: { settings: Def[] }) {
  const o: Record<string, unknown> = {};
  for (const d of kind.settings ?? []) if (d.id && d.default !== undefined) o[d.id] = d.default;
  return o;
}

export async function updateDesignDraft(store: Store, input: { changes?: unknown }) {
  const changes = (Array.isArray(input.changes) ? input.changes : []).slice(0, 30) as Change[];
  if (!changes.length) return { ok: false, error: "No changes given." };
  const { data: base } = await current(store.id);
  const data = structuredClone(base);
  const { m, defs } = manifestOf(data);
  const done: string[] = [];
  const failed: string[] = [];
  for (const c of changes) {
    try {
      if (c.kind === "setting") {
        const d = defs.find((x) => x.id === c.key);
        if (!d) throw new Error(`${c.key}: can't be changed`);
        data.settings[c.key] = coerceSetting(store.id, d, c.value);
        done.push(`Theme setting ${c.key} → ${String(data.settings[c.key]).slice(0, 60)}`);
        continue;
      }
      const page = (c.page && [...PAGES, "header", "footer"].includes(c.page) ? c.page : "index") as PageKey;
      const t = templateOf(data, page);
      if (!t) throw new Error(`page ${page} not found`);
      if (c.kind === "add_section") {
        const where = page === "header" ? "header" : page === "footer" ? "footer" : "template";
        const kind = m.sections.find((k) => k.type === c.type && !k.type.startsWith("main-") && (k.where === where));
        if (!kind) throw new Error(`section type ${c.type} can't be added to ${page}`);
        if (t.order.length >= 40) throw new Error("this page already has 40 sections");
        let id = kind.type.replace(/[^a-z0-9_-]/gi, "").slice(0, 24) || "section";
        for (let n = 2; t.sections[id]; n++) id = `${kind.type.slice(0, 20)}-${n}`;
        t.sections[id] = { type: kind.type, settings: sectionDefaults(kind as { settings: Def[] }) };
        const to = c.toPosition == null ? t.order.length : Math.max(0, Math.min(t.order.length, Math.round(Number(c.toPosition))));
        t.order.splice(to, 0, id);
        done.push(`Added ${kind.name} (${id}) to ${page} at position ${to}`);
        continue;
      }
      const s: ThemeSection | undefined = t.sections?.[c.sectionId];
      if (!s) throw new Error(`section ${c.sectionId} not found on ${page}`);
      if (c.kind === "remove_section") {
        if (s.type.startsWith("main-")) throw new Error("the page's main section can't be removed");
        delete t.sections[c.sectionId]; t.order = t.order.filter((x) => x !== c.sectionId);
        done.push(`Removed ${c.sectionId} from ${page}`);
      } else if (c.kind === "hide_section" || c.kind === "show_section") {
        if (s.type.startsWith("main-")) throw new Error("the main section can't be hidden");
        if (c.kind === "hide_section") s.disabled = true; else delete s.disabled;
        done.push(`${c.kind === "hide_section" ? "Hid" : "Showed"} ${c.sectionId} on ${page}`);
      } else if (c.kind === "move_section") {
        const from = t.order.indexOf(c.sectionId);
        const to = Math.max(0, Math.min(t.order.length - 1, Math.round(Number(c.toPosition))));
        t.order.splice(from, 1); t.order.splice(to, 0, c.sectionId);
        done.push(`Moved ${c.sectionId} to position ${to} on ${page}`);
      } else if (c.kind === "section_field") {
        const parts = String(c.field).split(".");
        if (parts.some((p) => BLOCKED_KEY.test(p))) throw new Error(`${c.field}: can't be changed`);
        const kind = m.sections.find((k) => k.type === s.type);
        let obj: Record<string, unknown> = s.settings ?? (s.settings = {});
        for (const p of parts.slice(0, -1)) {
          const next = obj[p];
          if (!next || typeof next !== "object") throw new Error(`${c.field}: not found`);
          obj = next as Record<string, unknown>;
        }
        const last = parts.at(-1)!;
        const def = parts.length === 1 ? (kind?.settings as Def[] | undefined)?.find((d) => d.id === last) : undefined;
        const old = obj[last] ?? def?.default;
        if (old !== undefined && !scalar(old)) throw new Error(`${c.field}: not an editable field`);
        if (old === undefined && !def) throw new Error(`${c.field}: not a field of this section`);
        let v: unknown;
        if (def && SETTING_TYPES.has(def.type) && def.type !== "text" && def.type !== "textarea") v = coerceSetting(store.id, def, c.value);
        else if (typeof old === "boolean") v = c.value === true || c.value === "true";
        else if (typeof old === "number") { v = Number(c.value); if (!Number.isFinite(v)) throw new Error(`${c.field}: must be a number`); }
        else if (isImageKey(last)) { if (c.value !== "" && !isStoreImage(store.id, c.value)) throw new Error(`${c.field}: use a photo URL from store_images`); v = String(c.value ?? ""); }
        else if (isLinkKey(last)) v = checkLink(String(c.value ?? ""));
        else {
          v = cleanText(String(c.value ?? ""));
          if (/^#[0-9a-f]{3,8}$/i.test(String(old ?? "")) && !/^#[0-9a-f]{6}$/i.test(String(v))) throw new Error(`${c.field}: colour must look like #1a2b3c`);
        }
        obj[last] = v;
        done.push(`${page} · ${c.sectionId}.${c.field} → ${String(v).slice(0, 80)}`);
      } else throw new Error("unknown change");
    } catch (e) { failed.push(e instanceof Error ? e.message : String(e)); }
  }
  if (done.length) await saveDraft(store.id, data);
  return {
    ok: done.length > 0, changed: done, notChanged: failed,
    next: done.length ? "Saved to the DRAFT only (the editor preview updates by itself). The owner publishes from the editor when happy; Undo in the editor reverts. The live website has not changed." : undefined,
  };
}

export const DESIGN_TOOLS = [
  {
    name: "website_design",
    description: "Reads the website design (draft if any, else live) for one page: 'index' (home, also returns the global theme settings: colours, fonts, layout, product cards, cart/product texts, SEO, logo, social links), 'product', 'collection', 'cart', 'page', 'header' or 'footer'. Returns the sections in order with their editable fields, and the section types that can be added there.",
    input_schema: { type: "object", properties: { page: { type: "string", enum: ["index", "product", "collection", "cart", "page", "header", "footer"] } } },
  },
  {
    name: "update_website_draft",
    description: "Changes the website DRAFT (never the live site). Read website_design for that page first and use only its sectionIds / fields / types. Each change: {kind:'setting', key, value} | {kind:'section_field', page, sectionId, field ('heading', 'slides.0.heading', 'button_link'), value} | {kind:'add_section', page, type, toPosition} | {kind:'remove_section'|'hide_section'|'show_section', page, sectionId} | {kind:'move_section', page, sectionId, toPosition}. Colours #rrggbb. Links start with / or https://. Photos only from store_images. Max 30 changes per call.",
    input_schema: {
      type: "object",
      properties: {
        changes: {
          type: "array",
          items: {
            type: "object",
            properties: {
              kind: { type: "string", enum: ["setting", "section_field", "add_section", "remove_section", "move_section", "hide_section", "show_section"] },
              page: { type: "string", enum: ["index", "product", "collection", "cart", "page", "header", "footer"] },
              key: { type: "string" }, sectionId: { type: "string" }, field: { type: "string" }, type: { type: "string" },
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
