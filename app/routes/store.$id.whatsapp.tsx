// Store's WhatsApp page: verification for Growpefy's WhatsApp number + abandoned cart messages.
import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/node";
import { json } from "@remix-run/node";
import { Form, Link, useActionData, useLoaderData, useNavigation } from "@remix-run/react";
import { and, asc, count, eq } from "drizzle-orm";
import { useRef, useState } from "react";
import { Notice, SubmitButton } from "~/components/ui";
import { db, storeDocuments, stores, teamMembers } from "~/db.server";
import { saveWaAi, handoffIds, waAiOf } from "~/lib/wa-ai.server";
import { aiReady } from "~/lib/ai.server";
import { can, requireStore, requireViewer } from "~/lib/auth.server";
import { storeCode } from "~/lib/store-code";
import { connectOwn, disconnectOwn, ownConnected, ownHealth, saveOwnFollowup } from "~/lib/wa-own.server";
import { clearOwnApproved, createOwnTemplates, ownTemplateStatus } from "~/lib/wa-gp-templates.server";
import { sendAlertTest } from "~/lib/wa-alerts.server";
import { ProductPicker, parsePicked } from "~/components/ProductPicker";
import { storePath } from "~/lib/store-code";
import { Icon } from "~/components/Icons";
import { recoveryStats } from "~/lib/recovery.server";
import { messaging } from "~/lib/rto.server";
import { rupees } from "~/lib/wallet";
import { getWallet, ratesFor } from "~/lib/wallet.server";
import {
  RECOVERY_DEFAULT, VERIFY_DOC_LIMIT, VERIFY_DOC_MAX, VERIFY_DOC_TYPES, VERIFY_LABEL,
  cleanVideoUrl, fmtDelay, recoveryError, resolveRecovery, verifyStatus,
} from "~/lib/whatsapp-gate";

export async function loader({ request, params }: LoaderFunctionArgs) {
  const viewer = await requireViewer(request);
  const store = await requireStore(viewer, params.id);
  const ist = new Date(Date.now() + 5.5 * 3600_000);
  const monthStart = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), 1) - 5.5 * 3600_000);
  const [docs, m, rates, stats] = await Promise.all([
    db.select({ id: storeDocuments.id, filename: storeDocuments.filename, size: storeDocuments.size, createdAt: storeDocuments.createdAt })
      .from(storeDocuments).where(and(eq(storeDocuments.storeId, store.id), eq(storeDocuments.purpose, "wa_verify"))).orderBy(asc(storeDocuments.createdAt)),
    messaging(), getWallet(store.id).then(ratesFor), recoveryStats(store.id, monthStart),
  ]);
  const v = store.waVerify ?? {};
  const w = store.waOwn ?? {};
  const connected = ownConnected(w);
  const health = connected ? await ownHealth(w).catch(() => null) : null;
  const base = (process.env.APP_URL ?? new URL(request.url).origin).replace(/\/+$/, "");
  const team = store.ownerId
    ? (await db.select({ id: teamMembers.id, name: teamMembers.name, storeIds: teamMembers.storeIds }).from(teamMembers)
      .where(and(eq(teamMembers.ownerId, store.ownerId), eq(teamMembers.active, true))))
      .filter((m) => !m.storeIds || m.storeIds.includes(store.id)).map((m) => ({ id: m.id, name: m.name }))
    : [];
  const wai = waAiOf(store);
  const templates = connected ? await ownTemplateStatus(store).catch((e) => ({ error: e instanceof Error ? e.message : "Couldn't read" } as Record<string, string>)) : null;
  return json({
    templates, appBase: base,
    wai: { on: wai.on, handoffMemberIds: handoffIds(wai), info: wai.info, prepayPct: wai.prepayPct ?? 0, products: wai.products ?? [], ready: aiReady(), team },
    storeId: store.id, isAdmin: viewer.role === "admin", canSettings: can(viewer, "settings"),
    confirmAsk: Boolean(store.confirmEnabled && store.confirmWhatsapp && store.waVerify?.status === "approved"),
    own: {
      connected, phoneNumberId: w.phoneNumberId ?? "", wabaId: w.wabaId ?? "", hasToken: Boolean(w.token), hasSecret: Boolean(w.appSecret),
      displayPhone: w.displayPhone ?? "", verifiedName: w.verifiedName ?? "", quality: health?.ok ? health.quality : (w.quality ?? ""),
      healthError: health && !health.ok ? health.error : null, connectedAt: w.connectedAt ?? null, lastWebhookAt: w.lastWebhookAt ?? null,
      webhookUrl: `${base}/webhooks/wa-own/${storeCode(store.id)}`, verifyToken: w.verifyToken ?? "",
      followupTemplate: w.followupTemplate ?? "", followupLang: w.followupLang ?? "en",
      alerts: { on: Boolean(w.alerts?.on), via: w.alerts?.via === "growpefy" ? "growpefy" : "own", since: w.alerts?.since ?? null, products: w.alerts?.products ?? [], banners: w.alerts?.banners ?? {} },
    },
    verify: { status: verifyStatus(v), videoUrl: v.videoUrl ?? "", storeNote: v.storeNote ?? "", adminNote: v.adminNote ?? "", submittedAt: v.submittedAt ?? null },
    docs: docs.map((d) => ({ ...d, createdAt: d.createdAt.toISOString() })),
    recovery: resolveRecovery(store.recovery),
    recoveryReady: Boolean(m.waPhoneNumberId && m.waToken && m.waRecoveryTemplate),
    price: rates.waRecovery ?? 250,
    stats,
  });
}

function sniff(buf: Buffer): string | null {
  if (buf.subarray(0, 4).toString("latin1") === "%PDF") return "application/pdf";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  return null;
}

type Result = { ok: string | null; error: string | null; form: string };

export async function action({ request, params }: ActionFunctionArgs) {
  const viewer = await requireViewer(request);
  const store = await requireStore(viewer, params.id);
  const fd = await request.formData();
  const intent = String(fd.get("intent") ?? "");
  const res = (ok: string | null, error: string | null = null) => json<Result>({ ok, error, form: intent }, { status: error ? 400 : 200 });

  if (intent.startsWith("own")) {
    if (!can(viewer, "settings")) return res(null, "You don't have access to change WhatsApp settings");
    if (intent === "ownConnect") {
      const r = await connectOwn(store, {
        phoneNumberId: String(fd.get("phoneNumberId") ?? ""), wabaId: String(fd.get("wabaId") ?? ""),
        token: String(fd.get("token") ?? ""), appSecret: String(fd.get("appSecret") ?? ""), pin: String(fd.get("pin") ?? ""),
      });
      return r.ok ? res(`Connected ${r.w.verifiedName || ""} ${r.w.displayPhone || ""}. Your inbox is now in the main menu.`.replace(/\s+/g, " ")) : res(null, r.error);
    }
    if (intent === "ownTemplates") {
      if (!can(viewer, "settings")) return res(null, "Only a manager can do this");
      const base = (process.env.APP_URL ?? new URL(request.url).origin).replace(/\/+$/, "");
      const site = store.storefrontDomainStatus === "live" && store.storefrontDomain ? `https://${store.storefrontDomain}` : base;
      try {
        const st = await createOwnTemplates(store, site, `${base}/wa/signup-welcome.jpg`);
        clearOwnApproved(store.id);
        const bad = Object.entries(st).filter(([, v]) => v.startsWith("Error"));
        return bad.length ? res(null, `Some templates couldn't be made: ${bad.map(([k, v]) => `${k}: ${v.replace(/^Error: /, "")}`).join(" · ")}`) : res(`Templates sent to Meta: ${Object.entries(st).map(([k, v]) => `${k} ${v}`).join(" · ")}. Meta usually approves them in minutes.`);
      } catch (e) { return res(null, e instanceof Error ? e.message : "Couldn't create the templates"); }
    }
    if (intent === "ownFollowup") { await saveOwnFollowup(store, String(fd.get("template") ?? ""), String(fd.get("lang") ?? "en")); return res("Follow-up template saved"); }
    if (intent === "ownAlerts") {
      const prev = store.waOwn?.alerts ?? {};
      const on = fd.get("on") === "1";
      const products = parsePicked(fd.get("products")).slice(0, 20);
      if (on && !products.length) return res(null, "Choose at least one product");
      const url = (k: string) => { const v = String(fd.get(k) ?? "").trim(); return /^https:\/\/\S+$/.test(v) ? v.slice(0, 500) : undefined; };
      // Turning on starts from now: older orders never get a burst of messages
      const alerts = { on, via: fd.get("via") === "growpefy" ? "growpefy" as const : "own" as const, since: on && (!prev.on || !prev.since) ? new Date().toISOString() : prev.since, products, banners: { ask: url("bannerAsk"), confirmed: url("bannerConfirmed"), shipped: url("bannerShipped"), ofd: url("bannerOfd") } };
      await db.update(stores).set({ waOwn: { ...(store.waOwn ?? {}), alerts } }).where(eq(stores.id, store.id));
      return res(on ? "Order alerts are on. New orders with these products get the messages." : "Order alerts saved (off)");
    }
    if (intent === "ownWai") {
      const on = fd.get("on") === "1";
      // Several people can share the chats Wai hands over; nobody chosen = the store owner gets them
      const members = fd.getAll("handoff").map((x) => Number(x)).filter((x) => x > 0);
      if (on && !aiReady()) return res(null, "Wai isn't available right now. Contact Growpefy support.");
      await saveWaAi(store, { on, handoffMemberIds: members, info: String(fd.get("info") ?? ""), products: parsePicked(fd.get("waiProducts")), prepayPct: Number(fd.get("prepayPct") ?? 0) || 0 });
      return res(on ? "Wai now answers customers on WhatsApp." : "Saved. Wai won't reply on WhatsApp (off).");
    }
    if (intent === "ownAlertsTest") {
      const r = await sendAlertTest(store, String(fd.get("phone") ?? ""));
      return "error" in r && r.error ? res(null, r.error) : res((r as { ok: string }).ok);
    }
    if (intent === "ownDisconnect") { await disconnectOwn(store); return res("Your WhatsApp number is disconnected. Chats stay in the inbox."); }
  }

  if (intent === "verify") {
    if (store.waVerify?.status === "approved") return res("Your store is already verified");
    if (store.waVerify?.status === "paused") return res(null, "Growpefy's WhatsApp is paused for your store");
    const videoUrl = cleanVideoUrl(String(fd.get("videoUrl") ?? ""));
    if (!videoUrl) return res(null, "Paste the full link to your stock video (https://…). Google Drive, YouTube (unlisted) or Dropbox all work.");
    const storeNote = String(fd.get("storeNote") ?? "").trim().slice(0, 1500);
    if (storeNote.length < 20) return res(null, "Tell us a little about your business: what you sell, where you keep stock, and your monthly orders");
    const files = fd.getAll("docs").filter((f): f is File => f instanceof File && f.size > 0);
    const [{ n }] = await db.select({ n: count() }).from(storeDocuments).where(and(eq(storeDocuments.storeId, store.id), eq(storeDocuments.purpose, "wa_verify")));
    if (Number(n) + files.length > VERIFY_DOC_LIMIT) return res(null, `You can add up to ${VERIFY_DOC_LIMIT} documents`);
    for (const f of files) {
      if (f.size > VERIFY_DOC_MAX) return res(null, `${f.name} is over 5 MB. Upload a smaller photo or PDF.`);
      const buf = Buffer.from(await f.arrayBuffer());
      const mime = sniff(buf);
      if (!mime || !VERIFY_DOC_TYPES.includes(mime)) return res(null, `${f.name}: upload a PDF, JPG, PNG or WEBP file`);
      await db.insert(storeDocuments).values({ storeId: store.id, purpose: "wa_verify", filename: f.name.slice(0, 120) || "document", mime, size: buf.length, data: buf });
    }
    const docs = Number(n) + files.length;
    if (!docs) return res(null, "Add at least one document: GST certificate, purchase invoice, or a photo of your stock or warehouse");
    await db.update(stores).set({ waVerify: { ...store.waVerify, status: "submitted", videoUrl, storeNote, submittedAt: new Date().toISOString() } }).where(eq(stores.id, store.id));
    return res("Sent for review. We usually check within 1 working day.");
  }

  if (intent === "removeDoc") {
    if (store.waVerify?.status === "approved") return res(null, "Your store is verified, documents can't be changed");
    await db.delete(storeDocuments).where(and(eq(storeDocuments.id, Number(fd.get("docId"))), eq(storeDocuments.storeId, store.id)));
    return res("Document removed");
  }

  if (intent === "recovery") {
    const on = fd.get("on") === "on";
    const count = fd.get("count") === "2" ? 2 : 1;
    const delays = [1, 2].slice(0, count).map((i) => {
      const v = Number(fd.get(`d${i}`));
      const unit = String(fd.get(`u${i}`));
      return Math.round(v * (unit === "days" ? 1440 : unit === "hours" ? 60 : 1));
    });
    const err = recoveryError(delays);
    if (err) return res(null, err);
    await db.update(stores).set({ recovery: { on, delays } }).where(eq(stores.id, store.id));
    return res(on ? "Abandoned cart messages are on" : "Abandoned cart messages are off");
  }
  return res(null, "Unknown action");
}

type D = ReturnType<typeof useLoaderData<typeof loader>>;

const CHIP: Record<string, string> = {
  none: "bg-paper-sunk text-ink-soft", submitted: "bg-amber-50 text-amber-800", requested: "bg-orange-50 text-orange-800",
  approved: "bg-emerald-50 text-good", rejected: "bg-red-50 text-bad", paused: "bg-paper-sunk text-ink-soft",
};

export default function WhatsappPage() {
  const d = useLoaderData<typeof loader>();
  const r = useActionData<typeof action>();
  const msg = (form: string) => (r?.form === form ? (r.ok ? <Notice tone="success">{r.ok}</Notice> : r.error ? <Notice tone="error">{r.error}</Notice> : null) : null);
  return (
    <div className="max-w-3xl space-y-5">
      <OwnNumber d={d} msg={msg} />
      <WaiReplies d={d} msg={msg} />
      <Verification d={d} msg={msg} />
      <Recovery d={d} msg={msg} />
    </div>
  );
}

function Verification({ d, msg }: { d: D; msg: (f: string) => React.ReactNode }) {
  const v = d.verify;
  const approved = v.status === "approved";
  const fileRef = useRef<HTMLInputElement>(null);
  const [picked, setPicked] = useState<File[]>([]);
  const [localErr, setLocalErr] = useState<string | null>(null);
  const nav = useNavigation();
  const sending = nav.state !== "idle" && nav.formData?.get("intent") === "verify";
  const pick = (list: FileList | null) => {
    const files = [...(list ?? [])];
    const bad = files.find((f) => f.size > VERIFY_DOC_MAX || !VERIFY_DOC_TYPES.includes(f.type));
    setLocalErr(bad ? `${bad.name}: use a PDF, JPG, PNG or WEBP under 5 MB` : null);
    setPicked(files);
  };
  return (
    <section className="panel overflow-hidden">
      <div className="flex flex-wrap items-start gap-3 border-b border-rule px-5 py-4">
        <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-pine-tint text-xl" aria-hidden>🛡️</span>
        <div className="min-w-0 flex-1">
          <h2 className="flex flex-wrap items-center gap-2 text-[15px] font-semibold">WhatsApp verification
            <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${CHIP[v.status]}`}>{approved ? "✓ " : ""}{VERIFY_LABEL[v.status]}</span></h2>
          <p className="mt-0.5 text-xs leading-relaxed text-ink-soft">Order confirmations, inbox replies and abandoned cart messages go out from Growpefy's WhatsApp number. To keep that number safe for every store, we check each store once before turning messages on.</p>
        </div>
      </div>

      {approved ? (
        <p className="px-5 py-4 text-sm text-good">Your store is verified. WhatsApp messages are on.</p>
      ) : v.status === "paused" ? (
        <p className="px-5 py-4 text-sm text-ink-soft">Messages from Growpefy's WhatsApp number are paused for your store. Connect your own WhatsApp number to send messages from it.</p>
      ) : (
        <Form method="post" encType="multipart/form-data" className="space-y-4 p-5">
          <input type="hidden" name="intent" value="verify" />
          {v.adminNote && (v.status === "requested" || v.status === "rejected") && (
            <Notice tone={v.status === "rejected" ? "error" : "warning"}><b>Message from Growpefy:</b> {v.adminNote}</Notice>
          )}
          {v.status === "submitted" && <Notice tone="info">We've got your details and are checking them. You can still add more below.</Notice>}
          <label className="block">
            <span className="label">Stock video link</span>
            <input name="videoUrl" type="url" inputMode="url" className="input" defaultValue={v.videoUrl} placeholder="https://drive.google.com/…" required />
            <span className="hint">A 1–2 minute video of your stock or warehouse, with today's date written on a paper in the video. Upload to Google Drive (anyone with the link can view) or YouTube (unlisted) and paste the link.</span>
          </label>
          <label className="block">
            <span className="label">About your business</span>
            <textarea name="storeNote" rows={3} className="input" defaultValue={v.storeNote} placeholder="What you sell, where you keep stock, how many orders a month, since when" required />
          </label>
          <div>
            <span className="label">Documents</span>
            {d.docs.length > 0 && (
              <ul className="mb-2 divide-y divide-rule rounded-lg border border-rule">
                {d.docs.map((doc) => (
                  <li key={doc.id} className="flex items-center gap-2 px-3 py-2 text-sm">
                    <a href={`/dashboard/store-doc/${doc.id}`} target="_blank" rel="noreferrer" className="min-w-0 flex-1 truncate underline-offset-2 hover:underline">📄 {doc.filename}</a>
                    <span className="num text-xs text-ink-faint">{Math.ceil(doc.size / 1024)} KB</span>
                    <button form={`rm-${doc.id}`} className="btn-quiet text-xs text-bad">Remove</button>
                  </li>
                ))}
              </ul>
            )}
            <input ref={fileRef} type="file" name="docs" multiple accept=".pdf,.jpg,.jpeg,.png,.webp,application/pdf,image/jpeg,image/png,image/webp" className="sr-only" id="wa-docs" onChange={(e) => pick(e.target.files)} />
            <label htmlFor="wa-docs" className="flex cursor-pointer flex-col items-center justify-center gap-1 rounded-xl border-2 border-dashed border-rule-strong px-4 py-5 text-center transition hover:border-brand hover:bg-pine-tint/30">
              <span className="text-sm font-medium">{picked.length ? `${picked.length} file${picked.length === 1 ? "" : "s"} selected` : "Choose files"}</span>
              <span className="text-xs text-ink-faint">GST certificate, purchase invoices, brand or trademark papers, stock photos · PDF / JPG / PNG, up to 5 MB each</span>
            </label>
            {picked.length > 0 && <p className="mt-1 truncate text-xs text-ink-soft">{picked.map((f) => f.name).join(", ")}</p>}
            {localErr && <p className="mt-1 text-xs text-bad">{localErr}</p>}
          </div>
          {msg("verify")}
          {msg("removeDoc")}
          <div className="flex justify-end">
            <button className="btn-primary" disabled={sending || Boolean(localErr)}>{sending ? "Sending…" : v.status === "none" ? "Send for verification" : "Send again"}</button>
          </div>
        </Form>
      )}
      {d.docs.map((doc) => (
        <Form key={doc.id} method="post" id={`rm-${doc.id}`} className="hidden"><input type="hidden" name="intent" value="removeDoc" /><input type="hidden" name="docId" value={doc.id} /></Form>
      ))}
    </section>
  );
}

const split = (min: number) => (min % 1440 === 0 ? { v: min / 1440, u: "days" } : min % 60 === 0 ? { v: min / 60, u: "hours" } : { v: min, u: "minutes" });

function Recovery({ d, msg }: { d: D; msg: (f: string) => React.ReactNode }) {
  const [on, setOn] = useState(d.recovery.on);
  const [count, setCount] = useState(d.recovery.delays.length === 2 ? 2 : 1);
  const delays = [...d.recovery.delays, ...(d.recovery.delays.length < 2 ? [24 * 60] : [])];
  const verified = d.verify.status === "approved";
  return (
    <Form method="post" className="panel space-y-4 p-5">
      <input type="hidden" name="intent" value="recovery" />
      <div className="flex items-center gap-4">
        <span className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl text-xl ${on ? "bg-pine-tint" : "bg-paper-sunk grayscale"}`} aria-hidden>🛒</span>
        <div className="min-w-0 flex-1">
          <p className="flex flex-wrap items-center gap-2 font-semibold">Abandoned cart messages
            <span className="rounded-full bg-pine-tint px-2 py-0.5 text-[10px] font-semibold text-pine">{rupees(d.price)}/msg · from wallet</span></p>
          <p className="text-xs text-ink-soft">A WhatsApp reminder with a link back to their cart, when a customer leaves checkout after entering their number.</p>
        </div>
        <label className="relative inline-flex shrink-0 cursor-pointer items-center" aria-label="Abandoned cart messages">
          <input type="checkbox" name="on" checked={on} onChange={(e) => setOn(e.target.checked)} className="peer sr-only" />
          <span aria-hidden className={`h-6 w-10 rounded-full transition peer-focus-visible:ring-2 peer-focus-visible:ring-brand ${on ? "bg-brand" : "bg-rule-strong"}`} />
          <span aria-hidden className={`absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition-all ${on ? "left-[18px]" : "left-0.5"}`} />
        </label>
      </div>

      {!verified && <Notice tone="warning">Messages start once your store is verified above. You can set this up now.</Notice>}
      {verified && !d.recoveryReady && <Notice tone="info">{d.isAdmin ? <>Add the abandoned cart template in <Link className="underline" to="/dashboard/wallets">All wallets → Settings → Messaging</Link>.</> : "Abandoned cart messages are being set up by Growpefy. Your settings are saved."}</Notice>}

      <div className={`space-y-3 ${on ? "" : "pointer-events-none opacity-60"}`}>
        <div className="inline-flex rounded-lg border border-rule-strong bg-surface p-0.5" role="radiogroup" aria-label="Number of messages">
          {[1, 2].map((n) => (
            <label key={n} className={`cursor-pointer rounded-md px-3 py-1.5 text-sm ${count === n ? "bg-ink font-medium text-white" : "text-ink-soft"}`}>
              <input type="radio" name="count" value={n} checked={count === n} onChange={() => setCount(n)} className="sr-only" />{n === 1 ? "1 message" : "2 messages"}
            </label>
          ))}
        </div>
        {[1, 2].slice(0, count).map((i) => {
          const s = split(delays[i - 1] ?? RECOVERY_DEFAULT[0]);
          return (
            <div key={i} className="flex flex-wrap items-center gap-2 rounded-xl border border-rule px-4 py-3 text-sm">
              <span className="w-24 font-medium">Message {i}</span>
              <span className="text-ink-soft">send</span>
              <input name={`d${i}`} type="number" min={1} step={1} defaultValue={s.v} className="input h-9 w-20 text-center" aria-label={`Message ${i} delay`} />
              <select name={`u${i}`} defaultValue={s.u} className="input h-9 w-auto py-0 pr-8" aria-label={`Message ${i} unit`}>
                <option value="minutes">minutes</option><option value="hours">hours</option><option value="days">days</option>
              </select>
              <span className="text-ink-soft">after the customer leaves</span>
            </div>
          );
        })}
        <p className="text-xs text-ink-faint">First message: 15 minutes to 24 hours. Second: at least 1 hour after the first, within 3 days. Customers who order in between get nothing more.</p>
      </div>

      <div className="grid grid-cols-2 gap-3 rounded-xl bg-paper px-4 py-3 text-sm">
        <div><p className="text-xs text-ink-soft">Customers messaged this month</p><p className="num text-lg font-semibold">{d.stats.messaged}</p></div>
        <div><p className="text-xs text-ink-soft">Came back and ordered</p><p className="num text-lg font-semibold text-good">{d.stats.recovered}</p></div>
      </div>

      <div className="flex flex-wrap items-center justify-end gap-3 border-t border-rule pt-4">
        <div className="mr-auto min-w-0 text-sm">{msg("recovery")}</div>
        <SubmitButton intent="recovery" className="btn-primary h-9 px-4 text-sm" busyText="Saving">Save</SubmitButton>
      </div>
      <p className="sr-only">{d.recovery.delays.map(fmtDelay).join(", ")}</p>
    </Form>
  );
}

const QUALITY: Record<string, [string, string]> = { GREEN: ["High", "bg-emerald-50 text-good"], YELLOW: ["Medium", "bg-amber-50 text-amber-800"], RED: ["Low", "bg-red-50 text-bad"] };

function CopyField({ label, value }: { label: string; value: string }) {
  const [done, setDone] = useState(false);
  return (
    <div>
      <p className="mb-1 text-xs font-medium text-ink-soft">{label}</p>
      <div className="flex items-center gap-2 rounded-lg border border-rule bg-paper px-3 py-2">
        <code className="min-w-0 flex-1 truncate text-[12.5px]">{value}</code>
        <button type="button" onClick={() => { void navigator.clipboard?.writeText(value); setDone(true); setTimeout(() => setDone(false), 1500); }}
          className="shrink-0 text-xs font-medium text-pine hover:underline">{done ? "Copied" : "Copy"}</button>
      </div>
    </div>
  );
}

function OwnNumber({ d, msg }: { d: D; msg: (f: string) => React.ReactNode }) {
  const o = d.own;
  const [editing, setEditing] = useState(!o.connected);
  const q = QUALITY[o.quality ?? ""] ?? null;
  const since = (iso: string | null) => (iso ? new Date(iso).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }) : "");
  return (
    <section className="panel overflow-hidden">
      <div className="flex flex-wrap items-start gap-3 border-b border-rule px-5 py-4">
        <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-[#25D366] text-white" aria-hidden><Icon name="chat" className="h-5 w-5" /></span>
        <div className="min-w-0 flex-1">
          <h2 className="font-semibold">Your own WhatsApp number</h2>
          <p className="mt-0.5 text-sm text-ink-soft">Connect your WhatsApp Business number. Customers who message it show up in your inbox, and you reply from your own number.</p>
        </div>
        {o.connected
          ? <span className="rounded-full bg-emerald-50 px-2.5 py-1 text-xs font-semibold text-good">Connected</span>
          : <span className="rounded-full bg-paper-sunk px-2.5 py-1 text-xs font-semibold text-ink-soft">Not connected</span>}
      </div>
      <div className="space-y-4 p-5">
        {msg("ownConnect")}{msg("ownDisconnect")}{msg("ownFollowup")}{msg("ownAlerts")}{msg("ownAlertsTest")}
        {o.connected && (
          <div className="grid gap-3 sm:grid-cols-3">
            <div className="rounded-xl border border-rule p-3">
              <p className="text-xs text-ink-faint">Number</p>
              <p className="num mt-0.5 font-semibold">{o.displayPhone || o.phoneNumberId}</p>
              {o.verifiedName && <p className="truncate text-xs text-ink-soft">{o.verifiedName}</p>}
            </div>
            <div className="rounded-xl border border-rule p-3">
              <p className="text-xs text-ink-faint">Quality rating</p>
              {q ? <span className={`mt-1 inline-block rounded-full px-2 py-0.5 text-xs font-semibold ${q[1]}`}>{q[0]}</span> : <p className="mt-0.5 text-sm text-ink-soft">Not rated yet</p>}
              {o.healthError && <p className="mt-1 text-xs text-bad">{o.healthError}</p>}
            </div>
            <div className="rounded-xl border border-rule p-3">
              <p className="text-xs text-ink-faint">Messages arriving</p>
              {o.lastWebhookAt
                ? <p className="mt-0.5 text-sm font-medium text-good">Yes · last {since(o.lastWebhookAt)}</p>
                : <p className="mt-0.5 text-sm font-medium text-amber-700">Waiting for the first message. Finish step 2 below.</p>}
            </div>
          </div>
        )}

        <details className="group rounded-xl border border-rule" open={!o.lastWebhookAt}>
          <summary className="flex cursor-pointer list-none items-center justify-between px-4 py-3 text-sm font-semibold">
            How to connect <Icon name="chevron" className="h-4 w-4 transition group-open:rotate-180" />
          </summary>
          <ol className="list-decimal space-y-2 px-4 pb-4 pl-9 text-sm text-ink-soft">
            <li>In <a href="https://developers.facebook.com/apps" target="_blank" rel="noreferrer" className="font-medium text-pine hover:underline">Meta for Developers</a>, create a Business app and add the <b>WhatsApp</b> product. Add your number under WhatsApp → API Setup.</li>
            <li>In WhatsApp → Configuration → Webhook, paste the <b>Callback URL</b> and <b>Verify token</b> below, then subscribe to the <b>messages</b> field.</li>
            <li>In Business Settings → System users, make a permanent token with <b>whatsapp_business_messaging</b> and <b>whatsapp_business_management</b>.</li>
            <li>Paste the Phone number ID, WhatsApp Business Account ID, token and App secret (App settings → Basic) here and press Connect.</li>
          </ol>
          {o.verifyToken
            ? <div className="grid gap-3 border-t border-rule p-4 sm:grid-cols-2"><CopyField label="Callback URL" value={o.webhookUrl} /><CopyField label="Verify token" value={o.verifyToken} /></div>
            : <p className="border-t border-rule px-4 py-3 text-xs text-ink-faint">The Callback URL and Verify token appear here after you press Connect once.</p>}
        </details>

        {d.canSettings && (editing ? (
          <Form method="post" className="space-y-3" autoComplete="off">
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block"><span className="mb-1 block text-xs font-medium text-ink-soft">Phone number ID</span>
                <input name="phoneNumberId" defaultValue={o.phoneNumberId} inputMode="numeric" className="input num" placeholder="e.g. 1234567890123" required /></label>
              <label className="block"><span className="mb-1 block text-xs font-medium text-ink-soft">WhatsApp Business Account ID</span>
                <input name="wabaId" defaultValue={o.wabaId} inputMode="numeric" className="input num" placeholder="e.g. 1098765432109" required /></label>
              <label className="block"><span className="mb-1 block text-xs font-medium text-ink-soft">Permanent access token</span>
                <input name="token" type="password" className="input" placeholder={o.hasToken ? "Saved · leave empty to keep" : "EAAG…"} required={!o.hasToken} /></label>
              <label className="block"><span className="mb-1 block text-xs font-medium text-ink-soft">App secret</span>
                <input name="appSecret" type="password" className="input" placeholder={o.hasSecret ? "Saved · leave empty to keep" : "32 letters and numbers"} required={!o.hasSecret} /></label>
              <label className="block"><span className="mb-1 block text-xs font-medium text-ink-soft">Two-step verification PIN (only if asked)</span>
                <input name="pin" inputMode="numeric" maxLength={6} className="input" placeholder="6 digits, to register the number for sending" autoComplete="off" /></label>
            </div>
            <p className="text-xs text-ink-faint">The token and app secret are stored encrypted and are never shown again. Meta bills your WhatsApp account directly for messages from your number.</p>
            <div className="flex gap-2">
              <SubmitButton intent="ownConnect">{o.connected ? "Save & check" : "Connect"}</SubmitButton>
              {o.connected && <button type="button" onClick={() => setEditing(false)} className="btn-secondary">Cancel</button>}
            </div>
          </Form>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <Link to={`/store/${storeCode(d.storeId)}/inbox`} className="btn-primary"><Icon name="inbox" className="h-4 w-4" />Open inbox</Link>
            <button type="button" onClick={() => setEditing(true)} className="btn-secondary">Change details</button>
            <Form method="post" onSubmit={(e) => { if (!confirm("Disconnect your WhatsApp number? Chats stay, but new messages stop arriving.")) e.preventDefault(); }}>
              <input type="hidden" name="intent" value="ownDisconnect" />
              <button type="submit" className="btn-secondary text-bad">Disconnect</button>
            </Form>
          </div>
        ))}

        {o.connected && d.canSettings && <OrderAlerts d={d} />}

        {o.connected && d.canSettings && (
          <Form method="post" className="rounded-xl border border-rule p-4">
            <p className="text-sm font-semibold">Follow-up template</p>
            <p className="mt-0.5 text-xs text-ink-soft">After 24 hours WhatsApp only lets you send an approved template. Make one with no variables in WhatsApp Manager (for example: "Hi, we tried to reach you about your order. Please reply to continue.") and enter its name.</p>
            <div className="mt-3 flex flex-wrap items-end gap-2">
              <label className="min-w-[200px] flex-1"><span className="mb-1 block text-xs font-medium text-ink-soft">Template name</span>
                <input name="template" defaultValue={o.followupTemplate} className="input" placeholder="order_followup" /></label>
              <label className="w-24"><span className="mb-1 block text-xs font-medium text-ink-soft">Language</span>
                <input name="lang" defaultValue={o.followupLang} className="input" placeholder="en" /></label>
              <SubmitButton intent="ownFollowup">Save</SubmitButton>
            </div>
          </Form>
        )}
      </div>
    </section>
  );
}

/** Order alerts from the store's own number: on/off, which products, a banner for each photo message, and a test. */
function OrderAlerts({ d }: { d: D }) {
  const a = d.own.alerts;
  const [on, setOn] = useState(a.on);
  const steps = [
    ...(d.confirmAsk ? [{ k: "Confirm or cancel", when: "Right after the order is placed, with Confirm and Cancel buttons", banner: "bannerAsk", url: a.banners.ask ?? null }] : []),
    { k: "Confirmed", when: "When the order is confirmed (call, or paid online)", banner: "bannerConfirmed", url: a.banners.confirmed },
    { k: "Shipped", when: "When the courier picks it up, with tracking", banner: "bannerShipped", url: a.banners.shipped },
    { k: "In your city", when: "Once, when it reaches the delivery centre", banner: null, url: null },
    { k: "Out for delivery", when: "When it goes out: keep cash ready, pick up the call", banner: "bannerOfd", url: a.banners.ofd },
    { k: "Did you get it?", when: "At 4 pm (at least 2 h after going out) if not delivered yet, with 5 reply buttons", banner: null, url: null },
  ];
  return (
    <div className="rounded-xl border border-rule p-4">
      <Form method="post">
        <div className="flex flex-wrap items-start gap-3">
          <div className="min-w-0 flex-1">
            <p className="text-sm font-semibold">Order alerts on WhatsApp</p>
            <p className="mt-0.5 text-xs text-ink-soft">Sent from your number between 8 am and 8 pm, once each. Nothing for NDR or delivered (your courier sends those). Only orders that contain a product you choose below.</p>
          </div>
          <label className="flex cursor-pointer items-center gap-2 text-sm font-medium">
            <input type="checkbox" name="on" value="1" checked={on} onChange={(e) => setOn(e.target.checked)} className="h-4 w-4 accent-[#1f8f5f]" />{on ? "On" : "Off"}
          </label>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 rounded-lg bg-paper px-3 py-2 text-[12.5px]">
          <span className="font-medium text-ink-soft">Send from</span>
          <label className="flex cursor-pointer items-center gap-1.5"><input type="radio" name="via" value="own" defaultChecked={a.via !== "growpefy"} className="accent-[#1f8f5f]" />My WhatsApp number</label>
          <label className="flex cursor-pointer items-center gap-1.5"><input type="radio" name="via" value="growpefy" defaultChecked={a.via === "growpefy"} className="accent-[#1f8f5f]" />Growpefy's number (until mine is approved)</label>
          <span className="w-full text-[11.5px] text-ink-faint">Growpefy's number: messages show "Growpefy" with your store's name inside; each message is charged to your wallet (order update / inbox reply rate). Wai also replies from the number the customer wrote to.</span>
        </div>
        <div className="mt-3">
          <span className="mb-1 block text-xs font-medium text-ink-soft">Send for orders containing</span>
          <ProductPicker storeId={d.storeId} name="products" initial={a.products} placeholder="Search your products" />
        </div>
        <ol className="mt-3 divide-y divide-rule rounded-lg border border-rule">
          {steps.map((s, i) => (
            <li key={s.k} className="flex flex-wrap items-center gap-3 px-3 py-2.5">
              <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-paper-sunk text-[11px] font-semibold">{i + 1}</span>
              <span className="min-w-0 flex-1"><span className="block text-[13px] font-medium">{s.k}</span><span className="block text-[11.5px] text-ink-soft">{s.when}</span></span>
              {s.banner ? <BannerField storeId={d.storeId} name={s.banner} initial={s.url ?? ""} /> : <span className="text-[11.5px] text-ink-faint">Text only</span>}
            </li>
          ))}
        </ol>
        <p className="mt-2 text-[11.5px] text-ink-faint">Banners: 1200 × 628 px, JPG or PNG. Without one, the product photo is used.</p>
        {d.own.connected && (
          <div className="mt-3 rounded-lg bg-paper px-3 py-2.5 text-[12.5px]">
            <div className="flex flex-wrap items-center gap-2">
              <span className="min-w-0 flex-1 font-medium">Message templates on your number</span>
              {d.canSettings && <button type="submit" name="intent" value="ownTemplates" formNoValidate className="btn-secondary h-8 px-3 text-[12.5px]">Create all templates</button>}
            </div>
            <p className="mt-1 text-[11.5px] text-ink-soft">One tap makes all 13 message templates on your WhatsApp account: the 5 order alerts, the Confirm / Cancel ask after an order, the order-permission ask, the abandoned-checkout Place order message, and Wai's 5 messages (call not answered, wrong number, follow-up reminder, failed delivery, parcel going back). Meta reviews them, usually within minutes. Each message goes from your number as soon as its template is approved (until then, from Growpefy's).</p>
            {d.templates && (d.templates.error
              ? <p className="mt-1 text-[11.5px] text-bad">{d.templates.error}</p>
              : <ul className="mt-1.5 flex flex-wrap gap-1.5">{["fp_order_confirm_ask", "fp_order_confirmed", "fp_order_shipped", "fp_order_in_city", "fp_out_for_delivery", "fp_ofd_check", "fp_order_permission", "fp_cart_recover"].map((n) => (
                  <li key={n} className={`rounded-full px-2 py-0.5 text-[11px] ${d.templates![n]?.startsWith("APPROVED") ? "bg-emerald-50 text-good" : d.templates![n] ? "bg-amber-50 text-[#8a5a00]" : "bg-paper-sunk text-ink-faint"}`}>{n} · {d.templates![n] ?? "not made"}</li>))}</ul>)}
          </div>
        )}
        <div className="mt-3 flex justify-end"><SubmitButton intent="ownAlerts">Save</SubmitButton></div>
      </Form>
      <Form method="post" className="mt-3 flex flex-wrap items-end gap-2 border-t border-rule pt-3">
        <label className="min-w-[180px] flex-1"><span className="mb-1 block text-xs font-medium text-ink-soft">Send all of them to my number as a test</span>
          <input name="phone" inputMode="numeric" maxLength={14} placeholder="10-digit mobile" className="input" /></label>
        <SubmitButton intent="ownAlertsTest">Send test</SubmitButton>
      </Form>
    </div>
  );
}

function BannerField({ storeId, name, initial }: { storeId: number; name: string; initial: string }) {
  const [url, setUrl] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const pick = async (f: File | undefined) => {
    if (!f) return;
    setBusy(true); setErr("");
    try {
      const r = await fetch(`${storePath(storeId)}/media`, { method: "POST", body: f, headers: { "Content-Type": f.type, "X-File-Name": encodeURIComponent(f.name) } });
      const j = (await r.json()) as { url?: string; error?: string };
      if (j.url) setUrl(j.url); else setErr(j.error ?? "Upload failed");
    } catch { setErr("Upload failed"); } finally { setBusy(false); }
  };
  return (
    <span className="flex items-center gap-2">
      <input type="hidden" name={name} value={url} />
      {url ? <img src={url} alt="" className="h-10 w-[76px] rounded object-cover shadow-[0_0_0_1px_#e3e3e3]" /> : <span className="flex h-10 w-[76px] items-center justify-center rounded bg-paper-sunk text-[10.5px] text-ink-faint">Product photo</span>}
      <label className="cursor-pointer text-[12px] font-medium text-[#005bd3] hover:underline">{busy ? "Uploading…" : url ? "Change" : "Upload banner"}
        <input type="file" accept="image/jpeg,image/png" className="hidden" disabled={busy} onChange={(e) => void pick(e.target.files?.[0])} /></label>
      {url && !busy && <button type="button" onClick={() => setUrl("")} className="text-[12px] text-ink-faint hover:text-bad">Remove</button>}
      {err && <span className="text-[11px] text-bad">{err}</span>}
    </span>
  );
}

const INFO_PLACEHOLDER = `Warranty: 1 year
Delivery: 3-7 days through our delivery partner. Cash on delivery available.
Returns / replacement / warranty claims: from the delivery partner's app after the product is delivered.
How to connect the watch: …
Anything else customers often ask.`;

/** Wai answers customers on the store's own WhatsApp number. */
function WaiReplies({ d, msg }: { d: D; msg: (f: string) => React.ReactNode }) {
  const w = d.wai;
  const [on, setOn] = useState(w.on);
  return (
    <section className="panel overflow-hidden">
      <Form method="post" className="space-y-4 p-4">
        <div className="flex flex-wrap items-start gap-3">
          <img src="/wai-96.png" alt="" className="h-9 w-9 rounded-lg" />
          <div className="min-w-0 flex-1">
            <h2 className="text-[14px] font-semibold">Wai answers customers on WhatsApp</h2>
            <p className="mt-0.5 text-[12.5px] text-ink-soft">24×7 replies to customers who message your number: product questions from your product pages, their order status, and the photos & videos you added on each product. Free on Meta's side (replies within 24 h of their message).</p>
          </div>
          <label className="flex cursor-pointer items-center gap-2 text-sm font-medium">
            <input type="checkbox" name="on" value="1" checked={on} onChange={(e) => setOn(e.target.checked)} className="h-4 w-4 accent-[#1f8f5f]" disabled={!d.canSettings} />{on ? "On" : "Off"}
          </label>
        </div>
        {!w.ready && <Notice tone="error">Wai isn't available right now. Contact Growpefy support.</Notice>}
        <div>
          <span className="mb-1 block text-xs font-medium text-ink-soft">Chats Wai hands over go to</span>
          {!w.team.length && <span className="block text-[13px] text-ink-soft">You (the store owner). Add team members in Team & access to share them.</span>}
          <span className="flex flex-wrap gap-2">
            {w.team.map((m) => (
              <label key={m.id} className="flex cursor-pointer items-center gap-1.5 rounded-lg border border-rule px-2.5 py-1.5 text-[13px] has-[:checked]:border-[#1f8f5f] has-[:checked]:bg-[#ecfdf3]">
                <input type="checkbox" name="handoff" value={m.id} defaultChecked={w.handoffMemberIds.includes(m.id)} className="h-3.5 w-3.5 accent-[#1f8f5f]" disabled={!d.canSettings} />{m.name}
              </label>
            ))}
          </span>
          <span className="mt-1 block text-[11.5px] text-ink-faint">Pick one or more people (each chat goes to one of them). Pick nobody and the chats come to you, the store owner. Wai hands over when the customer wants to buy, asks for a call, is upset, has a return or warranty problem, keeps going off-topic or repeats a question. They see it in the inbox; Wai stays quiet in that chat until they tap "Done".</span>
        </div>
        <div>
          <span className="mb-1 block text-xs font-medium text-ink-soft">Products Wai talks about</span>
          <ProductPicker storeId={d.storeId} name="waiProducts" initial={w.products} placeholder="Search your products (empty = your order-alert products)" />
          <span className="mt-1 block text-[11.5px] text-ink-faint">The first one is treated as your main product when a customer doesn't say which. Up to 20.</span>
        </div>
        <label className="block">
          <span className="mb-1 block text-xs font-medium text-ink-soft">Store info for Wai (warranty, returns, delivery, how-tos) · <Link to="../wai-training" relative="path" className="text-pine underline">Wai training: what Wai has been taught</Link></span>
          <textarea name="info" defaultValue={w.info} rows={8} maxLength={6000} placeholder={INFO_PLACEHOLDER} className="input text-[13px] leading-relaxed" disabled={!d.canSettings} />
          <span className="mt-1 block text-[11.5px] text-ink-faint">Wai says only what's written here and on your product pages. It never invents features, offers or dates, and never shares purchase prices.</span>
        </label>
        <label className="block">
          <span className="mb-1 block text-xs font-medium text-ink-soft">Extra discount to pay online (Cash-on-delivery orders), %</span>
          <input name="prepayPct" type="number" min={0} max={90} step={1} defaultValue={w.prepayPct || ""} placeholder="0 = off" className="input w-28 text-[13px]" disabled={!d.canSettings} />
          <span className="mt-1 block text-[11.5px] text-ink-faint">Wai offers it only when the customer asks for a discount or says the price is high. It sends a pay-now link for their order (before it ships); once they pay, the same order becomes paid at the lower amount.</span>
        </label>
        {msg("ownWai")}
        {d.canSettings && <div className="flex justify-end"><SubmitButton intent="ownWai">Save</SubmitButton></div>}
      </Form>
      {d.canSettings && w.ready && <TryWai storeId={d.storeId} />}
    </section>
  );
}

/** Chat with Wai as a customer would, before turning it on. Nothing is sent on WhatsApp. */
function TryWai({ storeId }: { storeId: number }) {
  const [turns, setTurns] = useState<{ role: "user" | "assistant"; text: string; actions?: string[] }[]>([]);
  const [text, setText] = useState("");
  const [phone, setPhone] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const ask = async () => {
    const t = text.trim();
    if (!t || busy) return;
    const next = [...turns, { role: "user" as const, text: t }];
    setTurns(next); setText(""); setBusy(true); setErr(null);
    try {
      const r = await fetch(`/api/wa-ai-try/${storeCode(storeId)}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ history: next.map(({ role, text }) => ({ role, text })), phone }) });
      const j = (await r.json()) as { text?: string; actions?: string[]; error?: string };
      if (j.error) setErr(j.error);
      else setTurns([...next, { role: "assistant", text: j.text || "(no text reply)", actions: j.actions }]);
    } catch { setErr("Couldn't reach Wai. Try again."); } finally { setBusy(false); }
  };
  return (
    <div className="border-t border-rule bg-paper/60 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[13px] font-semibold">Try Wai <span className="font-normal text-ink-faint">· chat like a customer; nothing is sent on WhatsApp</span></p>
        <div className="flex items-center gap-2">
          <input value={phone} onChange={(e) => setPhone(e.target.value)} inputMode="numeric" maxLength={14} placeholder="Customer's mobile (optional, for orders)" className="input h-8 w-[260px] text-[12px]" />
          {turns.length > 0 && <button type="button" className="text-[12px] text-ink-soft underline" onClick={() => { setTurns([]); setErr(null); }}>Clear</button>}
        </div>
      </div>
      {turns.length > 0 && (
        <div className="mt-3 max-h-[380px] space-y-2 overflow-y-auto rounded-xl bg-[#f4f1ec] p-3">
          {turns.map((t, i) => (
            <div key={i} className={`flex ${t.role === "user" ? "justify-end" : "justify-start"}`}>
              <div className={`max-w-[80%] whitespace-pre-wrap rounded-xl px-3 py-2 text-[13px] shadow-sm ${t.role === "user" ? "bg-[#d9fdd3]" : "bg-white"}`}>
                {t.text}
                {t.actions?.map((a, j) => <p key={j} className="mt-1.5 rounded bg-paper px-2 py-1 text-[11.5px] text-ink-soft">↳ {a}</p>)}
              </div>
            </div>
          ))}
          {busy && <p className="text-[12px] text-ink-faint">Wai is typing…</p>}
        </div>
      )}
      {err && <p className="mt-2 text-[12px] text-[#8e1f0b]">{err}</p>}
      <div className="mt-2 flex gap-2">
        <input value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void ask(); } }}
          placeholder="e.g. Bhai is ghadi me kya features hain?" className="input flex-1" />
        <button type="button" onClick={() => void ask()} disabled={busy || !text.trim()} className="btn-primary shrink-0">Send</button>
      </div>
    </div>
  );
}
