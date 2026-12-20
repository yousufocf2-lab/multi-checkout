// Mail inbox: a store connects its own mailbox (IMAP to read, SMTP to send), e.g. Fusion Prime's ndr@growpefy.com.
// Super admin turns it on per store (stores.mailEnabled); the store then connects the mailbox itself, with an app
// password that is kept sealed. Every minute new mail (Inbox and Sent) is copied here, so the team reads and replies
// in Growpefy, and the delivery manager can send NDR escalations to the courier from a Wai alert.
import { ImapFlow } from "imapflow";
import { simpleParser, type ParsedMail, type AddressObject } from "mailparser";
import nodemailer from "nodemailer";
import { randomBytes } from "node:crypto";
import { and, desc, eq, ilike, inArray, isNotNull, sql } from "drizzle-orm";
import { db, deliveryIssues, mailMessages, orders, stores, type MailAttachment, type Mailbox, type Store } from "~/db.server";
import { seal, unseal } from "./couriers/common.server";
import { ofdCallersFor } from "./ofd-calls.server";
import { pushToPeople } from "./push.server";
import { SHIP_STATUS_LABELS, type ShipStatus } from "./rto-shield";

export const MAIL_PRESETS = {
  // Mailboxes on your own domain use Zoho's "pro" servers; free @zoho.in addresses use the plain ones
  zoho_in: { label: "Zoho Mail (India, own domain)", imapHost: "imappro.zoho.in", imapPort: 993, smtpHost: "smtppro.zoho.in", smtpPort: 465 },
  zoho: { label: "Zoho Mail (own domain)", imapHost: "imappro.zoho.com", imapPort: 993, smtpHost: "smtppro.zoho.com", smtpPort: 465 },
  zoho_free: { label: "Zoho Mail (@zoho.in address)", imapHost: "imap.zoho.in", imapPort: 993, smtpHost: "smtp.zoho.in", smtpPort: 465 },
  gmail: { label: "Gmail / Google Workspace", imapHost: "imap.gmail.com", imapPort: 993, smtpHost: "smtp.gmail.com", smtpPort: 465 },
  outlook: { label: "Outlook / Microsoft 365", imapHost: "outlook.office365.com", imapPort: 993, smtpHost: "smtp.office365.com", smtpPort: 587 },
} as const;

export const mailConnected = (s: Pick<Store, "mailEnabled" | "mailbox">) => Boolean(s.mailEnabled && s.mailbox?.address && s.mailbox.pass);

/** What the page may show about the mailbox (never the password). */
export function mailboxView(s: Pick<Store, "mailbox">) {
  const m = s.mailbox;
  if (!m) return null;
  return { address: m.address, name: m.name ?? "", user: m.user, imapHost: m.imapHost, imapPort: m.imapPort, smtpHost: m.smtpHost, smtpPort: m.smtpPort,
    ndrTo: m.ndrTo ?? "", ndrEscalate: m.ndrEscalate ?? "", ndrCc: m.ndrCc ?? "", lastSyncAt: m.lastSyncAt ?? null, error: m.error ?? null, hasPass: Boolean(m.pass) };
}

const imap = (m: Mailbox) => new ImapFlow({
  host: m.imapHost, port: m.imapPort, secure: m.imapPort === 993, auth: { user: m.user, pass: unseal(m.pass) }, logger: false,
  socketTimeout: 60_000, connectionTimeout: 20_000, greetingTimeout: 15_000,
});
const smtp = (m: Mailbox) => nodemailer.createTransport({
  host: m.smtpHost, port: m.smtpPort, secure: m.smtpPort === 465, auth: { user: m.user, pass: unseal(m.pass) },
  connectionTimeout: 20_000, greetingTimeout: 15_000, socketTimeout: 60_000,
});

/** Railway allows no SMTP out on our plan: mailboxes on a domain verified with our mail API (Resend) send over HTTPS
 *  instead, and a copy goes into the mailbox's Sent folder. Replies still come to the mailbox itself. */
const API_DOMAINS = () => (process.env.MAIL_API_DOMAINS || "growpefy.com").split(",").map((d) => d.trim().toLowerCase()).filter(Boolean);
export const sendsViaApi = (m: Pick<Mailbox, "address">) => Boolean(process.env.RESEND_API_KEY) && API_DOMAINS().includes(m.address.split("@")[1]?.toLowerCase() ?? "");

const emailOk = (s: string) => /^[^\s@<>,;]+@[^\s@<>,;]+\.[a-z]{2,}$/i.test(s.trim());
/** "a@x.com, b@y.com" → valid addresses only (at most 10) */
export const addrList = (s: string) => [...new Set(String(s ?? "").split(/[,;\s]+/).map((x) => x.trim().toLowerCase()).filter(emailOk))].slice(0, 10);

/** Save the mailbox after logging in to it (IMAP and SMTP) once. A blank password keeps the saved one. */
export async function saveMailbox(store: Store, input: Record<string, string>) {
  const prev = store.mailbox;
  const address = String(input.address ?? "").trim().toLowerCase();
  if (!emailOk(address)) return { error: "Type the mailbox's email address." };
  const passIn = String(input.pass ?? "").replace(/\s+/g, "");
  const pass = passIn ? seal(passIn) : prev?.pass ?? "";
  if (!pass) return { error: "Type the mailbox's app password." };
  const port = (v: string, d: number) => { const n = Number(v); return Number.isInteger(n) && n > 0 && n < 65536 ? n : d; };
  const next: Mailbox = {
    address, name: String(input.name ?? "").trim().slice(0, 60) || undefined, user: String(input.user ?? "").trim() || address, pass,
    imapHost: String(input.imapHost ?? "").trim().toLowerCase(), imapPort: port(input.imapPort, 993),
    smtpHost: String(input.smtpHost ?? "").trim().toLowerCase(), smtpPort: port(input.smtpPort, 465),
    ndrTo: addrList(input.ndrTo).join(", ") || undefined, ndrEscalate: addrList(input.ndrEscalate).join(", ") || undefined, ndrCc: addrList(input.ndrCc).join(", ") || undefined,
    // A different mailbox starts its copy afresh
    sync: prev && prev.address === address && prev.imapHost === String(input.imapHost ?? "").trim().toLowerCase() ? prev.sync : undefined,
    lastSyncAt: prev?.lastSyncAt, error: null,
  };
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(next.imapHost) || !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(next.smtpHost)) return { error: "Choose your mail provider (or type the IMAP and SMTP servers)." };
  // Log in once to both, so a wrong password shows now and not later
  const c = imap(next);
  try {
    await c.connect();
    await c.logout();
  } catch (e) {
    return { error: `Couldn't log in to read mail (IMAP): ${e instanceof Error ? e.message : "failed"}. Check the app password and that IMAP is turned on in the mailbox's settings.` };
  }
  if (!sendsViaApi(next)) {
    try {
      await smtp(next).verify();
    } catch (e) {
      return { error: `Couldn't log in to send mail (SMTP): ${e instanceof Error ? e.message : "failed"}.` };
    }
  }
  await db.update(stores).set({ mailbox: next }).where(eq(stores.id, store.id));
  void syncStore({ ...store, mailbox: next }).catch(() => 0);
  return { ok: true };
}

export async function disconnectMailbox(store: Store) {
  await db.update(stores).set({ mailbox: null }).where(eq(stores.id, store.id));
}

// ---------- reading ----------

const first = (a: AddressObject | AddressObject[] | undefined) => (Array.isArray(a) ? a : a ? [a] : []).flatMap((x) => x.value);
const addrs = (a: AddressObject | AddressObject[] | undefined) => first(a).map((v) => (v.address ?? "").toLowerCase()).filter(Boolean).join(", ");
const ids = (s: string | string[] | undefined) => (Array.isArray(s) ? s : String(s ?? "").split(/\s+/)).map((x) => x.trim()).filter((x) => /^<.+>$/.test(x));
const stripHtml = (h: string) => h.replace(/<(style|script)[\s\S]*?<\/\1>/gi, "").replace(/<br\s*\/?>|<\/(p|div|li|tr|h\d)>/gi, "\n").replace(/<[^>]+>/g, " ")
  .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n\n").trim();

/** The thread a message belongs to: the thread of a message it answers, else its first reference, else itself. */
const baseSubject = (s: string) => s.replace(/^\s*((re|fw|fwd|aw)\s*(\[\d+\])?\s*:\s*)+/i, "").trim().toLowerCase();
async function threadOf(storeId: number, messageId: string, refs: string[], subject: string) {
  if (refs.length) {
    const [hit] = await db.select({ t: mailMessages.threadKey }).from(mailMessages)
      .where(and(eq(mailMessages.storeId, storeId), inArray(mailMessages.messageId, refs.slice(-20)))).orderBy(desc(mailMessages.at)).limit(1);
    if (hit) return hit.t;
    // A reply to a mail that went out through the mail API (its id was given by the API): match the subject
    const base = baseSubject(subject);
    if (base.length >= 6) {
      const [same] = await db.select({ t: mailMessages.threadKey }).from(mailMessages)
        .where(and(eq(mailMessages.storeId, storeId), ilike(mailMessages.subject, `%${base.replace(/[%_\\]/g, "")}`), sql`${mailMessages.at} > now() - interval '60 days'`))
        .orderBy(desc(mailMessages.at)).limit(1);
      if (same) return same.t;
    }
    return refs[0];
  }
  return messageId;
}

/** AWB numbers written in a mail that belong to one of the store's orders. */
async function orderFor(storeId: number, text: string) {
  const nums = [...new Set(text.match(/\b\d{11,16}\b/g) ?? [])].slice(0, 15);
  if (!nums.length) return null;
  const [o] = await db.select({ id: orders.id, awb: orders.awb }).from(orders).where(and(eq(orders.storeId, storeId), inArray(orders.awb, nums))).limit(1);
  return o ?? null;
}

/** The mail's body and files. Pictures pasted into the mail (inline, "cid:") are put into the formatted view and also listed as files. */
function bodyOf(p: ParsedMail) {
  let html = typeof p.html === "string" ? p.html : null;
  let room = 1_500_000;
  for (const a of p.attachments ?? []) {
    if (!html || !a.cid || !/^image\//.test(a.contentType ?? "") || !a.content || a.content.length > 700_000 || a.content.length > room) continue;
    room -= a.content.length;
    const data = `data:${a.contentType};base64,${a.content.toString("base64")}`;
    html = html.split(`cid:${a.cid}`).join(data);
  }
  html = html ? html.slice(0, 2_000_000) : null;
  const text = (p.text ?? (html ? stripHtml(html) : "")).slice(0, 100_000);
  const attachments: MailAttachment[] = (p.attachments ?? [])
    .map((a, i) => ({ name: (a.filename ?? (a.cid ? `picture-${i + 1}.${(a.contentType ?? "image/png").split("/")[1]?.split(";")[0] ?? "png"}` : `file-${i + 1}`)).slice(0, 120), type: a.contentType ?? "application/octet-stream", size: a.size ?? 0, index: i }))
    .filter((_, i) => i < 20);
  return { html, text, attachments };
}

/** Mails saved before pictures were kept: read them again from the mailbox (last 10 days). */
export async function repairPictures(store: Store) {
  if (!store.mailbox?.pass) return;
  const rows = await db.select({ id: mailMessages.id, folder: mailMessages.folder, uid: mailMessages.uid }).from(mailMessages)
    .where(and(eq(mailMessages.storeId, store.id), eq(mailMessages.direction, "in"), sql`${mailMessages.at} > now() - interval '10 days'`, sql`(${mailMessages.html} like '%cid:%' or ${mailMessages.text} like '%[image:%')`)).limit(30);
  if (!rows.length) return;
  const c = imap(store.mailbox);
  try {
    await c.connect();
    for (const folder of [...new Set(rows.map((r) => r.folder).filter((f): f is string => !!f))]) {
      const lock = await c.getMailboxLock(folder);
      try {
        for (const r of rows.filter((x) => x.folder === folder && x.uid)) {
          const msg = await c.fetchOne(String(r.uid), { source: true }, { uid: true });
          if (!msg || !msg.source) continue;
          const b = bodyOf(await simpleParser(msg.source));
          await db.update(mailMessages).set({ html: b.html, attachments: b.attachments }).where(eq(mailMessages.id, r.id));
        }
      } finally { lock.release(); }
    }
    await c.logout().catch(() => 0);
    console.log(`[mail] store ${store.id}: pictures restored in ${rows.length} mails`);
  } catch (e) {
    console.error(`[mail] store ${store.id} pictures:`, e instanceof Error ? e.message : e);
    try { c.close(); } catch { /* closed */ }
  }
}

async function saveParsed(store: Store, folder: string, uid: number, p: ParsedMail, own: string, quiet: boolean) {
  const messageId = p.messageId || `<${uid}.${folder.replace(/\W/g, "")}.${store.id}@growpefy.local>`;
  const fromAddr = (first(p.from)[0]?.address ?? "").toLowerCase();
  const direction = fromAddr === own || /sent/i.test(folder) ? "out" : "in";
  // Already here (e.g. sent from Growpefy): just note where it sits in the mailbox
  const [have] = await db.select({ id: mailMessages.id }).from(mailMessages).where(and(eq(mailMessages.storeId, store.id), eq(mailMessages.messageId, messageId))).limit(1);
  if (have) {
    await db.update(mailMessages).set({ folder, uid }).where(eq(mailMessages.id, have.id));
    return null;
  }
  const refs = [...ids(p.references), ...ids(p.inReplyTo)];
  const { html, text, attachments } = bodyOf(p);
  const order = await orderFor(store.id, `${p.subject ?? ""}\n${text.slice(0, 20_000)}`);
  const [row] = await db.insert(mailMessages).values({
    storeId: store.id, direction, folder, uid, messageId, threadKey: await threadOf(store.id, messageId, refs, p.subject ?? ""),
    inReplyTo: ids(p.inReplyTo)[0] ?? null, refs: refs.join(" ").slice(0, 4000) || null,
    fromAddr, fromName: first(p.from)[0]?.name?.slice(0, 120) || null, toAddr: addrs(p.to).slice(0, 1000), cc: addrs(p.cc).slice(0, 1000) || null,
    subject: (p.subject ?? "").slice(0, 500), text, html, attachments, orderId: order?.id ?? null, awb: order?.awb ?? null,
    seen: direction === "out" || quiet, at: p.date && !isNaN(p.date.getTime()) ? p.date : new Date(),
  }).onConflictDoNothing().returning();
  return row && direction === "in" && !quiet ? row : null;
}

async function alertNew(store: Store, rows: { id: number; fromAddr: string; fromName: string | null; subject: string; awb: string | null }[]) {
  if (!rows.length || !store.ownerId) return;
  const people = new Set<number | null>([null]);
  for (const m of await ofdCallersFor(store).catch(() => [])) people.add(m.id);
  const r = rows[0];
  const push = {
    title: `✉️ ${rows.length > 1 ? `${rows.length} new mails` : `Mail from ${r.fromName || r.fromAddr}`}`,
    body: rows.length > 1 ? rows.slice(0, 3).map((x) => x.subject || "(no subject)").join(" · ").slice(0, 200) : `${r.subject || "(no subject)"}${r.awb ? ` · AWB ${r.awb}` : ""}`.slice(0, 200),
    link: `/store/${store.id}/mail`, tag: `mail${store.id}`,
  };
  for (const m of people) await pushToPeople(store.ownerId, m, push).catch(() => 0);
}

/** Copy new mail (Inbox and Sent) from the store's mailbox. The first time, only the latest 40 of each. */
export async function syncStore(store: Store) {
  const m = store.mailbox;
  if (!store.mailEnabled || !m?.pass) return { added: 0 };
  const c = imap(m);
  const sync = { ...(m.sync ?? {}) };
  const fresh: Awaited<ReturnType<typeof saveParsed>>[] = [];
  let error: string | null = null;
  try {
    await c.connect();
    const boxes = await c.list();
    const sent = boxes.find((b) => b.specialUse === "\\Sent")?.path ?? boxes.find((b) => /^sent/i.test(b.name))?.path;
    for (const folder of ["INBOX", ...(sent ? [sent] : [])]) {
      const lock = await c.getMailboxLock(folder);
      try {
        const box = c.mailbox;
        if (!box) continue;
        const validity = String(box.uidValidity);
        const prev = sync[folder];
        const firstTime = !prev || prev.validity !== validity;
        const from = firstTime ? Math.max(1, Number(box.uidNext ?? 1) - 40) : prev.last + 1;
        let last = firstTime ? from - 1 : prev.last;
        if (Number(box.uidNext ?? 0) > from) {
          let n = 0;
          for await (const msg of c.fetch(`${from}:*`, { uid: true, source: true }, { uid: true })) {
            if (!msg.source || msg.uid < from) continue;
            const parsed = await simpleParser(msg.source).catch(() => null);
            if (parsed) fresh.push(await saveParsed(store, folder, msg.uid, parsed, m.address, firstTime));
            last = Math.max(last, msg.uid);
            if (++n >= 60) break; // the rest next minute
          }
        }
        sync[folder] = { validity, last };
      } finally {
        lock.release();
      }
    }
    await c.logout();
  } catch (e) {
    error = e instanceof Error ? e.message.slice(0, 200) : "failed";
    try { c.close(); } catch { /* already closed */ }
  }
  await db.update(stores).set({ mailbox: sql`coalesce(${stores.mailbox}, '{}'::jsonb) || ${JSON.stringify({ sync, lastSyncAt: new Date().toISOString(), error })}::jsonb` }).where(eq(stores.id, store.id));
  const added = fresh.filter((x): x is NonNullable<typeof x> => Boolean(x));
  await alertNew(store, added).catch(() => 0);
  if (error) console.error(`[mail] store ${store.id}: ${error}`);
  return { added: added.length, error };
}

/** A file attached to a mail, read again from the mailbox. */
export async function mailAttachment(store: Store, msgId: number, index: number) {
  const [row] = await db.select().from(mailMessages).where(and(eq(mailMessages.id, msgId), eq(mailMessages.storeId, store.id))).limit(1);
  if (!row?.folder || !row.uid || !store.mailbox?.pass) return null;
  const c = imap(store.mailbox);
  try {
    await c.connect();
    const lock = await c.getMailboxLock(row.folder);
    try {
      const msg = await c.fetchOne(String(row.uid), { source: true }, { uid: true });
      if (!msg || !msg.source) return null;
      const p = await simpleParser(msg.source);
      const a = p.attachments?.[index];
      return a ? { name: a.filename ?? `file-${index + 1}`, type: a.contentType ?? "application/octet-stream", content: a.content } : null;
    } finally {
      lock.release();
      await c.logout().catch(() => 0);
    }
  } catch {
    try { c.close(); } catch { /* closed */ }
    return null;
  }
}

// ---------- sending ----------

export type SendInput = {
  to: string; cc?: string; subject: string; text: string; replyTo?: number; files?: { name: string; type: string; content: Buffer }[];
  orderId?: string | null; awb?: string | null; kind?: string | null; ticket?: string | null; sentBy: string;
};

export async function sendMail(store: Store, input: SendInput) {
  const m = store.mailbox;
  if (!mailConnected(store) || !m) return { error: "Connect the mailbox first." };
  const to = addrList(input.to), cc = addrList(input.cc ?? "").filter((x) => !to.includes(x));
  if (!to.length) return { error: "Type who it goes to (an email address)." };
  const subject = input.subject.trim().slice(0, 300);
  const text = input.text.trim().slice(0, 50_000);
  if (!subject || !text) return { error: "Write the subject and the message." };
  let parent: typeof mailMessages.$inferSelect | undefined;
  if (input.replyTo) [parent] = await db.select().from(mailMessages).where(and(eq(mailMessages.id, input.replyTo), eq(mailMessages.storeId, store.id))).limit(1);
  const messageId = `<${Date.now().toString(36)}.${randomBytes(6).toString("hex")}@${m.address.split("@")[1]}>`;
  const refs = parent ? [...(parent.refs ? parent.refs.split(" ") : []), ...(parent.messageId ? [parent.messageId] : [])].slice(-20) : [];
  const files = (input.files ?? []).slice(0, 10);
  const mail = {
    from: m.name ? { name: m.name, address: m.address } : m.address, to, cc: cc.length ? cc : undefined, subject, text, messageId,
    ...(parent?.messageId ? { inReplyTo: parent.messageId, references: refs } : {}),
    attachments: files.map((f) => ({ filename: f.name, content: f.content, contentType: f.type })),
  };
  let providerId: string | null = null;
  try {
    if (sendsViaApi(m)) {
      const r = await fetch("https://api.resend.com/emails", {
        method: "POST", signal: AbortSignal.timeout(30_000),
        headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          from: m.name ? `${m.name.replace(/[<>"]/g, "")} <${m.address}>` : m.address, to, ...(cc.length ? { cc } : {}), reply_to: m.address, subject, text,
          ...(parent?.messageId ? { headers: { "In-Reply-To": parent.messageId, References: refs.join(" ") } } : {}),
          ...(files.length ? { attachments: files.map((f) => ({ filename: f.name, content: f.content.toString("base64") })) } : {}),
        }),
      });
      if (!r.ok) throw new Error(`${r.status} ${(await r.text().catch(() => "")).slice(0, 200)}`);
      providerId = ((await r.json().catch(() => ({}))) as { id?: string }).id ?? null;
      // A copy in the mailbox's Sent folder, so it shows there too
      void copyToSent(m, mail).catch((e) => console.error("[mail] copy to Sent:", e instanceof Error ? e.message : e));
    } else {
      await smtp(m).sendMail(mail);
    }
  } catch (e) {
    return { error: `Couldn't send: ${e instanceof Error ? e.message : "failed"}` };
  }
  const [row] = await db.insert(mailMessages).values({
    storeId: store.id, direction: "out", messageId, threadKey: parent?.threadKey ?? messageId, inReplyTo: parent?.messageId ?? null, refs: refs.join(" ") || null,
    fromAddr: m.address, fromName: m.name ?? null, toAddr: to.join(", "), cc: cc.join(", ") || null, subject, text,
    attachments: files.map((f, i) => ({ name: f.name, type: f.type, size: f.content.length, index: i })),
    orderId: input.orderId ?? parent?.orderId ?? null, awb: input.awb ?? parent?.awb ?? null, kind: input.kind ?? null, ticket: input.ticket ?? null,
    sentBy: input.sentBy.slice(0, 80), seen: true, providerId, delivery: null,
  }).returning();
  if (providerId) for (const wait of [20_000, 120_000, 600_000]) setTimeout(() => void checkDelivery(row.id, providerId!).catch(() => {}), wait);
  console.log(`[mail] store ${store.id}: sent "${subject}" to ${to.join(", ")}${input.kind ? ` (${input.kind})` : ""}`);
  return { ok: true, id: row.id, threadKey: row.threadKey };
}

/** Asks the mail API what happened to a sent mail (delivered, bounced, complained, delayed ...) and keeps it. */
async function checkDelivery(rowId: number, providerId: string) {
  const r = await fetch(`https://api.resend.com/emails/${providerId}`, { headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}` }, signal: AbortSignal.timeout(15_000) });
  const j = (await r.json().catch(() => ({}))) as { last_event?: string; to?: string[]; subject?: string; message?: string };
  if (!r.ok) { console.error(`[mail] delivery check ${providerId}: ${r.status} ${j.message ?? ""}`); return; }
  console.log(`[mail] delivery ${providerId} "${j.subject ?? ""}" → ${(j.to ?? []).join(", ")}: ${j.last_event ?? "?"}`);
  if (j.last_event) await db.update(mailMessages).set({ delivery: j.last_event }).where(eq(mailMessages.id, rowId));
}

/** Once at start: what happened to the latest mails sent through the API (in the logs). */
export async function logRecentDeliveries() {
  if (!process.env.RESEND_API_KEY) { console.log("[mail] no RESEND_API_KEY"); return; }
  const r = await fetch("https://api.resend.com/emails?limit=15", { headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}` }, signal: AbortSignal.timeout(15_000) });
  const j = (await r.json().catch(() => ({}))) as { data?: { id: string; to?: string[]; from?: string; subject?: string; last_event?: string; created_at?: string }[]; message?: string };
  if (!r.ok) { console.error(`[mail] recent deliveries: ${r.status} ${j.message ?? JSON.stringify(j).slice(0, 200)}`); return; }
  for (const e of j.data ?? []) console.log(`[mail] recent ${e.created_at ?? ""} ${e.from ?? ""} → ${(e.to ?? []).join(", ")} "${(e.subject ?? "").slice(0, 60)}": ${e.last_event ?? "?"}`);
  const rows = await db.select({ id: mailMessages.id, pid: mailMessages.providerId }).from(mailMessages).where(and(eq(mailMessages.direction, "out"), isNotNull(mailMessages.providerId), sql`${mailMessages.at} > now() - interval '3 days'`));
  for (const row of rows) await checkDelivery(row.id, row.pid!).catch(() => {});
}

async function copyToSent(m: Mailbox, mail: Parameters<ReturnType<typeof nodemailer.createTransport>["sendMail"]>[0]) {
  const built = await nodemailer.createTransport({ streamTransport: true, buffer: true }).sendMail(mail);
  const raw = built.message as unknown as Buffer;
  const c = imap(m);
  try {
    await c.connect();
    const boxes = await c.list();
    const sent = boxes.find((b) => b.specialUse === "\\Sent")?.path ?? boxes.find((b) => /^sent/i.test(b.name))?.path ?? "Sent";
    await c.append(sent, raw, ["\\Seen"]);
    await c.logout();
  } catch (e) {
    try { c.close(); } catch { /* closed */ }
    throw e;
  }
}

// ---------- NDR escalation from a Wai alert ----------

/** Escalations already sent for an order (level 1 and 2). */
export async function ndrMailsFor(storeId: number, orderIds: string[]) {
  if (!orderIds.length) return new Map<string, { level1?: { at: string; ticket: string | null }; level2?: { at: string } }>();
  const rows = await db.select({ orderId: mailMessages.orderId, kind: mailMessages.kind, at: mailMessages.at, ticket: mailMessages.ticket }).from(mailMessages)
    .where(and(eq(mailMessages.storeId, storeId), inArray(mailMessages.orderId, orderIds), isNotNull(mailMessages.kind)));
  const out = new Map<string, { level1?: { at: string; ticket: string | null }; level2?: { at: string } }>();
  for (const r of rows) {
    if (!r.orderId) continue;
    const cur = out.get(r.orderId) ?? {};
    if (r.kind === "ndr1") cur.level1 = { at: r.at.toISOString(), ticket: r.ticket };
    if (r.kind === "ndr2") cur.level2 = { at: r.at.toISOString() };
    out.set(r.orderId, cur);
  }
  return out;
}

/** The mail for the courier's NDR team, written from the order and what the customer told Wai. */
/** What we know about the order for the courier: the facts block, and the problem as Wai noted it (if any). */
async function ndrFacts(store: Store, orderId: string) {
  const [o] = await db.select().from(orders).where(and(eq(orders.id, orderId), eq(orders.storeId, store.id))).limit(1);
  if (!o) return null;
  const [issue] = await db.select({ summary: deliveryIssues.summary, wants: deliveryIssues.wants, ticket: deliveryIssues.ticket }).from(deliveryIssues)
    .where(eq(deliveryIssues.orderId, o.id)).orderBy(desc(deliveryIssues.createdAt)).limit(1);
  const c = o.customer;
  const name = [c.firstName, c.lastName].filter(Boolean).join(" ");
  const place = [c.city, c.state, c.pincode].filter(Boolean).join(", ");
  const status = o.shipStatus ? SHIP_STATUS_LABELS[o.shipStatus as ShipStatus] ?? o.shipStatus : "With the courier";
  const waiIssue = [issue?.summary, issue?.wants ? `Wants: ${issue.wants}` : "", o.waiFlag?.said, o.ndrCheck ? JSON.stringify(o.ndrCheck).slice(0, 300) : ""].filter(Boolean).join(" · ");
  return {
    order: o, awb: o.awb, status, received: o.waiFlag?.kind === "received", waiIssue: waiIssue || null,
    lines: [
      `AWB: ${o.awb ?? "-"}`,
      `Order: ${o.shopifyOrderName ?? o.id}`,
      `Consignee: ${name || "-"}${place ? `, ${place}` : ""}`,
      ...(c.phone ? [`Consignee mobile: ${c.phone}`] : []),
      `Status now: ${status}${o.ofdAttempts ? ` (delivery attempts: ${o.ofdAttempts})` : ""}`,
      ...(o.ndrReason ? [`NDR remark: ${o.ndrReason}`] : []),
      ...(o.deliveryBoy?.phone ? [`Delivery boy's number (from the customer): ${o.deliveryBoy.phone}`] : []),
    ],
  };
}

/** Is there something Wai already knows (a complaint / note) for this order? For the "previous issue" button. */
export async function ndrMailInfo(store: Store, orderId: string) {
  const f = await ndrFacts(store, orderId);
  const sent = (await ndrMailsFor(store.id, [orderId])).get(orderId) ?? {};
  return { ready: mailConnected(store) && Boolean(store.mailbox?.ndrTo), escalateReady: Boolean(store.mailbox?.ndrEscalate), awb: f?.awb ?? null, issue: f?.waiIssue ?? null, ...sent };
}

/** The mail, written by AI in clear professional English from the facts and the problem (any language). Falls back to a plain template. */
async function writeNdrMail(store: Store, facts: NonNullable<Awaited<ReturnType<typeof ndrFacts>>>, ticket: string, level: 1 | 2, problem: string) {
  const byAwb = !!facts.awb && ticket === facts.awb;
  const fallbackAsk = facts.received
    ? "The customer confirms they have already received this parcel. Please mark it Delivered and make sure it is not returned (RTO)."
    : "The customer is available and wants this parcel. Please re-attempt the delivery, and ask the delivery boy to call the customer before reaching.";
  const template = [
    level === 2 ? "Hello," : "Hello Team,", "",
    level === 2
      ? `We are escalating this shipment. Ticket ${ticket} was raised on the Delhivery panel and escalated to the first level, but it is not solved yet. Please help.`
      : byAwb ? `This is urgent about the shipment below (AWB ${ticket}). Please help.` : `Ticket ${ticket} is raised on the Delhivery panel for this shipment. Please help us get it delivered.`,
    "", ...(byAwb ? [] : [`Ticket: ${ticket}`]), ...facts.lines, ...(problem ? [`Issue: ${problem}`] : []), "", `Request: ${fallbackAsk}`, "", "Thank you,", `${store.name} team`,
  ].join("\n");
  if (!process.env.ANTHROPIC_API_KEY) return template;
  try {
    const { aiModel } = await import("./ai.server");
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST", signal: AbortSignal.timeout(30_000),
      headers: { "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({
        model: aiModel(), max_tokens: 900,
        system: `You write emails from an Indian online store's delivery manager to the courier company's (Delhivery) NDR / escalation team.
Write ONLY the email body (no subject), in clear, polite, professional English. Plain text, no markdown, no asterisks.
Use only the facts and the problem given; never invent anything. The problem may be written in Hindi or Hinglish: translate it into English.
Layout: "${level === 2 ? "Hello," : "Hello Team,"}", a blank line, one or two sentences that ${level === 2 ? `escalate ${byAwb ? `the earlier mail about AWB ${ticket}` : `ticket ${ticket} (raised on the Delhivery panel and already escalated once, still not solved)`}` : byAwb ? `say this is urgent about the shipment with AWB ${ticket}` : `say ticket ${ticket} is raised on the Delhivery panel for this shipment`}, a blank line, the facts as "Label: value" lines (keep every fact line given${byAwb ? "" : `, plus "Ticket: ${ticket}"`}), a blank line, "Issue:" with the problem in 1–3 sentences, a blank line, "Request:" with one clear ask that fits the problem (e.g. re-attempt delivery and call the customer first; mark it Delivered and stop RTO; take action on the delivery boy), a blank line, then "Thank you," and "${store.name} team" on the next line.
Never mention Shopify, Railway, Growpefy or any staff member's name.`,
        messages: [{ role: "user", content: `Facts:\n${facts.lines.join("\n")}\n\nProblem:\n${problem || (facts.received ? "Customer says they already received the parcel but the courier does not show it delivered." : "Customer wants the parcel; the delivery was not completed.")}` }],
      }),
    });
    const j = (await res.json().catch(() => ({}))) as { content?: { type: string; text?: string }[] };
    const text = (j.content?.find((x) => x.type === "text")?.text ?? "").replace(/\*\*/g, "").trim();
    return text.length > 80 && text.includes(ticket) ? text : template;
  } catch (e) {
    console.error("[mail] writing NDR mail:", e instanceof Error ? e.message : e);
    return template;
  }
}

/** The mail for a review before sending, or for the dashboard Wai. */
export async function ndrDraft(store: Store, orderId: string, ticket: string, level: 1 | 2, problem = "") {
  const f = await ndrFacts(store, orderId);
  if (!f?.awb) return null;
  return {
    subject: ticket === f.awb ? `${level === 2 ? "Escalation 2: " : ""}URGENT - Customer has the parcel - AWB ${f.awb}` : `${level === 2 ? "Escalation 2: " : ""}NDR - AWB ${f.awb} - Ticket ${ticket}`,
    text: await writeNdrMail(store, f, ticket, level, problem.trim().slice(0, 1500)),
    awb: f.awb, orderId: f.order.id,
  };
}

/** Send the NDR escalation: level 1 to the first contact, level 2 (in the same thread) to the second.
 *  The problem is what the delivery manager wrote (any language), or Wai's noted issue when useIssue is set. */
export async function sendNdrMail(store: Store, orderId: string, level: 1 | 2, ticketIn: string, sentBy: string, note = "", useIssue = false, awbOk = false) {
  const m = store.mailbox;
  if (!mailConnected(store) || !m) return { error: "The mailbox isn't connected (Mail → Settings)." };
  const prior = (await ndrMailsFor(store.id, [orderId])).get(orderId);
  let ticket = (ticketIn || prior?.level1?.ticket || "").replace(/[^\w\-/]/g, "").slice(0, 40);
  if (!ticket && awbOk) {
    const [o] = await db.select({ awb: orders.awb }).from(orders).where(and(eq(orders.id, orderId), eq(orders.storeId, store.id))).limit(1);
    ticket = o?.awb ?? "";
  }
  if (!ticket) return { error: "Type the courier's ticket number first." };
  if (level === 2 && !prior?.level1) return { error: "Send the first mail before escalating." };
  const to = level === 1 ? m.ndrTo : m.ndrEscalate;
  if (!to) return { error: `Add the ${level === 1 ? "escalation 1" : "escalation 2"} email in Mail → Settings.` };
  const f = await ndrFacts(store, orderId);
  if (!f?.awb) return { error: "This order has no AWB yet." };
  if (f.order.shipStatus === "delivered") return { error: "This order is already delivered." };
  const problem = [useIssue ? f.waiIssue ?? "" : "", note].filter((x) => x.trim()).join(" · ");
  const d = await ndrDraft(store, orderId, ticket, level, problem);
  if (!d) return { error: "This order has no AWB yet." };
  let replyTo: number | undefined;
  if (level === 2) {
    const [p] = await db.select({ id: mailMessages.id }).from(mailMessages).where(and(eq(mailMessages.storeId, store.id), eq(mailMessages.orderId, orderId), eq(mailMessages.kind, "ndr1"))).orderBy(desc(mailMessages.at)).limit(1);
    replyTo = p?.id;
  }
  const cc = [...addrList(m.ndrCc ?? ""), ...(level === 2 ? addrList(m.ndrTo ?? "") : [])].join(", ");
  const r = await sendMail(store, { to, cc, subject: d.subject, text: d.text, replyTo, orderId, awb: d.awb, kind: `ndr${level}`, ticket, sentBy });
  if ("error" in r && r.error) return { error: r.error };
  return { ok: true as const, to, subject: d.subject, text: d.text };
}

// ---------- every minute ----------

let started = false;
let busy = 0;
export function startMailWatcher() {
  if (started) return;
  started = true;
  setTimeout(() => void (async () => {
    const list = await db.select().from(stores).where(and(eq(stores.mailEnabled, true), isNotNull(stores.mailbox)));
    for (const st of list) await repairPictures(st);
  })().catch((e) => console.error("[mail] pictures:", e instanceof Error ? e.message : e)), 30_000);
  setInterval(() => {
    if (busy && Date.now() - busy < 5 * 60_000) return;
    busy = Date.now();
    void (async () => {
      const list = await db.select().from(stores).where(and(eq(stores.mailEnabled, true), isNotNull(stores.mailbox)));
      for (const s of list) await syncStore(s).catch((e) => console.error(`[mail] store ${s.id}:`, e instanceof Error ? e.message : e));
    })().catch((e) => console.error("[mail] watcher:", e instanceof Error ? e.message : e)).finally(() => { busy = 0; });
  }, 60_000).unref?.();
}
