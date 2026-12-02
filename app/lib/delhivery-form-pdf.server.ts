// Delhivery's "Scan Push / Webhook Requirement Document", filled in for one store's Delhivery account.
// The store emails it to lastmile-integration@delhivery.com to have scan push turned on.
import path from "node:path";
import PDFDocument from "pdfkit";

const ASSETS = path.join(process.cwd(), "assets", "invoice");
const C = { ink: "#0B1513", soft: "#4A5753", faint: "#7C8884", rule: "#DCE3E0", head: "#1F3864", fill: "#FFF4B8" };

export type DelhiveryForm = { client: string; endpoint: string; header: string; contact: { name: string; email: string; phone: string } };

const PAYLOAD = `{
  "Shipment": {
    "Status": {
      "Status": "Manifested",
      "StatusDateTime": "2019-01-09T17:10:42.767",
      "StatusType": "UD",
      "StatusLocation": "Chandigarh_Raiprkln_C (Chandigarh)",
      "Instructions": "Manifest uploaded"
    },
    "PickUpDate": "2019-01-09 17:10:42.543",
    "NSLCode": "X-UCI",
    "Sortcode": "IXC/MDP",
    "ReferenceNo": "28",
    "AWB": "XXXXXXXXXXXX"
  }
}`;

export function delhiveryFormPdf(f: DelhiveryForm): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margin: 0, info: { Title: "Scan Push Webhook Requirement Document", Author: f.client } });
    const chunks: Buffer[] = [];
    doc.on("data", (c: Buffer) => chunks.push(c)); doc.on("end", () => resolve(Buffer.concat(chunks))); doc.on("error", reject);
    doc.registerFont("R", path.join(ASSETS, "Inter-Regular.otf"));
    doc.registerFont("M", path.join(ASSETS, "Inter-SemiBold.otf"));
    doc.registerFont("B", path.join(ASSETS, "Inter-Bold.otf"));
    const W = 595.28, H = 841.89, L = 48, CW = W - 96;
    let y = 48;
    const need = (h: number) => { if (y + h > H - 48) { doc.addPage({ size: "A4", margin: 0 }); y = 48; } };
    const head = (t: string) => { need(40); y += 10; doc.font("B").fontSize(11.5).fillColor(C.head).text(t, L, y); y += 20; };
    const line = (t: string, o: { font?: string; color?: string; size?: number } = {}) => {
      doc.font(o.font ?? "R").fontSize(o.size ?? 9.5).fillColor(o.color ?? C.ink);
      const h = doc.heightOfString(t, { width: CW, lineGap: 2 });
      need(h + 4); doc.text(t, L, y, { width: CW, lineGap: 2 }); y += h + 5;
    };
    /** "Label: value" with the value on a yellow mark, like the yellow fields in Delhivery's template. */
    const field = (label: string, value: string) => {
      doc.font("M").fontSize(9.5);
      const lw = doc.widthOfString(`${label}: `);
      doc.font("R");
      const vw = Math.min(doc.widthOfString(value), CW - lw);
      const vh = doc.heightOfString(value, { width: CW - lw });
      need(vh + 6);
      doc.rect(L + lw - 2, y - 1.5, vw + 4, vh + 2).fill(C.fill);
      doc.font("M").fillColor(C.ink).text(`${label}: `, L, y, { lineBreak: false });
      doc.font("R").fillColor(C.ink).text(value, L + lw, y, { width: CW - lw });
      y += vh + 6;
    };

    doc.font("B").fontSize(17).fillColor(C.ink).text("Scan Push / Webhook Requirement Document", L, y); y += 26;
    line(`Client: ${f.client} (Delhivery B2C)`, { color: C.soft });

    head("Account Name");
    field("Dev account name", "No separate test account. Please test on the production account below.");
    field("Prod account name", f.client);

    head("Webhook API details");
    field("Dev API endpoint", f.endpoint);
    field("Header", f.header);
    field("Prod API endpoint", f.endpoint);
    field("Header", f.header);
    line("Content-Type: application/json");

    head("Allowed Method");
    line("POST");

    head("Webhook API Response time");
    field("P99", "about 350 ms");
    line("The endpoint replies 200 straight away and processes the scan afterwards.", { color: C.soft });

    head("Payload");
    field("Default payload", "Yes");
    doc.font("Courier").fontSize(8);
    const ph = doc.heightOfString(PAYLOAD, { width: CW });
    need(ph + 10); doc.fillColor(C.soft).text(PAYLOAD, L + 8, y, { width: CW - 8 }); y += ph + 8;
    field("Custom payload", "No");
    line("Single scan objects and arrays of scan objects are both accepted.", { color: C.soft });

    head("Webhook API response");
    line("200 OK on success. 401 if the Authorization header is missing or wrong.");

    head("IPs to be whitelisted");
    line("No IP whitelisting is needed on our side. Requests are checked by the Authorization header.");

    head("Required shipment scans");
    field("All scans/statuses needed", "Yes");
    line("Forward, return/RTO and reverse: Manifested, In Transit, Pending, Dispatched (OFD), NDR, Delivered, RTO.", { color: C.soft });

    head("Escalation matrix");
    const cols = [50, 130, 190, CW - 370];
    const row = (cells: string[], bold = false, fill?: string) => {
      need(22);
      let x = L;
      cells.forEach((c, i) => {
        if (fill) doc.rect(x, y, cols[i], 20).fill(fill);
        doc.rect(x, y, cols[i], 20).lineWidth(0.6).stroke(C.rule);
        doc.font(bold ? "M" : "R").fontSize(8.5).fillColor(C.ink).text(c, x + 5, y + 6, { width: cols[i] - 10, lineBreak: false, ellipsis: true });
        x += cols[i];
      });
      y += 20;
    };
    row(["Level", "Contact Name", "Email id", "Phone Number"], true, "#EEF1F0");
    row(["L1", f.contact.name, f.contact.email, f.contact.phone]);
    row(["L2", "", "", ""]);
    row(["L3", "", "", ""]);
    doc.end();
  });
}
