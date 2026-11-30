// Files sent to Wai: photos and PDFs go to the AI as they are; text, spreadsheets, Word, PowerPoint and ZIP files are
// turned into text here. Photos are also saved to the store's media, so Wai can use them for products or the website.
// Videos are refused.
import { strFromU8, unzipSync } from "fflate";
import type { Store } from "~/db.server";
import { uploadMedia } from "./media.server";

export const MAX_FILE_BYTES = 15 * 1024 * 1024;
export const MAX_FILES = 6;
const MAX_TEXT = 60_000; // characters per file sent to the AI
const IMG = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

export type AiPart =
  | { type: "image"; mediaType: string; data: string; name: string; url?: string }
  | { type: "pdf"; data: string; name: string }
  | { type: "text"; name: string; text: string };

const ext = (name: string) => (name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? "");
const decodeXml = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/&amp;/g, "&");
const cut = (s: string) => (s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT)}\n…(cut, file is longer)` : s);

function xlsxToText(files: Record<string, Uint8Array>) {
  const shared: string[] = [];
  const ss = files["xl/sharedStrings.xml"] ? strFromU8(files["xl/sharedStrings.xml"]) : "";
  for (const si of ss.match(/<si>[\s\S]*?<\/si>/g) ?? []) shared.push(decodeXml((si.match(/<t[^>]*>([\s\S]*?)<\/t>/g) ?? []).map((t) => t.replace(/<[^>]+>/g, "")).join("")));
  const wb = files["xl/workbook.xml"] ? strFromU8(files["xl/workbook.xml"]) : "";
  const names = [...wb.matchAll(/<sheet [^>]*name="([^"]+)"/g)].map((m) => decodeXml(m[1]));
  const sheets = Object.keys(files).filter((f) => /^xl\/worksheets\/sheet\d+\.xml$/.test(f)).sort((a, b) => Number(a.match(/\d+/g)!.pop()) - Number(b.match(/\d+/g)!.pop()));
  const out: string[] = [];
  sheets.forEach((f, idx) => {
    const xml = strFromU8(files[f]);
    const rows: string[] = [];
    for (const row of xml.match(/<row[^>]*>[\s\S]*?<\/row>/g) ?? []) {
      const cells: string[] = [];
      for (const c of row.match(/<c [^>]*?(?:\/>|>[\s\S]*?<\/c>)/g) ?? []) {
        const col = c.match(/ r="([A-Z]+)\d+"/)?.[1] ?? "";
        const colIdx = col.split("").reduce((a, ch) => a * 26 + ch.charCodeAt(0) - 64, 0) - 1;
        const t = c.match(/ t="([^"]+)"/)?.[1];
        const v = c.match(/<v>([\s\S]*?)<\/v>/)?.[1];
        const inline = c.match(/<is>([\s\S]*?)<\/is>/)?.[1];
        const val = t === "s" && v != null ? shared[Number(v)] ?? "" : inline ? decodeXml(inline.replace(/<[^>]+>/g, "")) : v != null ? decodeXml(v) : "";
        while (cells.length < colIdx) cells.push("");
        cells.push(/[",\n]/.test(val) ? `"${val.replace(/"/g, '""')}"` : val);
      }
      if (cells.some((x) => x !== "")) rows.push(cells.join(","));
      if (rows.length > 2000) break;
    }
    out.push(`--- Sheet: ${names[idx] ?? `Sheet ${idx + 1}`} (${rows.length} rows) ---\n${rows.join("\n")}`);
  });
  return out.join("\n\n");
}

const xmlText = (xml: string, tag: string) => (xml.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, "g")) ?? []).map((t) => decodeXml(t.replace(/<[^>]+>/g, "")));

function docxToText(files: Record<string, Uint8Array>) {
  const xml = files["word/document.xml"] ? strFromU8(files["word/document.xml"]) : "";
  return (xml.match(/<w:p[ >][\s\S]*?<\/w:p>/g) ?? []).map((p) => xmlText(p, "w:t").join("")).filter(Boolean).join("\n");
}

function pptxToText(files: Record<string, Uint8Array>) {
  const slides = Object.keys(files).filter((f) => /^ppt\/slides\/slide\d+\.xml$/.test(f)).sort((a, b) => Number(a.match(/\d+/g)!.pop()) - Number(b.match(/\d+/g)!.pop()));
  return slides.map((f, i) => `--- Slide ${i + 1} ---\n${(strFromU8(files[f]).match(/<a:p>[\s\S]*?<\/a:p>/g) ?? []).map((p) => xmlText(p, "a:t").join("")).filter(Boolean).join("\n")}`).join("\n\n");
}

const TEXT_EXT = new Set(["txt", "csv", "tsv", "json", "md", "html", "htm", "xml", "log", "yml", "yaml", "js", "ts", "css", "liquid", "sql"]);
const VIDEO_EXT = new Set(["mp4", "mov", "avi", "mkv", "webm", "m4v", "3gp", "wmv", "flv"]);

function mimeOf(name: string, type: string) {
  if (type && type !== "application/octet-stream") return type;
  const e = ext(name);
  return ({ jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif", pdf: "application/pdf" } as Record<string, string>)[e] ?? type;
}

/** One file → parts for the AI. Inside a ZIP, files are read the same way (no nested zips). */
async function readOne(store: Store, name: string, type: string, bytes: Uint8Array, depth = 0): Promise<AiPart[]> {
  const mime = mimeOf(name, type);
  const e = ext(name);
  if (mime.startsWith("video/") || VIDEO_EXT.has(e)) return [{ type: "text", name, text: "(Video files can't be read.)" }];
  if (IMG.has(mime)) {
    if (bytes.length > 5 * 1024 * 1024) return [{ type: "text", name, text: "(Photo is over 5 MB, too big to read. Send a smaller one.)" }];
    let url: string | undefined;
    try {
      const body = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(bytes); c.close(); } });
      url = (await uploadMedia(store.id, mime, body, bytes.length)).url;
    } catch (err) { console.warn("[ai] photo upload failed:", err instanceof Error ? err.message : err); }
    return [{ type: "image", mediaType: mime, data: Buffer.from(bytes).toString("base64"), name, url }];
  }
  if (mime === "application/pdf" || e === "pdf") {
    if (bytes.length > 10 * 1024 * 1024) return [{ type: "text", name, text: "(PDF is over 10 MB, too big to read.)" }];
    return [{ type: "pdf", data: Buffer.from(bytes).toString("base64"), name }];
  }
  if (["xlsx", "xlsm", "docx", "pptx", "zip"].includes(e) || /zip|officedocument/.test(mime)) {
    let files: Record<string, Uint8Array>;
    try { files = unzipSync(bytes); } catch { return [{ type: "text", name, text: "(Couldn't open this file.)" }]; }
    if (e === "xlsx" || e === "xlsm" || files["xl/workbook.xml"]) return [{ type: "text", name, text: cut(xlsxToText(files)) }];
    if (e === "docx" || files["word/document.xml"]) return [{ type: "text", name, text: cut(docxToText(files)) }];
    if (e === "pptx" || files["ppt/presentation.xml"]) return [{ type: "text", name, text: cut(pptxToText(files)) }];
    if (depth > 0) return [{ type: "text", name, text: "(ZIP inside a ZIP isn't opened.)" }];
    const entries = Object.entries(files).filter(([f, b]) => !f.endsWith("/") && !f.startsWith("__MACOSX/") && b.length > 0);
    const parts: AiPart[] = [{ type: "text", name, text: `ZIP with ${entries.length} files:\n${entries.map(([f, b]) => `${f} (${Math.round(b.length / 1024)} KB)`).slice(0, 200).join("\n")}` }];
    let images = 0;
    for (const [f, b] of entries.slice(0, 40)) {
      const fe = ext(f);
      if (["jpg", "jpeg", "png", "webp", "gif"].includes(fe) && images++ >= 8) continue;
      parts.push(...(await readOne(store, `${name}/${f}`, "", b, depth + 1)));
    }
    return parts;
  }
  if (e === "xls" || e === "doc" || e === "ppt") return [{ type: "text", name, text: `(Old .${e} format can't be read. Save it as .${e}x or .csv and send again.)` }];
  if (TEXT_EXT.has(e) || mime.startsWith("text/") || mime === "application/json") return [{ type: "text", name, text: cut(new TextDecoder().decode(bytes)) }];
  return [{ type: "text", name, text: `(This file type (.${e || "unknown"}) can't be read.)` }];
}

export async function readFiles(store: Store, files: File[]) {
  const parts: AiPart[] = [];
  const notes: string[] = [];
  for (const f of files.slice(0, MAX_FILES)) {
    if (f.size > MAX_FILE_BYTES) { notes.push(`${f.name}: over 15 MB, skipped`); continue; }
    if (f.type.startsWith("video/")) { notes.push(`${f.name}: videos can't be sent`); continue; }
    parts.push(...(await readOne(store, f.name, f.type, new Uint8Array(await f.arrayBuffer()))));
  }
  // Keep the request a sensible size: at most 10 photos and 3 PDFs
  let img = 0, pdf = 0;
  return { parts: parts.filter((p) => (p.type === "image" ? ++img <= 10 : p.type === "pdf" ? ++pdf <= 3 : true)), notes };
}
