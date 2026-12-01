// OTP usage report (A4 PDF) for a date range: what OTP cost, and number by number where the codes went.
import path from "node:path";
import PDFDocument from "pdfkit";
import type { otpReport } from "./message-usage.server";

const ASSETS = path.join(process.cwd(), "assets", "invoice");
const C = { ink: "#0B1513", soft: "#4A5753", faint: "#7C8884", rule: "#DCE3E0", tint: "#EEF6F2", green: "#0B5D4B", red: "#B42318", blue: "#2563EB" };
const money = (paise: number) => `₹${(paise / 100).toLocaleString("en-IN", { minimumFractionDigits: paise % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;
const when = (iso: string) => new Date(iso).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
const time = (iso: string) => new Date(iso).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "numeric", minute: "2-digit" });
const day = (iso: string) => new Date(iso).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short" });
/** "1 Dec, 6:07 pm", "1 Dec, 6:07 pm – 6:12 pm" or across days "30 Nov, 9:07 pm – 1 Dec, 9:09 am" */
const span = (a: string, b: string) => a.slice(0, 16) === b.slice(0, 16) ? when(a) : day(a) === day(b) ? `${day(a)}, ${time(a)} – ${time(b)}` : `${when(a)} – ${when(b)}`;
const phoneText = (p: string) => { const d = p.replace(/\D/g, "").slice(-10); return d.length === 10 ? `+91 ${d.slice(0, 5)} ${d.slice(5)}` : p; };

type Row = Awaited<ReturnType<typeof otpReport>>[number];

export function otpReportPdf(d: { store: string; label: string; rows: Row[]; ratePaise: number | null }): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margin: 0, info: { Title: `OTP usage · ${d.store} · ${d.label}`, Author: d.store } });
    const chunks: Buffer[] = [];
    doc.on("data", (c: Buffer) => chunks.push(c)); doc.on("end", () => resolve(Buffer.concat(chunks))); doc.on("error", reject);
    doc.registerFont("R", path.join(ASSETS, "Inter-Regular.otf"));
    doc.registerFont("M", path.join(ASSETS, "Inter-SemiBold.otf"));
    doc.registerFont("B", path.join(ASSETS, "Inter-Bold.otf"));
    const W = 595.28, H = 841.89, L = 36, R = W - 36, CW = R - L;
    const text = (t: string, x: number, y: number, o: PDFKit.Mixins.TextOptions & { font?: string; size?: number; color?: string } = {}) => {
      const { font = "R", size = 8.5, color = C.ink, ...rest } = o;
      doc.font(font).fontSize(size).fillColor(color).text(t, x, y, { lineGap: 1.5, ...rest });
    };

    // Summary
    const rows = d.rows;
    const codes = rows.reduce((a, r) => a + r.sends, 0);
    const paise = rows.reduce((a, r) => a + r.paise, 0);
    const numbers = new Set(rows.map((r) => r.phone)).size;
    const verified = new Set(rows.filter((r) => r.verified).map((r) => r.phone)).size;
    const ordered = new Set(rows.filter((r) => r.orders.some((o) => !o.endsWith("(cancelled)"))).map((r) => r.phone)).size;
    const resends = rows.reduce((a, r) => a + Math.max(0, r.sends - 1), 0);

    text("OTP USAGE REPORT", L, 34, { font: "B", size: 16, color: C.green, characterSpacing: 0.6 });
    text(`${d.store} · ${d.label}`, L, 56, { font: "M", size: 10.5 });
    text(`Made ${when(new Date().toISOString())} · amounts before GST${d.ratePaise ? ` · ${money(d.ratePaise)} per code` : ""}`, L, 72, { size: 8.5, color: C.faint });

    const boxes: [string, string][] = [
      ["OTP cost", money(paise)], ["Codes sent", codes.toLocaleString("en-IN")], ["Mobile numbers", numbers.toLocaleString("en-IN")],
      ["Verified", verified.toLocaleString("en-IN")], ["Placed an order", ordered.toLocaleString("en-IN")], ["Cost per order", ordered ? money(Math.round(paise / ordered)) : "–"],
    ];
    const bw = CW / boxes.length;
    boxes.forEach(([k, v], i) => {
      const x = L + i * bw;
      doc.roundedRect(x + 2, 94, bw - 4, 46, 6).fill(i === 0 ? C.tint : "#F7F8F8");
      text(k, x + 10, 101, { size: 7.5, color: C.soft, width: bw - 20 });
      text(v, x + 10, 116, { font: "B", size: 12.5, width: bw - 20, lineBreak: false, ellipsis: true });
    });

    text("How to read this", L, 154, { font: "M", size: 9.5 });
    const notes = [
      `Every code sent is charged, including resends. ${resends ? `${resends.toLocaleString("en-IN")} of the ${codes.toLocaleString("en-IN")} codes were resends (the customer asked again).` : "No resends in this period."}`,
      "Where: Checkout = verifying the number before placing an order. Login = signing in to the customer account.",
      "Verified = the customer typed a correct code. Order = an order that number placed in this period (or by the next morning).",
      "A number that got codes but never verified or ordered is where OTP money went without a sale.",
    ];
    let y = 170;
    for (const n of notes) { text(`•  ${n}`, L, y, { size: 8.3, color: C.soft, width: CW }); y += doc.heightOfString(`•  ${n}`, { width: CW }) + 3; }
    y += 8;

    // Table
    const cols = [
      { k: "#", w: 22, a: "left" as const }, { k: "Mobile", w: 92, a: "left" as const }, { k: "Where", w: 52, a: "left" as const },
      { k: "Codes", w: 38, a: "center" as const }, { k: "Verified", w: 46, a: "center" as const }, { k: "Order", w: 110, a: "left" as const },
      { k: "When", w: 102, a: "left" as const }, { k: "Cost", w: CW - 22 - 92 - 52 - 38 - 46 - 110 - 102, a: "right" as const },
    ];
    const head = () => {
      doc.rect(L, y, CW, 20).fill(C.green);
      let x = L;
      for (const c of cols) { text(c.k.toUpperCase(), x + 5, y + 6, { font: "M", size: 7, color: "#FFFFFF", width: c.w - 10, align: c.a }); x += c.w; }
      y += 20;
    };
    let page = 1;
    const foot = () => text(`${d.store} · OTP usage · page ${page++}`, L, H - 26, { size: 7, color: C.faint, width: CW, align: "center", lineBreak: false });
    if (!rows.length) { text("No OTP codes were sent in this period.", L, y + 10, { size: 10, color: C.soft }); foot(); doc.end(); return; }
    head();
    rows.forEach((r, i) => {
      const cells = [
        String(i + 1), phoneText(r.phone), r.place, String(r.sends), r.verified ? "Yes" : "No",
        r.orders.length ? r.orders.join(", ") : "No order",
        span(r.firstAt, r.lastAt),
        money(r.paise),
      ];
      const h = Math.max(18, ...cells.map((c, j) => doc.font("R").fontSize(8).heightOfString(c, { width: cols[j].w - 10 }) + 8));
      if (y + h > H - 44) { foot(); doc.addPage({ size: "A4", margin: 0 }); y = 36; head(); }
      if (i % 2) doc.rect(L, y, CW, h).fill("#FAFBFB");
      let x = L;
      cells.forEach((c, j) => {
        const color = j === 4 ? (r.verified ? C.green : C.red) : j === 5 && !r.orders.length ? C.faint : C.ink;
        text(c, x + 5, y + 5, { size: 8, width: cols[j].w - 10, align: cols[j].a, color, font: j === 7 ? "M" : "R" });
        x += cols[j].w;
      });
      y += h;
      doc.moveTo(L, y).lineTo(R, y).lineWidth(0.5).strokeColor(C.rule).stroke();
    });
    y += 8;
    if (y > H - 70) { foot(); doc.addPage({ size: "A4", margin: 0 }); y = 36; }
    doc.rect(L, y, CW, 24).fill(C.tint);
    text(`Total · ${numbers.toLocaleString("en-IN")} numbers · ${codes.toLocaleString("en-IN")} codes`, L + 10, y + 7.5, { font: "M", size: 9 });
    text(money(paise), L, y + 7, { font: "B", size: 10, width: CW - 10, align: "right" });
    foot();
    doc.end();
  });
}
