// Downloads in three formats from the same table: CSV (plain rows), Excel (.xlsx, with a summary sheet, money
// formatting, filters and totals) and PDF (landscape, title + summary + table). Routes build sheets; this renders them.
import path from "node:path";
import ExcelJS from "exceljs";
import PDFDocument from "pdfkit";

export type Format = "csv" | "xlsx" | "pdf";
export type Col = { key: string; label: string; kind?: "money" | "int" | "pct" | "text"; width?: number; pdf?: boolean; total?: boolean };
export type Sheet = { name: string; columns: Col[]; rows: Record<string, unknown>[] };
export type ExportDoc = { file: string; title: string; subtitle?: string; summary?: [string, string | number][]; sheets: Sheet[]; note?: string };

export const formatOf = (url: URL): Format => { const f = url.searchParams.get("format"); return f === "xlsx" || f === "pdf" ? f : "csv"; };

const money = (v: unknown) => (typeof v === "number" ? v : null);
const text = (c: Col, v: unknown) => {
  if (v == null || v === "") return "";
  if (c.kind === "money" && typeof v === "number") return (v < 0 ? "-₹" : "₹") + Math.abs(v).toLocaleString("en-IN", { maximumFractionDigits: 2 });
  if (c.kind === "pct" && typeof v === "number") return `${v}%`;
  if (typeof v === "number") return v.toLocaleString("en-IN");
  return String(v);
};

function csv(doc: ExportDoc) {
  const s = doc.sheets[0];
  const esc = (v: unknown) => { const x = v == null ? "" : String(v); return /[",\n]/.test(x) ? `"${x.replace(/"/g, '""')}"` : x; };
  const lines = [s.columns.map((c) => esc(c.label)).join(","), ...s.rows.map((r) => s.columns.map((c) => esc(typeof r[c.key] === "number" && c.kind === "money" ? (r[c.key] as number).toFixed(2) : r[c.key])).join(","))];
  return "﻿" + lines.join("\n");
}

async function xlsx(doc: ExportDoc) {
  const wb = new ExcelJS.Workbook();
  wb.creator = "Growpefy";
  const head = { font: { bold: true, color: { argb: "FFFFFFFF" } }, fill: { type: "pattern" as const, pattern: "solid" as const, fgColor: { argb: "FF0B5D4B" } } };
  if (doc.summary?.length) {
    const ws = wb.addWorksheet("Summary");
    ws.addRow([doc.title]).font = { bold: true, size: 14 };
    if (doc.subtitle) ws.addRow([doc.subtitle]).font = { color: { argb: "FF667085" } };
    ws.addRow([]);
    for (const [k, v] of doc.summary) { const r = ws.addRow([k, v]); r.getCell(1).font = { color: { argb: "FF475467" } }; r.getCell(2).font = { bold: true }; }
    if (doc.note) { ws.addRow([]); ws.addRow([doc.note]).font = { italic: true, color: { argb: "FF667085" } }; }
    ws.getColumn(1).width = 34; ws.getColumn(2).width = 22;
  }
  for (const s of doc.sheets) {
    const ws = wb.addWorksheet(s.name.slice(0, 31), { views: [{ state: "frozen", ySplit: 1 }] });
    ws.columns = s.columns.map((c) => ({ header: c.label, key: c.key, width: c.width ?? Math.min(40, Math.max(10, c.label.length + 4)) }));
    ws.getRow(1).eachCell((cell) => { cell.font = head.font; cell.fill = head.fill; });
    for (const r of s.rows) ws.addRow(Object.fromEntries(s.columns.map((c) => [c.key, r[c.key] ?? null])));
    s.columns.forEach((c, i) => {
      const col = ws.getColumn(i + 1);
      if (c.kind === "money") col.numFmt = "₹#,##0.00;[Red]-₹#,##0.00";
      if (c.kind === "int") col.numFmt = "#,##0";
      if (c.kind === "pct") col.numFmt = '0"%"';
    });
    if (s.rows.length && s.columns.some((c) => c.total)) {
      const tot = ws.addRow(Object.fromEntries(s.columns.map((c, i) => [c.key, i === 0 ? "Total" : c.total ? s.rows.reduce((a, r) => a + (money(r[c.key]) ?? 0), 0) : null])));
      tot.font = { bold: true };
    }
    ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: s.columns.length } };
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

function pdf(doc: ExportDoc): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const p = new PDFDocument({ size: "A4", layout: "landscape", margin: 0, info: { Title: doc.title } });
    const chunks: Buffer[] = [];
    p.on("data", (c: Buffer) => chunks.push(c)); p.on("end", () => resolve(Buffer.concat(chunks))); p.on("error", reject);
    const A = path.join(process.cwd(), "assets", "invoice");
    p.registerFont("R", path.join(A, "Inter-Regular.otf")); p.registerFont("M", path.join(A, "Inter-SemiBold.otf")); p.registerFont("B", path.join(A, "Inter-Bold.otf"));
    const W = 841.89, H = 595.28, L = 32, CW = W - 64;
    let y = 32;
    p.font("B").fontSize(16).fillColor("#0B1513").text(doc.title, L, y); y += 22;
    if (doc.subtitle) { p.font("R").fontSize(9.5).fillColor("#667085").text(doc.subtitle, L, y); y += 16; }
    if (doc.summary?.length) {
      y += 4;
      const per = 4, bw = CW / per;
      doc.summary.forEach(([k, v], i) => {
        const x = L + (i % per) * bw, yy = y + Math.floor(i / per) * 34;
        p.font("R").fontSize(8).fillColor("#667085").text(k, x, yy, { width: bw - 8, lineBreak: false, ellipsis: true });
        p.font("B").fontSize(11).fillColor("#0B1513").text(String(v), x, yy + 11, { width: bw - 8, lineBreak: false, ellipsis: true });
      });
      y += Math.ceil(doc.summary.length / per) * 34 + 6;
    }
    for (const s of doc.sheets) {
      const cols = s.columns.filter((c) => c.pdf !== false);
      if (!cols.length) continue;
      const weights = cols.map((c) => c.width ?? (c.kind && c.kind !== "text" ? 9 : 14));
      const sum = weights.reduce((a, b) => a + b, 0);
      const ws = weights.map((w) => (w / sum) * CW);
      const header = () => {
        p.rect(L, y, CW, 16).fill("#0B5D4B");
        let x = L;
        cols.forEach((c, i) => { p.font("M").fontSize(7.2).fillColor("#FFFFFF").text(c.label, x + 3, y + 4.5, { width: ws[i] - 6, lineBreak: false, ellipsis: true, align: c.kind && c.kind !== "text" ? "right" : "left" }); x += ws[i]; });
        y += 16;
      };
      if (y > H - 80) { p.addPage({ size: "A4", layout: "landscape", margin: 0 }); y = 32; }
      p.font("B").fontSize(11).fillColor("#0B1513").text(`${s.name} (${s.rows.length.toLocaleString("en-IN")})`, L, y); y += 16;
      header();
      const rows = [...s.rows];
      if (rows.length && cols.some((c) => c.total)) rows.push(Object.fromEntries(cols.map((c, i) => [c.key, i === 0 ? "Total" : c.total ? s.rows.reduce((a, r) => a + (money(r[c.key]) ?? 0), 0) : ""])));
      rows.forEach((r, ri) => {
        if (y > H - 40) { p.addPage({ size: "A4", layout: "landscape", margin: 0 }); y = 32; header(); }
        const total = ri === s.rows.length;
        if (ri % 2 === 1 || total) p.rect(L, y, CW, 14).fill(total ? "#EEF1F0" : "#F7F8F7");
        let x = L;
        cols.forEach((c, i) => {
          const v = r[c.key];
          const neg = typeof v === "number" && v < 0 && c.kind === "money";
          p.font(total ? "M" : "R").fontSize(7).fillColor(neg ? "#B42318" : "#1F2A28").text(text(c, v), x + 3, y + 3.8, { width: ws[i] - 6, lineBreak: false, ellipsis: true, align: c.kind && c.kind !== "text" ? "right" : "left" });
          x += ws[i];
        });
        y += 14;
      });
      y += 14;
    }
    if (doc.note) { if (y > H - 50) { p.addPage({ size: "A4", layout: "landscape", margin: 0 }); y = 32; } p.font("R").fontSize(7.5).fillColor("#667085").text(doc.note, L, y, { width: CW }); }
    p.end();
  });
}

/** The download as a Response, in the format asked for (?format=csv|xlsx|pdf). */
export async function exportResponse(format: Format, doc: ExportDoc) {
  const name = doc.file.replace(/[^\w.-]+/g, "-");
  const h = (type: string, ext: string) => ({ "Content-Type": type, "Content-Disposition": `attachment; filename="${name}.${ext}"`, "Cache-Control": "no-store" });
  if (format === "xlsx") return new Response(new Uint8Array(await xlsx(doc)), { headers: h("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "xlsx") });
  if (format === "pdf") return new Response(new Uint8Array(await pdf(doc)), { headers: h("application/pdf", "pdf") });
  return new Response(csv(doc), { headers: h("text/csv; charset=utf-8", "csv") });
}
