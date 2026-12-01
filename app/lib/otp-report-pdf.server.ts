// Messages & OTP report (A4 PDF) for a date range: what OTP and WhatsApp cost, order by order,
// then every OTP number and every WhatsApp message.
import path from "node:path";
import PDFDocument from "pdfkit";
import type { otpReport, waReport } from "./message-usage.server";
import { kindOf } from "./message-usage";

const ASSETS = path.join(process.cwd(), "assets", "invoice");
const C = { ink: "#0B1513", soft: "#4A5753", faint: "#7C8884", rule: "#DCE3E0", tint: "#EEF6F2", green: "#0B5D4B", red: "#B42318" };
const money = (paise: number) => `₹${(paise / 100).toLocaleString("en-IN", { minimumFractionDigits: paise % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;
const when = (iso: string) => new Date(iso).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
const time = (iso: string) => new Date(iso).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "numeric", minute: "2-digit" });
const day = (iso: string) => new Date(iso).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short" });
const span = (a: string, b: string) => a.slice(0, 16) === b.slice(0, 16) ? when(a) : day(a) === day(b) ? `${day(a)}, ${time(a)} – ${time(b)}` : `${when(a)} – ${when(b)}`;
const phoneText = (p: string | null) => { const d = String(p ?? "").replace(/\D/g, "").slice(-10); return d.length === 10 ? `+91 ${d.slice(0, 5)} ${d.slice(5)}` : (p || "—"); };

type OtpRow = Awaited<ReturnType<typeof otpReport>>[number];
type WaRow = Awaited<ReturnType<typeof waReport>>[number];
type Col = { k: string; w: number; a?: "left" | "center" | "right" };
type TRow = { cells: string[]; color?: (string | undefined)[]; bold?: boolean };

export function otpReportPdf(d: { store: string; label: string; rows: OtpRow[]; wa: WaRow[]; ratePaise: number | null }): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margin: 0, info: { Title: `Messages & OTP · ${d.store} · ${d.label}`, Author: d.store } });
    const chunks: Buffer[] = [];
    doc.on("data", (c: Buffer) => chunks.push(c)); doc.on("end", () => resolve(Buffer.concat(chunks))); doc.on("error", reject);
    doc.registerFont("R", path.join(ASSETS, "Inter-Regular.otf"));
    doc.registerFont("M", path.join(ASSETS, "Inter-SemiBold.otf"));
    doc.registerFont("B", path.join(ASSETS, "Inter-Bold.otf"));
    const W = 595.28, H = 841.89, L = 32, R = W - 32, CW = R - L;
    const text = (t: string, x: number, y: number, o: PDFKit.Mixins.TextOptions & { font?: string; size?: number; color?: string } = {}) => {
      const { font = "R", size = 8.5, color = C.ink, ...rest } = o;
      doc.font(font).fontSize(size).fillColor(color).text(t, x, y, { lineGap: 1.5, ...rest });
    };
    let page = 1, y = 32;
    const foot = () => text(`${d.store} · Messages & OTP · ${d.label} · page ${page++}`, L, H - 24, { size: 7, color: C.faint, width: CW, align: "center", lineBreak: false });
    const need = (h: number) => { if (y + h > H - 40) { foot(); doc.addPage({ size: "A4", margin: 0 }); y = 32; return true; } return false; };

    const table = (cols: Col[], rows: TRow[]) => {
      const k = CW / cols.reduce((a, c) => a + c.w, 0);
      const cw = cols.map((c) => c.w * k);
      const head = () => {
        doc.rect(L, y, CW, 18).fill(C.green);
        let x = L;
        cols.forEach((c, i) => { text(c.k.toUpperCase(), x + 4, y + 5.5, { font: "M", size: 6.8, color: "#FFFFFF", width: cw[i] - 8, align: c.a ?? "left" }); x += cw[i]; });
        y += 18;
      };
      need(40); head();
      rows.forEach((r, ri) => {
        const h = Math.max(16, ...r.cells.map((c, j) => doc.font(r.bold ? "M" : "R").fontSize(7.6).heightOfString(c, { width: cw[j] - 8 }) + 7));
        if (need(h)) head();
        if (r.bold) doc.rect(L, y, CW, h).fill(C.tint); else if (ri % 2) doc.rect(L, y, CW, h).fill("#FAFBFB");
        let x = L;
        r.cells.forEach((c, j) => { text(c, x + 4, y + 4, { size: 7.6, width: cw[j] - 8, align: cols[j].a ?? "left", color: r.color?.[j] ?? C.ink, font: r.bold || j === cols.length - 1 ? "M" : "R" }); x += cw[j]; });
        y += h;
        doc.moveTo(L, y).lineTo(R, y).lineWidth(0.4).strokeColor(C.rule).stroke();
      });
      y += 12;
    };
    const section = (title: string, sub: string) => {
      need(70);
      text(title, L, y, { font: "B", size: 11.5, color: C.green }); y += 16;
      text(sub, L, y, { size: 8, color: C.soft, width: CW }); y += doc.heightOfString(sub, { width: CW }) + 7;
    };

    // ---------- totals ----------
    const otpPaise = d.rows.reduce((a, r) => a + r.paise, 0);
    const codes = d.rows.reduce((a, r) => a + r.sends, 0);
    const waPaise = d.wa.reduce((a, r) => a + r.paise, 0);
    const numbers = new Set(d.rows.map((r) => r.phone)).size;

    // ---------- order by order ----------
    type Ord = { name: string; cancelled: boolean; customer: string; phone: string; first: string; otpCodes: number; otpPaise: number; wa: Map<string, number>; waPaise: number };
    const map = new Map<string, Ord>();
    const ord = (o: { id: string; name: string; cancelled: boolean }, at: string, phone: string | null, customer: string | null) => {
      let x = map.get(o.id);
      if (!x) { x = { name: o.name, cancelled: o.cancelled, customer: customer ?? "", phone: phone ?? "", first: at, otpCodes: 0, otpPaise: 0, wa: new Map(), waPaise: 0 }; map.set(o.id, x); }
      if (at < x.first) x.first = at;
      if (!x.customer && customer) x.customer = customer;
      if (!x.phone && phone) x.phone = phone;
      return x;
    };
    const otpNo = { codes: 0, paise: 0 }, waNo = { n: 0, paise: 0 };
    for (const r of d.rows) {
      const o = r.orders.find((x) => !x.cancelled) ?? r.orders[0];
      if (!o) { otpNo.codes += r.sends; otpNo.paise += r.paise; continue; }
      const x = ord(o, r.firstAt, r.phone, null);
      x.otpCodes += r.sends; x.otpPaise += r.paise;
    }
    for (const m of d.wa) {
      if (!m.order) { waNo.n++; waNo.paise += m.paise; continue; }
      const x = ord(m.order, m.at, m.phone, m.customer);
      const label = kindOf(m.type).label;
      x.wa.set(label, (x.wa.get(label) ?? 0) + 1); x.waPaise += m.paise;
    }
    const ords = [...map.values()].sort((a, b) => b.first.localeCompare(a.first));

    // ---------- header ----------
    text("MESSAGES & OTP REPORT", L, y, { font: "B", size: 16, color: C.green, characterSpacing: 0.5 }); y += 22;
    text(`${d.store} · ${d.label}`, L, y, { font: "M", size: 10.5 }); y += 15;
    text(`Made ${when(new Date().toISOString())} · amounts before GST${d.ratePaise ? ` · OTP ${money(d.ratePaise)} per code` : ""}`, L, y, { size: 8, color: C.faint }); y += 18;
    const boxes: [string, string][] = [
      ["Total spent", money(otpPaise + waPaise)], [`OTP · ${codes} codes`, money(otpPaise)], [`WhatsApp · ${d.wa.length} msgs`, money(waPaise)],
      ["Orders", String(ords.length)], ["Per order", ords.length ? money(Math.round((otpPaise + waPaise) / ords.length)) : "–"],
    ];
    const bw = CW / boxes.length;
    boxes.forEach(([k, v], i) => {
      const x = L + i * bw;
      doc.roundedRect(x + 2, y, bw - 4, 44, 6).fill(i === 0 ? C.tint : "#F7F8F8");
      text(k, x + 9, y + 7, { size: 7.3, color: C.soft, width: bw - 18 });
      text(v, x + 9, y + 21, { font: "B", size: 10.5, width: bw - 18, lineBreak: false, ellipsis: true });
    });
    y += 56;
    const notes = [
      "OTP: the first code of a request is charged; the next 2 resends to the same number (within 15 minutes) are free; the 4th send onwards is charged.",
      "Order by order: an order's OTP is the codes its customer's number got during checkout; WhatsApp is every message sent for that order.",
      "Spend with no order (codes that never turned into an order, messages not tied to one) is the last line of the first table.",
    ];
    for (const n of notes) { text(`•  ${n}`, L, y, { size: 7.8, color: C.soft, width: CW }); y += doc.heightOfString(`•  ${n}`, { width: CW }) + 2.5; }
    y += 12;

    // ---------- 1. by order ----------
    section("1 · Order by order", `${ords.length} order${ords.length === 1 ? "" : "s"} with OTP or WhatsApp spend in this period.`);
    const oRows: TRow[] = ords.map((o) => ({
      cells: [
        `${o.name}${o.cancelled ? "\nCancelled" : ""}`, when(o.first), `${o.customer || "—"}\n${phoneText(o.phone)}`,
        o.otpCodes ? `${o.otpCodes} · ${money(o.otpPaise)}` : "—",
        o.wa.size ? `${[...o.wa].map(([k, n]) => (n > 1 ? `${k} ×${n}` : k)).join(", ")} · ${money(o.waPaise)}` : "—",
        money(o.otpPaise + o.waPaise),
      ],
      color: [o.cancelled ? C.red : undefined],
    }));
    if (otpNo.codes || waNo.n) oRows.push({
      cells: ["No order", "—", "Numbers that didn't order / messages not tied to an order", otpNo.codes ? `${otpNo.codes} · ${money(otpNo.paise)}` : "—", waNo.n ? `${waNo.n} msgs · ${money(waNo.paise)}` : "—", money(otpNo.paise + waNo.paise)],
      color: [C.faint, C.faint, C.faint],
    });
    oRows.push({ cells: ["Total", "", "", `${codes} · ${money(otpPaise)}`, `${d.wa.length} msgs · ${money(waPaise)}`, money(otpPaise + waPaise)], bold: true });
    table([{ k: "Order", w: 62 }, { k: "Date", w: 70 }, { k: "Customer", w: 110 }, { k: "OTP (codes · ₹)", w: 70, a: "center" }, { k: "WhatsApp", w: 150 }, { k: "Total", w: 52, a: "right" }], oRows);

    // ---------- 2. OTP by number ----------
    section("2 · OTP number by number", `${numbers} number${numbers === 1 ? "" : "s"}, ${codes} codes (resends included; a free resend costs ₹0).`);
    if (d.rows.length) table(
      [{ k: "#", w: 18 }, { k: "Mobile", w: 78 }, { k: "Where", w: 46 }, { k: "Codes", w: 34, a: "center" }, { k: "Verified", w: 40, a: "center" }, { k: "Order", w: 96 }, { k: "When", w: 96 }, { k: "Cost", w: 42, a: "right" }],
      d.rows.map((r, i) => ({
        cells: [String(i + 1), phoneText(r.phone), r.place, String(r.sends), r.verified ? "Yes" : "No",
          r.orders.length ? r.orders.map((o) => `${o.name}${o.cancelled ? " (cancelled)" : ""}`).join(", ") : "No order", span(r.firstAt, r.lastAt), money(r.paise)],
        color: [undefined, undefined, undefined, undefined, r.verified ? C.green : C.red, r.orders.length ? undefined : C.faint],
      })),
    );
    else { text("No OTP codes in this period.", L, y, { size: 9, color: C.soft }); y += 18; }

    // ---------- 3. WhatsApp message by message ----------
    section("3 · WhatsApp message by message", `${d.wa.length} message${d.wa.length === 1 ? "" : "s"}, ${money(waPaise)}.`);
    if (d.wa.length) table(
      [{ k: "#", w: 18 }, { k: "When", w: 66 }, { k: "Type", w: 92 }, { k: "Order", w: 60 }, { k: "Customer", w: 120 }, { k: "Details", w: 110 }, { k: "Cost", w: 40, a: "right" }],
      d.wa.map((m, i) => ({
        cells: [String(i + 1), when(m.at), kindOf(m.type).label, m.order ? `${m.order.name}${m.order.cancelled ? " (cancelled)" : ""}` : "—",
          `${m.customer ?? ""}${m.customer ? "\n" : ""}${phoneText(m.phone)}`, m.note, money(m.paise)],
        color: [undefined, undefined, undefined, m.order ? undefined : C.faint],
      })),
    );
    else { text("No WhatsApp messages in this period.", L, y, { size: 9, color: C.soft }); y += 18; }
    foot();
    doc.end();
  });
}
