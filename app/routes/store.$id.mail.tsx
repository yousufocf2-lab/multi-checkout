// Mail: the store's own mailbox (e.g. ndr@growpefy.com) inside Growpefy. Read, reply, write new mail with files.
// Only for stores the super admin turned it on for, and only once the store connects its own mailbox.
import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/node";
import { json, unstable_createMemoryUploadHandler, unstable_parseMultipartFormData } from "@remix-run/node";
import { Form, Link, useActionData, useFetcher, useLoaderData, useNavigation, useRevalidator, useSearchParams } from "@remix-run/react";
import { and, asc, desc, eq, ilike, inArray, or, sql } from "drizzle-orm";
import sanitizeHtml from "sanitize-html";
import { useEffect, useMemo, useState } from "react";
import { Icon } from "~/components/Icons";
import { Notice, PageHeader } from "~/components/ui";
import { db, mailMessages, orders, stores } from "~/db.server";
import { can, requireStore, requireViewer } from "~/lib/auth.server";
import { MAIL_PRESETS, disconnectMailbox, mailConnected, mailboxView, saveMailbox, sendMail, syncStore } from "~/lib/mail.server";
import { SHIP_STATUS_LABELS, type ShipStatus } from "~/lib/rto-shield";

const MAX_FILES_BYTES = 10 * 1024 * 1024;

async function gate(request: Request, id: string | undefined) {
  const viewer = await requireViewer(request);
  const store = await requireStore(viewer, id);
  if (!store.mailEnabled) throw new Response("Not found", { status: 404 });
  const manage = viewer.role === "admin" || (viewer.role === "owner" && (!viewer.member || can(viewer, "settings")));
  const by = viewer.role === "admin" ? (viewer.staff ? `${viewer.staff.name} (Growpefy)` : "Growpefy admin") : (viewer.member?.name ?? viewer.name);
  return { viewer, store, manage, by };
}

export async function loader({ request, params }: LoaderFunctionArgs) {
  const { store, manage } = await gate(request, params.id);
  const url = new URL(request.url);
  const box = mailboxView(store);
  const connected = mailConnected(store);
  if (!connected || url.searchParams.get("settings")) {
    return json({ mode: "settings" as const, box, manage, connected, presets: MAIL_PRESETS, threads: [], thread: null, q: "" });
  }
  const q = (url.searchParams.get("q") ?? "").trim().replace(/[%_]/g, "").slice(0, 60);
  const t = url.searchParams.get("t");
  // Latest mail of each thread
  const latest = await db.selectDistinctOn([mailMessages.threadKey], {
    id: mailMessages.id, threadKey: mailMessages.threadKey, subject: mailMessages.subject, fromAddr: mailMessages.fromAddr, fromName: mailMessages.fromName,
    toAddr: mailMessages.toAddr, direction: mailMessages.direction, text: mailMessages.text, at: mailMessages.at, awb: mailMessages.awb, kind: mailMessages.kind,
  }).from(mailMessages)
    .where(and(eq(mailMessages.storeId, store.id), q ? or(ilike(mailMessages.subject, `%${q}%`), ilike(mailMessages.fromAddr, `%${q}%`), ilike(mailMessages.toAddr, `%${q}%`), ilike(mailMessages.awb, `%${q}%`), ilike(mailMessages.text, `%${q}%`)) : undefined))
    .orderBy(mailMessages.threadKey, desc(mailMessages.at)).limit(1000);
  latest.sort((a, b) => b.at.getTime() - a.at.getTime());
  const top = latest.slice(0, 150);
  const unread = top.length ? await db.select({ k: mailMessages.threadKey, n: sql<number>`count(*)::int` }).from(mailMessages)
    .where(and(eq(mailMessages.storeId, store.id), eq(mailMessages.seen, false), inArray(mailMessages.threadKey, top.map((x) => x.threadKey)))).groupBy(mailMessages.threadKey) : [];
  const un = new Map(unread.map((u) => [u.k, u.n]));
  const threads = top.map((x) => ({
    key: x.threadKey, subject: x.subject || "(no subject)", who: x.direction === "in" ? (x.fromName || x.fromAddr) : `To: ${x.toAddr.split(",")[0]}`,
    snippet: x.text.replace(/\s+/g, " ").slice(0, 120), at: x.at.toISOString(), awb: x.awb, unread: un.get(x.threadKey) ?? 0, ndr: x.kind,
  }));
  let thread = null as null | {
    key: string; subject: string; order: { id: string; name: string; status: string } | null;
    messages: { id: number; direction: string; fromAddr: string; fromName: string | null; toAddr: string; cc: string | null; subject: string; text: string; html: string | null; at: string; sentBy: string | null; files: { name: string; type: string; size: number; index: number }[]; ticket: string | null; kind: string | null; delivery: string | null }[];
  };
  if (t) {
    const msgs = await db.select().from(mailMessages).where(and(eq(mailMessages.storeId, store.id), eq(mailMessages.threadKey, t))).orderBy(asc(mailMessages.at)).limit(200);
    if (msgs.length) {
      if (msgs.some((m) => !m.seen)) await db.update(mailMessages).set({ seen: true }).where(and(eq(mailMessages.storeId, store.id), eq(mailMessages.threadKey, t)));
      const orderId = [...msgs].reverse().find((m) => m.orderId)?.orderId;
      const [o] = orderId ? await db.select({ id: orders.id, name: orders.shopifyOrderName, ship: orders.shipStatus }).from(orders).where(and(eq(orders.id, orderId), eq(orders.storeId, store.id))).limit(1) : [];
      thread = {
        key: t, subject: msgs[0].subject || "(no subject)",
        order: o ? { id: o.id, name: o.name ?? `#${o.id.slice(-6).toUpperCase()}`, status: o.ship ? SHIP_STATUS_LABELS[o.ship as ShipStatus] ?? o.ship : "" } : null,
        messages: msgs.map((m) => ({
          id: m.id, direction: m.direction, fromAddr: m.fromAddr, fromName: m.fromName, toAddr: m.toAddr, cc: m.cc, subject: m.subject, text: m.text,
          html: m.html ? sanitizeHtml(m.html, { allowedTags: sanitizeHtml.defaults.allowedTags.concat(["img", "span", "font", "center"]), allowedAttributes: { "*": ["style", "align", "width", "height", "color"], a: ["href"], img: ["src", "alt", "width", "height"] }, allowedSchemes: ["http", "https", "mailto", "data"] }).slice(0, 2_000_000) : null,
          at: m.at.toISOString(), sentBy: m.sentBy, files: m.attachments.map((a) => ({ name: a.name, type: a.type, size: a.size, index: a.index })), ticket: m.ticket, kind: m.kind, delivery: m.delivery,
        })),
      };
    }
  }
  return json({ mode: "inbox" as const, box, manage, connected, presets: MAIL_PRESETS, threads, thread, q });
}

export async function action({ request, params }: ActionFunctionArgs) {
  const { store, manage, by } = await gate(request, params.id);
  const isMultipart = (request.headers.get("content-type") ?? "").startsWith("multipart/form-data");
  if (Number(request.headers.get("content-length") || 0) > MAX_FILES_BYTES + 200_000) return json({ error: "Files can be up to 10 MB in all." }, { status: 413 });
  const fd = isMultipart
    ? await unstable_parseMultipartFormData(request, unstable_createMemoryUploadHandler({ maxPartSize: MAX_FILES_BYTES })).catch(() => null)
    : await request.formData();
  if (!fd) return json({ error: "Files can be up to 10 MB in all." }, { status: 413 });
  const intent = String(fd.get("intent") ?? "");
  if (intent === "connect" || intent === "disconnect") {
    if (!manage) return json({ error: "Only the store owner (or someone with Settings) can change the mailbox." }, { status: 403 });
    if (intent === "disconnect") { await disconnectMailbox(store); return json({ ok: "Mailbox disconnected." }); }
    const input = Object.fromEntries([...fd.entries()].map(([k, v]) => [k, typeof v === "string" ? v : ""]));
    const r = await saveMailbox(store, input);
    return json("ok" in r ? { ok: "Mailbox connected. New mail comes in every minute." } : r);
  }
  if (!mailConnected(store)) return json({ error: "Connect the mailbox first." });
  if (intent === "sync") {
    const fresh = (await db.select().from(stores).where(eq(stores.id, store.id)).limit(1))[0] ?? store;
    const r = await syncStore(fresh);
    return json(r.error ? { error: `Couldn't read the mailbox: ${r.error}` } : { ok: r.added ? `${r.added} new mail${r.added === 1 ? "" : "s"}` : "No new mail" });
  }
  if (intent === "send") {
    const files: { name: string; type: string; content: Buffer }[] = [];
    let total = 0;
    for (const v of fd.getAll("files")) {
      if (typeof v === "string" || !v.size) continue;
      total += v.size;
      if (total > MAX_FILES_BYTES) return json({ error: "Files can be up to 10 MB in all." });
      files.push({ name: v.name.slice(0, 120) || "file", type: v.type || "application/octet-stream", content: Buffer.from(await v.arrayBuffer()) });
    }
    const r = await sendMail(store, {
      to: String(fd.get("to") ?? ""), cc: String(fd.get("cc") ?? ""), subject: String(fd.get("subject") ?? ""), text: String(fd.get("text") ?? ""),
      replyTo: Number(fd.get("replyTo")) || undefined, files, sentBy: by,
    });
    return json("ok" in r ? { ok: "Sent", thread: r.threadKey } : r);
  }
  return json({ error: "Unknown action" }, { status: 400 });
}

type Data = ReturnType<typeof useLoaderData<typeof loader>>;
const when = (iso: string) => {
  const d = new Date(iso), now = new Date();
  return d.toDateString() === now.toDateString() ? d.toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" }) : d.toLocaleDateString("en-IN", { day: "numeric", month: "short" });
};
const kb = (n: number) => (n > 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

export default function MailPage() {
  const d = useLoaderData<typeof loader>();
  const a = useActionData<typeof action>() as { ok?: string; error?: string; thread?: string } | undefined;
  if (d.mode === "settings") return <Settings d={d} msg={a} />;
  return <Inbox d={d} />;
}

function Settings({ d, msg }: { d: Data; msg?: { ok?: string; error?: string } }) {
  const b = d.box;
  const [preset, setPreset] = useState<string>(b ? (Object.entries(d.presets).find(([, p]) => p.imapHost === b.imapHost)?.[0] ?? "custom") : "zoho_in");
  const p = preset in d.presets ? d.presets[preset as keyof typeof d.presets] : null;
  const nav = useNavigation();
  const busy = nav.state !== "idle" && nav.formData?.get("intent") === "connect";
  return (
    <div className="mx-auto max-w-[720px]">
      <PageHeader title="Mail settings" icon="mail" back={d.connected ? "?" : undefined}
        description="Connect your own mailbox. Mail you get there shows here, and you can reply and write new mail from Growpefy." />
      {msg?.ok && <div className="mb-3"><Notice tone="success">{msg.ok}</Notice></div>}
      {msg?.error && <div className="mb-3"><Notice tone="error">{msg.error}</Notice></div>}
      {b?.error && !msg && <div className="mb-3"><Notice tone="warning">Last check failed: {b.error}</Notice></div>}
      {!d.manage ? <Notice tone="info">Ask the store owner to connect the mailbox.</Notice> : (
        <Form method="post" className="panel space-y-4 p-5" autoComplete="off">
          <input type="hidden" name="intent" value="connect" />
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block text-[13px] font-medium">Email address
              <input name="address" defaultValue={b?.address ?? ""} placeholder="ndr@yourdomain.com" className="input mt-1 h-9 w-full" required />
            </label>
            <label className="block text-[13px] font-medium">Name on sent mail <span className="font-normal text-ink-faint">(optional)</span>
              <input name="name" defaultValue={b?.name ?? ""} placeholder="Fusion Prime" className="input mt-1 h-9 w-full" />
            </label>
            <label className="block text-[13px] font-medium">Mail provider
              <select value={preset} onChange={(e) => setPreset(e.target.value)} className="input mt-1 h-9 w-full">
                {Object.entries(d.presets).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
                <option value="custom">Other (type the servers)</option>
              </select>
            </label>
            <label className="block text-[13px] font-medium">App password
              <input name="pass" type="password" autoComplete="new-password" placeholder={b?.hasPass ? "Saved · type to change" : "From the mailbox's security settings"} className="input mt-1 h-9 w-full" required={!b?.hasPass} />
            </label>
          </div>
          <div key={preset} className={`grid gap-3 sm:grid-cols-4 ${p ? "hidden" : ""}`}>
            <label className="col-span-2 block text-[12.5px]">IMAP server<input name="imapHost" defaultValue={p?.imapHost ?? b?.imapHost ?? ""} className="input mt-1 h-9 w-full" /></label>
            <label className="block text-[12.5px]">IMAP port<input name="imapPort" defaultValue={p?.imapPort ?? b?.imapPort ?? 993} className="input mt-1 h-9 w-full" /></label>
            <label className="block text-[12.5px]">Login<input name="user" defaultValue={b?.user ?? ""} placeholder="same as email" className="input mt-1 h-9 w-full" /></label>
            <label className="col-span-2 block text-[12.5px]">SMTP server<input name="smtpHost" defaultValue={p?.smtpHost ?? b?.smtpHost ?? ""} className="input mt-1 h-9 w-full" /></label>
            <label className="block text-[12.5px]">SMTP port<input name="smtpPort" defaultValue={p?.smtpPort ?? b?.smtpPort ?? 465} className="input mt-1 h-9 w-full" /></label>
          </div>
          <div className="rounded-lg bg-paper p-3 text-[12.5px] text-ink-soft">
            Use an <b>app password</b>, not your login password. In Zoho Mail: My Account → Security → App passwords. Also turn on IMAP access (Zoho Mail → Settings → Mail accounts → IMAP).
          </div>
          <div className="border-t border-rule pt-4">
            <h3 className="text-[14px] font-semibold">Courier NDR escalation</h3>
            <p className="mt-0.5 text-[12.5px] text-ink-soft">From a delivery alert, the delivery manager types the courier's ticket number and mails it here (level 1), then escalates (level 2) if needed.</p>
            <div className="mt-3 grid gap-3 sm:grid-cols-3">
              <label className="block text-[12.5px]">Escalation 1<input name="ndrTo" defaultValue={b?.ndrTo ?? ""} placeholder="name@courier.com" className="input mt-1 h-9 w-full" /></label>
              <label className="block text-[12.5px]">Escalation 2<input name="ndrEscalate" defaultValue={b?.ndrEscalate ?? ""} placeholder="manager@courier.com" className="input mt-1 h-9 w-full" /></label>
              <label className="block text-[12.5px]">Always copy (CC)<input name="ndrCc" defaultValue={b?.ndrCc ?? ""} placeholder="optional" className="input mt-1 h-9 w-full" /></label>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button type="submit" disabled={busy} className="btn-primary h-9">{busy ? "Checking the mailbox…" : d.connected ? "Save" : "Connect mailbox"}</button>
            {d.connected && <Link to="?" className="btn-secondary h-9">Back to mail</Link>}
          </div>
        </Form>
      )}
      {d.manage && d.connected && (
        <Form method="post" className="mt-3 text-right" onSubmit={(e) => { if (!confirm("Disconnect this mailbox? Mail already here stays.")) e.preventDefault(); }}>
          <input type="hidden" name="intent" value="disconnect" />
          <button className="text-[12.5px] font-medium text-[#b42318] hover:underline">Disconnect mailbox</button>
        </Form>
      )}
    </div>
  );
}

function Inbox({ d }: { d: Data }) {
  const [sp, setSp] = useSearchParams();
  const t = sp.get("t");
  const [compose, setCompose] = useState(false);
  const sync = useFetcher<{ ok?: string; error?: string }>();
  const rev = useRevalidator();
  // New mail shows by itself
  useEffect(() => {
    const i = setInterval(() => { if (document.visibilityState === "visible" && rev.state === "idle") rev.revalidate(); }, 30_000);
    return () => clearInterval(i);
  }, [rev]);
  const open = (key: string | null) => { const n = new URLSearchParams(sp); if (key) n.set("t", key); else n.delete("t"); setSp(n); setCompose(false); };
  return (
    <div className="flex h-[calc(100dvh-96px)] min-h-[520px] flex-col">
      <PageHeader title="Mail" icon="mail" description={<span className="text-[12.5px]">{d.box?.address}{d.box?.lastSyncAt ? ` · checked ${when(d.box.lastSyncAt)}` : ""}{d.box?.error ? <span className="text-[#b42318]"> · {d.box.error}</span> : null}</span>}
        actions={<div className="flex gap-1.5">
          <button type="button" onClick={() => { setCompose(true); open(null); setCompose(true); }} className="btn-primary h-9"><Icon name="plus" className="h-4 w-4" />Write mail</button>
          <sync.Form method="post"><input type="hidden" name="intent" value="sync" /><button className="btn-secondary h-9" disabled={sync.state !== "idle"}>{sync.state !== "idle" ? "Checking…" : "Check now"}</button></sync.Form>
          {d.manage && <Link to="?settings=1" className="btn-secondary h-9">Settings</Link>}
        </div>} />
      {sync.data?.ok && <p className="mb-2 text-[12.5px] text-ink-soft">{sync.data.ok}</p>}
      {sync.data?.error && <div className="mb-2"><Notice tone="error">{sync.data.error}</Notice></div>}
      <div className="panel flex min-h-0 flex-1 overflow-hidden">
        <aside className={`flex w-full flex-col border-r border-rule md:w-[340px] ${t || compose ? "hidden md:flex" : ""}`}>
          <Form method="get" className="border-b border-rule p-2"><input name="q" defaultValue={d.q} placeholder="Search mail, AWB…" className="input h-8 w-full text-[13px]" /></Form>
          <ul className="min-h-0 flex-1 overflow-y-auto">
            {d.threads.length === 0 && <li className="p-6 text-center text-[13px] text-ink-faint">No mail yet.</li>}
            {d.threads.filter((x): x is NonNullable<typeof x> => Boolean(x)).map((x) => (
              <li key={x.key}>
                <button type="button" onClick={() => open(x.key)} className={`block w-full border-b border-rule px-3 py-2.5 text-left hover:bg-paper ${t === x.key ? "bg-[rgb(var(--brand)/0.07)]" : ""}`}>
                  <div className="flex items-baseline gap-2">
                    <span className={`min-w-0 flex-1 truncate text-[13px] ${x.unread ? "font-bold" : "font-medium"}`}>{x.who}</span>
                    <span className="shrink-0 text-[11.5px] text-ink-faint">{when(x.at)}</span>
                  </div>
                  <p className={`truncate text-[12.5px] ${x.unread ? "font-semibold" : ""}`}>{x.unread ? <span className="mr-1 inline-block h-2 w-2 rounded-full bg-[#2e90fa]" /> : null}{x.subject}</p>
                  <p className="truncate text-[12px] text-ink-faint">{x.awb ? <span className="mr-1 rounded bg-[#f2f4f7] px-1 text-[11px] text-ink-soft">AWB {x.awb}</span> : null}{x.snippet}</p>
                </button>
              </li>
            ))}
          </ul>
        </aside>
        <section className={`min-w-0 flex-1 overflow-y-auto ${!t && !compose ? "hidden md:block" : ""}`}>
          {compose ? <Composer onDone={(k) => { setCompose(false); if (k) open(k); }} onClose={() => setCompose(false)} />
            : d.thread ? <Thread d={d} onBack={() => open(null)} />
            : <div className="flex h-full items-center justify-center p-6 text-[13px] text-ink-faint">Choose a mail on the left, or write a new one.</div>}
        </section>
      </div>
    </div>
  );
}

function Thread({ d, onBack }: { d: Data; onBack: () => void }) {
  const th = d.thread!;
  const last = th.messages[th.messages.length - 1];
  const lastIn = [...th.messages].reverse().find((m) => m.direction === "in");
  const own = (d.box?.address ?? "").toLowerCase();
  const replyTo = lastIn ? lastIn.fromAddr : last.toAddr;
  const replyCc = [...new Set([...(lastIn?.toAddr ?? "").split(","), ...(lastIn?.cc ?? last.cc ?? "").split(",")].map((x) => x.trim()).filter((x) => x && x !== own && x !== replyTo))].join(", ");
  const [html, setHtml] = useState<Record<number, boolean>>({});
  return (
    <div className="p-4">
      <button type="button" onClick={onBack} className="mb-2 text-[12.5px] font-medium text-pine md:hidden">← All mail</button>
      <h2 className="text-[16px] font-semibold">{th.subject}</h2>
      {th.order && <p className="mt-1 text-[12.5px] text-ink-soft">Order <Link to={`/dashboard/orders/${encodeURIComponent(th.order.id)}`} className="font-semibold text-pine hover:underline">{th.order.name}</Link>{th.order.status ? ` · ${th.order.status}` : ""}</p>}
      <ul className="mt-3 space-y-3">
        {th.messages.map((m) => (
          <li key={m.id} className={`rounded-xl border p-3 ${m.direction === "out" ? "border-[rgb(var(--brand)/0.25)] bg-[rgb(var(--brand)/0.04)]" : "border-rule bg-white"}`}>
            <div className="flex flex-wrap items-baseline gap-x-2 text-[12.5px]">
              <b className="text-ink">{m.direction === "out" ? (m.sentBy ? `${m.sentBy} (you)` : "You") : m.fromName || m.fromAddr}</b>
              {m.direction === "in" && m.fromName && <span className="text-ink-faint">{m.fromAddr}</span>}
              <span className="ml-auto text-ink-faint">{new Date(m.at).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" })}</span>
            </div>
            <p className="text-[12px] text-ink-faint">To: {m.toAddr}{m.cc ? ` · Cc: ${m.cc}` : ""}{m.kind ? ` · NDR escalation ${m.kind === "ndr2" ? "2" : "1"}` : ""}{m.ticket ? ` · Ticket ${m.ticket}` : ""}
              {m.direction === "out" && m.delivery && <span className={`ml-1.5 rounded px-1.5 py-px text-[11px] font-semibold ${/deliver|open|click/.test(m.delivery) ? "bg-[#dcfce7] text-[#15803d]" : /bounce|fail|complain|suppress/.test(m.delivery) ? "bg-[#fee2e2] text-[#b91c1c]" : "bg-[#f1f5f9] text-ink-soft"}`}>{m.delivery === "sent" ? "Sending…" : m.delivery.replace(/_/g, " ")}</span>}</p>
            {m.html && html[m.id]
              ? <iframe title="Mail" sandbox="" srcDoc={`<base target="_blank"><style>body{font:14px/1.5 system-ui,sans-serif;margin:0;word-wrap:break-word}img{max-width:100%;height:auto}</style>${m.html}`} className="mt-2 h-[420px] w-full rounded-lg border border-rule bg-white" />
              : <pre className="mt-2 whitespace-pre-wrap break-words font-sans text-[13.5px] leading-relaxed">{m.text.replace(/\n{3,}/g, "\n\n").trim() || "(empty)"}</pre>}
            {m.html && <button type="button" onClick={() => setHtml((h) => ({ ...h, [m.id]: !h[m.id] }))} className="mt-1 text-[12px] font-medium text-pine hover:underline">{html[m.id] ? "Show plain text" : "Show as sent (formatted)"}</button>}
            {m.files.some((f) => /^image\/(png|jpe?g|gif|webp)/.test(f.type)) && (
              <div className="mt-2 flex flex-wrap gap-2">
                {m.files.filter((f) => /^image\/(png|jpe?g|gif|webp)/.test(f.type)).map((f) => (
                  <a key={`p${f.index}`} href={`mail/file/${m.id}/${f.index}`} target="_blank" rel="noreferrer" title={f.name}>
                    <img src={`mail/file/${m.id}/${f.index}`} alt={f.name} loading="lazy" className="max-h-64 max-w-full rounded-lg border border-rule bg-white object-contain" />
                  </a>
                ))}
              </div>
            )}
            {m.files.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {m.files.map((f) => (
                  <a key={f.index} href={`mail/file/${m.id}/${f.index}`} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 rounded-lg border border-rule bg-white px-2 py-1 text-[12px] hover:bg-paper">
                    📎 {f.name} <span className="text-ink-faint">{kb(f.size)}</span>
                  </a>
                ))}
              </div>
            )}
          </li>
        ))}
      </ul>
      <div className="mt-4">
        <Composer key={th.key + last.id} replyTo={last.id} to={replyTo} cc={replyCc} subject={/^re:/i.test(th.subject) ? th.subject : `Re: ${th.subject}`} />
      </div>
    </div>
  );
}

function Composer({ replyTo, to = "", cc = "", subject = "", onDone, onClose }: { replyTo?: number; to?: string; cc?: string; subject?: string; onDone?: (thread: string | null) => void; onClose?: () => void }) {
  const f = useFetcher<{ ok?: string; error?: string; thread?: string }>();
  const [files, setFiles] = useState<File[]>([]);
  const [showCc, setShowCc] = useState(Boolean(cc));
  const size = useMemo(() => files.reduce((n, x) => n + x.size, 0), [files]);
  const busy = f.state !== "idle";
  useEffect(() => {
    if (f.state === "idle" && f.data?.ok) { setFiles([]); onDone?.(f.data.thread ?? null); }
  }, [f.state, f.data]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <f.Form method="post" encType="multipart/form-data" className="rounded-xl border border-rule bg-white p-3" key={f.data?.ok ? "sent" : "draft"}>
      <input type="hidden" name="intent" value="send" />
      {replyTo && <input type="hidden" name="replyTo" value={replyTo} />}
      <div className="flex items-center justify-between">
        <h3 className="text-[13.5px] font-semibold">{replyTo ? "Reply" : "New mail"}</h3>
        {onClose && <button type="button" onClick={onClose} className="text-[12.5px] text-ink-faint hover:underline">Close</button>}
      </div>
      <div className="mt-2 space-y-2">
        <div className="flex gap-2">
          <input name="to" defaultValue={to} placeholder="To (emails, comma separated)" className="input h-9 min-w-0 flex-1 text-[13px]" required />
          {!showCc && <button type="button" onClick={() => setShowCc(true)} className="text-[12.5px] font-medium text-pine">Cc</button>}
        </div>
        {showCc && <input name="cc" defaultValue={cc} placeholder="Cc" className="input h-9 w-full text-[13px]" />}
        {!replyTo ? <input name="subject" defaultValue={subject} placeholder="Subject" className="input h-9 w-full text-[13px]" required /> : <input type="hidden" name="subject" value={subject} />}
        <textarea name="text" rows={replyTo ? 5 : 10} placeholder="Write your message…" className="input w-full py-2 text-[13.5px]" required />
        <div className="flex flex-wrap items-center gap-2">
          <label className="btn-secondary h-8 cursor-pointer px-3 text-[12.5px]">📎 Attach
            <input type="file" name="files" multiple className="hidden" onChange={(e) => setFiles(Array.from(e.target.files ?? []))} />
          </label>
          {files.map((x) => <span key={x.name} className="rounded bg-paper px-1.5 py-0.5 text-[11.5px]">{x.name} · {kb(x.size)}</span>)}
          {size > MAX_FILES_BYTES && <span className="text-[12px] text-[#b42318]">Files can be up to 10 MB in all.</span>}
          <button type="submit" disabled={busy || size > MAX_FILES_BYTES} className="btn-primary ml-auto h-9">{busy ? "Sending…" : "Send"}</button>
        </div>
        {f.data?.error && <Notice tone="error">{f.data.error}</Notice>}
        {f.data?.ok && <p className="text-[12.5px] text-[#067647]">✓ {f.data.ok}</p>}
      </div>
    </f.Form>
  );
}
