// Easebuzz hosted checkout, as in Easebuzz's official PHP kit:
// POST {pay}/payment/initiateLink (hash key|txnid|amount|productinfo|firstname|email|udf1..udf10|salt) → access key → {pay}/pay/{key}.
// Return post is signed with the reverse hash salt|status|udf10..udf1|email|firstname|productinfo|amount|txnid|key.
// Status: POST {dashboard}/transaction/v2/retrieve with hash key|txnid|salt.
import crypto from "node:crypto";
import type { StoreGateway } from "~/db.server";
import { emailFor, live, readJson, rupees, toPaise, type GatewayAdapter, type StartContext, type Verification } from "./types";
import type { PayMode } from "../upi-apps";

const sha512 = (s: string) => crypto.createHash("sha512").update(s).digest("hex");
const payBase = (cfg: StoreGateway) => (live(cfg) ? "https://pay.easebuzz.in/" : "https://testpay.easebuzz.in/");
const dashBase = (cfg: StoreGateway) => (live(cfg) ? "https://dashboard.easebuzz.in/" : "https://testdashboard.easebuzz.in/");
const UDF = ["udf1", "udf2", "udf3", "udf4", "udf5", "udf6", "udf7", "udf8", "udf9", "udf10"];

const mapStatus = (s: string): Verification["status"] => {
  const v = s.toLowerCase();
  if (v === "success") return "success";
  if (["failure", "failed", "usercancelled", "dropped", "bounced"].includes(v)) return "failure";
  return "pending";
};

const errText = (j: Record<string, unknown>, status: number) => {
  for (const v of [j.error_desc, j.msg_desc, j.reason, j.message, j.error, j.data, j.raw]) if (typeof v === "string" && v.trim()) return v.slice(0, 300);
  return `HTTP ${status}`;
};

type LinkInput = { txn: string; amountPaise: number; product: string; name: string; email: string; phone: string; returnUrl: string; udf1: string; mode?: PayMode };
/** Easebuzz's names for the options its page shows (show_payment_mode, not part of the hash) */
const SHOW: Record<PayMode, string> = { upi: "UPI", card: "DC,CC", bank: "NB,MW" };
/** Creates the payment at Easebuzz: its access key, and the hosted page that opens it. seamless = for our own UPI buttons. */
export async function easebuzzLink(cfg: StoreGateway, x: LinkInput, seamless = false) {
  const { key, salt } = cfg.creds;
  if (!key || !salt) throw new Error("Easebuzz key and salt are not set");
  const p: Record<string, string> = {
    key, txnid: x.txn, amount: rupees(x.amountPaise), productinfo: x.product.slice(0, 100).replace(/[^\w .,-]/g, ""),
    firstname: x.name.replace(/[^A-Za-z .]/g, "").trim().slice(0, 60) || "Customer",
    email: x.email, phone: x.phone, surl: x.returnUrl, furl: x.returnUrl, udf1: x.udf1,
  };
  const seq = ["key", "txnid", "amount", "productinfo", "firstname", "email", ...UDF];
  p.hash = sha512(`${seq.map((f) => p[f] ?? "").join("|")}|${salt}`);
  if (x.mode) p.show_payment_mode = SHOW[x.mode];
  if (seamless) p.request_flow = "SEAMLESS"; // not part of the hash
  const res = await fetch(`${payBase(cfg)}payment/initiateLink`, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams(p), signal: AbortSignal.timeout(12_000),
  });
  const j = await readJson(res);
  if (Number(j.status) !== 1 || typeof j.data !== "string") throw new Error(`Easebuzz: ${errText(j, res.status)}`);
  return { accessKey: j.data, url: `${payBase(cfg)}pay/${j.data}` };
}

const orderLink = ({ store, order, cfg, txn, amountPaise, returnUrl, mode }: Omit<StartContext, "notifyUrl">, seamless = false) => easebuzzLink(cfg, {
  txn, amountPaise, returnUrl, mode, product: `${store.name} order`, name: order.customer.firstName || "Customer", email: emailFor(order), phone: order.customer.phone, udf1: order.id,
}, seamless);

/**
 * The payment as a "upi://pay?…" link (Easebuzz "UPI Deep Linking": access key with request_flow SEAMLESS, then
 * initiate_seamless_payment with upi_qr + request_mode SUVA). Opens a UPI app straight from our page.
 * Easebuzz has to switch "seamless" on for the account; until then this throws and the hosted page is used.
 */
export async function easebuzzUpiLink(ctx: Omit<StartContext, "notifyUrl">) {
  const { accessKey } = await orderLink(ctx, true);
  const res = await fetch(`${payBase(ctx.cfg)}initiate_seamless_payment/`, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({ access_key: accessKey, payment_mode: "UPI", upi_qr: "true", request_mode: "SUVA" }), signal: AbortSignal.timeout(12_000),
  });
  const j = await readJson(res);
  const link = typeof j.qr_link === "string" ? j.qr_link : "";
  if (!link.startsWith("upi://pay?")) throw new Error(`Easebuzz UPI: ${errText(j, res.status)}`);
  return link;
}

/** Easebuzz posts events as form fields, or as status + data (JSON text). */
export function easebuzzEvent(b: Record<string, unknown>): Record<string, unknown> {
  if (typeof b.data === "string") { try { const d = JSON.parse(b.data); if (d && typeof d === "object") return d as Record<string, unknown>; } catch { /* plain fields */ } }
  if (b.data && typeof b.data === "object") return b.data as Record<string, unknown>;
  return b;
}

export const easebuzz: GatewayAdapter = {
  id: "easebuzz",
  async start(ctx) {
    return { type: "redirect", url: (await orderLink(ctx)).url };
  },
  async verify(cfg, txn) {
    const { key, salt } = cfg.creds;
    if (!key || !salt) throw new Error("Easebuzz key and salt are not set");
    const res = await fetch(`${dashBase(cfg)}transaction/v2/retrieve`, {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({ key, txnid: txn, hash: sha512(`${key}|${txn}|${salt}`) }), signal: AbortSignal.timeout(10_000),
    });
    const j = await readJson(res);
    // The kit returns the gateway's JSON as is; find this transaction wherever it sits
    const found: Record<string, unknown>[] = [];
    const walk = (v: unknown) => {
      if (Array.isArray(v)) return v.forEach(walk);
      if (v && typeof v === "object") {
        const o = v as Record<string, unknown>;
        if (o.txnid === txn && o.status) found.push(o);
        Object.values(o).forEach(walk);
      }
    };
    walk(j);
    const best = found.find((t) => String(t.status).toLowerCase() === "success") ?? found[0];
    if (!best) return { status: "not_found", amountPaise: null, ref: null, raw: j };
    return { status: mapStatus(String(best.status)), amountPaise: toPaise(best.amount), debitedPaise: toPaise(best.net_amount_debit ?? best.amount), ref: best.easepayid ? String(best.easepayid) : null, raw: best };
  },
  fromReturn(cfg, f, txn) {
    const { key, salt } = cfg.creds;
    if (!f.hash || !salt || f.txnid !== txn || f.key !== key) return null;
    const rev = sha512([salt, f.status ?? "", ...[...UDF].reverse().map((u) => f[u] ?? ""), f.email ?? "", f.firstname ?? "", f.productinfo ?? "", f.amount ?? "", f.txnid ?? "", f.key ?? ""].join("|"));
    if (rev !== String(f.hash).toLowerCase()) return null;
    return { status: mapStatus(f.status ?? ""), amountPaise: toPaise(f.amount), debitedPaise: toPaise(f.net_amount_debit ?? f.amount), ref: f.easepayid ?? null, raw: f };
  },
  webhookTxn: (b) => { const t = easebuzzEvent(b).txnid; return typeof t === "string" ? t : null; },
  // POST {dashboard}/transaction/v2/refund, hash key|merchant_refund_id|easebuzz_id|refund_amount|salt
  async refund(cfg, r) {
    const { key, salt } = cfg.creds;
    if (!key || !salt) return { ok: false, error: "Easebuzz key and salt are not set" };
    let id = r.ref;
    if (!id) { const v = await easebuzz.verify(cfg, r.txn); id = v.status === "success" ? v.ref : null; }
    if (!id) return { ok: false, error: "Easebuzz payment not found for this order." };
    const amount = rupees(r.amountPaise);
    const res = await fetch(`${dashBase(cfg)}transaction/v2/refund`, {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({ key, merchant_refund_id: r.refundId, easebuzz_id: id, refund_amount: amount, hash: sha512([key, r.refundId, id, amount, salt].join("|")) }),
      signal: AbortSignal.timeout(15_000),
    });
    const j = await readJson(res);
    if (j.status !== true && Number(j.status) !== 1) return { ok: false, error: errText(j, res.status) };
    return { ok: true, pending: true, ref: j.refund_id ? String(j.refund_id) : null };
  },
  // POST {dashboard}/refund/v1/retrieve, hash key|easebuzz_id|salt
  async refunded(cfg, ref) {
    const { key, salt } = cfg.creds;
    const res = await fetch(`${dashBase(cfg)}refund/v1/retrieve`, {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({ key, easebuzz_id: ref, hash: sha512(`${key}|${ref}|${salt}`) }), signal: AbortSignal.timeout(10_000),
    });
    const raw = await readJson(res);
    let refunded = 0, pending = false;
    const walk = (v: unknown): void => {
      if (Array.isArray(v)) return v.forEach(walk);
      if (!v || typeof v !== "object") return;
      const o = v as Record<string, unknown>;
      if (o.refund_amount != null && o.refund_status != null) {
        const s = String(o.refund_status).toLowerCase();
        if (s === "refunded") refunded += toPaise(o.refund_amount) ?? 0;
        else if (s === "queued" || s === "accepted") pending = true;
        return;
      }
      Object.values(o).forEach(walk);
    };
    walk(raw);
    return { refunded, pending, raw };
  },
  async test(cfg) {
    const v = await easebuzz.verify(cfg, `GPTEST${Date.now()}`);
    const raw = JSON.stringify(v.raw ?? "").toLowerCase();
    if (/invalid|hash mismatch|unauthori[sz]ed|not authorized/.test(raw)) throw new Error("Easebuzz rejected the key or salt");
    return `Easebuzz ${cfg.mode} keys accepted`;
  },
};
