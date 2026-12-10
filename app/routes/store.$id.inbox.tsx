import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/node";
import { addLesson, learnFromReply, questionBefore } from "~/lib/wai-lessons.server";
import { hiddenConversationSql } from "~/lib/inbox-rules.server";
import { HANDOFF_REASONS, clearHandoff, setWaiBlocked } from "~/lib/wa-ai.server";
import { json } from "@remix-run/node";
import { Link, useFetcher, useLoaderData, useParams, useRevalidator, useSearchParams } from "@remix-run/react";
import { and, asc, desc, eq, ilike, inArray, or, sql } from "drizzle-orm";
import { useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "~/components/Icons";
import { Spinner } from "~/components/ui";
import { db, orders, waConversations, waMessages } from "~/db.server";
import { can, requireStore, requireViewer } from "~/lib/auth.server";
import { WINDOW_MS, sendFollowup, sendReply, storeConversation, windowOpen } from "~/lib/inbox.server";
import { messaging, waReady } from "~/lib/rto.server";
import { ownConnected } from "~/lib/wa-own.server";
import { rupees } from "~/lib/wallet";
import { SHIP_STATUS_LABELS, type ShipStatus } from "~/lib/rto-shield";
import { getWallet, ratesFor } from "~/lib/wallet.server";

export async function loader({ request, params }: LoaderFunctionArgs) {
  const viewer = await requireViewer(request);
  const store = await requireStore(viewer, params.id);
  const url = new URL(request.url);
  const q = (url.searchParams.get("q") ?? "").trim().replace(/[%_]/g, "").slice(0, 40);
  const cid = Number(url.searchParams.get("c")) || null;
  const own = ownConnected(store.waOwn);
  const hidden = await hiddenConversationSql(store.id); // customers with a delivered order, on stores that hide them
  const [convs, m, rates] = await Promise.all([
    db.select().from(waConversations)
      .where(and(eq(waConversations.storeId, store.id), hidden, q ? or(ilike(waConversations.phone, `%${q}%`), ilike(waConversations.name, `%${q}%`)) : undefined))
      .orderBy(desc(waConversations.lastMessageAt)).limit(200),
    messaging(), getWallet(store.id).then(ratesFor),
  ]);
  // Last message of each conversation, in one query
  const previews = new Map<number, { body: string; direction: string; status: string | null }>();
  if (convs.length) {
    const rows = await db.selectDistinctOn([waMessages.conversationId], { conv: waMessages.conversationId, body: waMessages.body, direction: waMessages.direction, status: waMessages.status })
      .from(waMessages).where(inArray(waMessages.conversationId, convs.map((c) => c.id)))
      .orderBy(waMessages.conversationId, desc(waMessages.createdAt));
    for (const r of rows) previews.set(r.conv, r);
  }

  let active = null as null | {
    id: number; name: string; phone: string; line: string; lastInboundAt: string | null; open: boolean; closesAt: string | null; since: string;
    handoff: { reason: string; note: string; at: string; soft: boolean } | null;
    blocked: { by: string; at: string } | null;
    messages: { id: number; direction: string; kind: string; body: string; status: string | null; sentBy: string | null; charged: number; at: string; media: string | null; file: string | null }[];
    orders: { id: string; name: string; total: number; at: string; state: string; ship: string | null }[];
  };
  if (cid) {
    const c = await storeConversation(store.id, cid); // only this store's (visible) conversations
    if (c) {
      const [msgs, ords] = await Promise.all([
        db.select().from(waMessages).where(eq(waMessages.conversationId, c.id)).orderBy(asc(waMessages.createdAt)).limit(500),
        db.select({ id: orders.id, name: orders.shopifyOrderName, total: orders.total, at: orders.createdAt, status: orders.status, shippedAt: orders.shippedAt, cancelledAt: orders.cancelledAt, ship: orders.shipStatus, awb: orders.awb })
          .from(orders)
          .where(and(eq(orders.storeId, store.id), sql`right(regexp_replace(${orders.customer}->>'phone', '\\D', '', 'g'), 10) = ${c.phone.slice(-10)}`, inArray(orders.status, ["paid", "cod_placed", "cancelled"])))
          .orderBy(desc(orders.createdAt)).limit(10).catch(() => []),
      ]);
      if (c.unread) await db.update(waConversations).set({ unread: 0 }).where(eq(waConversations.id, c.id));
      active = {
        id: c.id, name: c.name, phone: c.phone, line: c.line, since: c.createdAt.toISOString(),
        handoff: c.ai?.handoff ? { reason: HANDOFF_REASONS[c.ai.handoff.reason] ?? "Needs a person", note: c.ai.handoff.note, at: c.ai.handoff.at, soft: Boolean(c.ai.handoff.soft) } : null,
        blocked: c.ai?.blocked ?? null,
        lastInboundAt: c.lastInboundAt?.toISOString() ?? null, open: windowOpen(c.lastInboundAt),
        closesAt: c.lastInboundAt ? new Date(c.lastInboundAt.getTime() + WINDOW_MS).toISOString() : null,
        messages: msgs.map((x) => ({ id: x.id, direction: x.direction, kind: x.kind, body: x.body, status: x.status, sentBy: x.sentBy, charged: x.chargedPaise, at: x.createdAt.toISOString(), media: x.media?.id || x.media?.url ? x.media.type : null, file: x.media?.filename ?? null })),
        orders: ords.map((o) => ({ id: o.id, name: o.name || `#${o.id.slice(-6).toUpperCase()}`, total: o.total, at: o.at.toISOString(), state: o.cancelledAt && !o.awb ? "Cancelled" : o.ship ? SHIP_STATUS_LABELS[o.ship as ShipStatus] ?? "Shipped" : o.cancelledAt ? "Cancelled" : o.shippedAt ? "Shipped" : o.status === "paid" ? "Paid" : "COD", ship: o.ship })),
      };
    }
  }
  const w = store.waOwn ?? {};
  return json({
    canBlockWai: can(viewer, "settings"), waiOn: Boolean(store.waAi?.on), canTeach: can(viewer, "settings"), storeCode: params.id ?? "",
    storeId: store.id, ready: waReady(m) || own, own, ownPhone: own ? (w.displayPhone || "") : "",
    followupReady: Boolean(m.waFollowupTemplate), ownFollowupReady: Boolean(w.followupTemplate),
    price: { reply: rates.waReply ?? 7, followup: rates.waFollowup ?? 150 },
    conversations: convs.map((c) => ({
      id: c.id, name: c.name, phone: c.phone, line: c.line, unread: c.id === active?.id ? 0 : c.unread, at: c.lastMessageAt.toISOString(),
      open: windowOpen(c.lastInboundAt), replied: Boolean(c.lastInboundAt), preview: previews.get(c.id) ?? null,
      handoff: c.ai?.handoff ? HANDOFF_REASONS[c.ai.handoff.reason] ?? "Needs a person" : null,
    })),
    active,
  });
}

export async function action({ request, params }: ActionFunctionArgs) {
  const viewer = await requireViewer(request);
  const store = await requireStore(viewer, params.id);
  const fd = await request.formData();
  const conv = Number(fd.get("conversation"));
  // A person finished a chat Wai handed over: Wai may answer this customer again
  if (fd.get("intent") === "handoffDone") { await clearHandoff(store.id, conv); return json({ ok: true }); }
  // Managers: stop Wai for this customer for good, or let it reply again
  if (fd.get("intent") === "waiBlock" || fd.get("intent") === "waiUnblock") {
    // Anyone in the team may turn Wai back on after an automatic stop (delivered / cancelled on a call); other stops are for managers
    const cur = fd.get("intent") === "waiUnblock" ? await storeConversation(store.id, conv) : null;
    const ruleStop = Boolean(cur?.ai?.blocked?.by.startsWith("Rule:"));
    if (!can(viewer, "settings") && !ruleStop) return json({ ok: false, error: "Only a manager can do this" }, { status: 403 });
    const who = viewer.role === "admin" ? (viewer.staff?.name ?? "Growpefy") : (viewer.member?.name ?? viewer.name);
    await setWaiBlocked(store.id, conv, fd.get("intent") === "waiBlock" ? who : null);
    return json({ ok: true });
  }
  const by = viewer.role === "admin" ? (viewer.staff ? `${viewer.staff.name} (Growpefy)` : "Growpefy admin") : (viewer.member?.name ?? viewer.name);
  // Teach Wai: what it should have said instead of one of its replies
  if (fd.get("intent") === "teach") {
    if (!can(viewer, "settings")) return json({ ok: false, error: "Only a manager can teach Wai" }, { status: 403 });
    if (!store.ownerId) return json({ ok: false, error: "This store has no owner" }, { status: 400 });
    const msgId = Number(fd.get("msg"));
    const [msg] = await db.select().from(waMessages).where(and(eq(waMessages.id, msgId), eq(waMessages.storeId, store.id), eq(waMessages.conversationId, conv))).limit(1);
    if (!msg) return json({ ok: false, error: "Message not found" }, { status: 404 });
    const question = String(fd.get("question") ?? "").trim() || await questionBefore(store.id, conv, msg.id);
    const r = await addLesson(store.ownerId, {
      storeIds: fd.get("scope") === "store" ? [store.id] : null, question, wrong: msg.body, answer: String(fd.get("answer") ?? ""),
      source: "correction", by, convId: conv,
    });
    return json("error" in r ? { ok: false, error: r.error } : { ok: true, taught: true }, { status: "error" in r ? 400 : 200 });
  }
  const r = fd.get("intent") === "followup" ? await sendFollowup(store, conv, by) : await sendReply(store, conv, String(fd.get("text") ?? ""), by);
  // Wai learns from how the team answers (the owner's own replies count right away, others wait for approval)
  if (r.ok && fd.get("intent") !== "followup") void learnFromReply(store, conv, String(fd.get("text") ?? ""), by, viewer.role === "owner" && !viewer.member);
  return json(r, { status: r.ok ? 200 : 400 });
}

// ---------- helpers ----------
const IST = { timeZone: "Asia/Kolkata" } as const;
const dayKey = (iso: string) => new Date(iso).toLocaleDateString("en-CA", IST);
const clock = (iso: string) => new Date(iso).toLocaleTimeString("en-IN", { ...IST, hour: "numeric", minute: "2-digit" });
function listTime(iso: string) {
  const k = dayKey(iso);
  const today = dayKey(new Date().toISOString());
  const yest = dayKey(new Date(Date.now() - 86400_000).toISOString());
  if (k === today) return clock(iso);
  if (k === yest) return "Yesterday";
  const d = new Date(iso);
  return Date.now() - d.getTime() < 6 * 86400_000 ? d.toLocaleDateString("en-IN", { ...IST, weekday: "short" }) : d.toLocaleDateString("en-IN", { ...IST, day: "numeric", month: "short" });
}
function dayLabel(iso: string) {
  const k = dayKey(iso);
  if (k === dayKey(new Date().toISOString())) return "Today";
  if (k === dayKey(new Date(Date.now() - 86400_000).toISOString())) return "Yesterday";
  return new Date(iso).toLocaleDateString("en-IN", { ...IST, weekday: "long", day: "numeric", month: "long", year: "numeric" });
}
const fmtPhone = (p: string) => (p.length === 10 ? `+91 ${p.slice(0, 5)} ${p.slice(5)}` : `+${p}`);
const AV = ["bg-emerald-100 text-emerald-800", "bg-sky-100 text-sky-800", "bg-violet-100 text-violet-800", "bg-amber-100 text-amber-800", "bg-rose-100 text-rose-800", "bg-teal-100 text-teal-800", "bg-indigo-100 text-indigo-800"];
const initials = (name: string) => {
  const parts = name.trim().split(/\s+/).filter((x) => /[a-z]/i.test(x));
  return parts.length ? (parts[0][0] + (parts[1]?.[0] ?? "")).toUpperCase() : "";
};

function Avatar({ name, id, size = "h-10 w-10 text-[13px]" }: { name: string; id: number; size?: string }) {
  const ini = initials(name);
  return (
    <span className={`relative flex shrink-0 items-center justify-center rounded-full font-semibold ${size} ${AV[id % AV.length]}`}>
      {ini || <Icon name="user" className="h-1/2 w-1/2" />}
    </span>
  );
}

type D = ReturnType<typeof useLoaderData<typeof loader>>;
type Filter = "all" | "unread" | "open" | "needs";

export default function Inbox() {
  const d = useLoaderData<typeof loader>();
  const [params, setParams] = useSearchParams();
  const revalidator = useRevalidator();
  const [filter, setFilter] = useState<Filter>("all");
  const [showInfo, setShowInfo] = useState(true);
  const [sheet, setSheet] = useState(false); // customer details as a full-screen sheet below xl (phones, tablets)
  useEffect(() => setSheet(false), [d.active?.id]);
  // New messages arrive through the webhook: refresh every few seconds while the page is open
  useEffect(() => {
    const t = setInterval(() => { if (document.visibilityState === "visible" && revalidator.state === "idle") revalidator.revalidate(); }, 6000);
    return () => clearInterval(t);
  }, [revalidator]);
  const open = (id: number) => { const p = new URLSearchParams(params); p.set("c", String(id)); setParams(p, { preventScrollReset: true }); };
  const counts = useMemo(() => ({
    all: d.conversations.length,
    unread: d.conversations.filter((c) => c.unread > 0).length,
    needs: d.conversations.filter((c) => c.handoff).length,
    open: d.conversations.filter((c) => c.open).length,
  }), [d.conversations]);
  const list = d.conversations.filter((c) => (filter === "unread" ? c.unread > 0 : filter === "open" ? c.open : filter === "needs" ? Boolean(c.handoff) : true));
  const cols = d.active && showInfo ? "lg:grid-cols-[340px_minmax(0,1fr)] xl:grid-cols-[340px_minmax(0,1fr)_300px]" : "lg:grid-cols-[340px_minmax(0,1fr)]";

  return (
    <div className="space-y-3">
      {!d.ready && (
        <div className="flex items-center gap-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          <Icon name="alert" className="h-4 w-4 shrink-0" />
          <span className="flex-1">WhatsApp isn't connected yet, so no chats will come in.</span>
          <Link to="../whatsapp" relative="path" className="font-semibold underline">Connect your number</Link>
        </div>
      )}
      <div className={`grid h-[calc(100dvh-150px)] min-h-[560px] overflow-hidden rounded-2xl border border-rule bg-surface shadow-[0_1px_2px_rgba(16,24,40,.04),0_8px_24px_-12px_rgba(16,24,40,.12)] ${cols}`}>
        {/* ---------- Conversation list ---------- */}
        <aside className={`min-h-0 flex-col border-rule lg:flex lg:border-r ${d.active ? "hidden" : "flex"}`}>
          <div className="space-y-3 border-b border-rule px-4 pb-3 pt-4">
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-[17px] font-semibold tracking-tight">Chats</h2>
                {d.own && d.ownPhone && <p className="num text-[11.5px] text-ink-faint">On {d.ownPhone}</p>}
              </div>
              <div className="flex items-center gap-2">
                {counts.unread > 0 && <span className="rounded-full bg-[#25D366]/15 px-2.5 py-1 text-[11px] font-semibold text-emerald-800">{counts.unread} unread</span>}
                {d.canTeach && <Link to="../wai-training" relative="path" className="rounded-full border border-rule px-2.5 py-1 text-[11px] font-semibold text-pine hover:bg-paper">🎓 Wai training</Link>}
              </div>
            </div>
            <label className="relative block">
              <Icon name="search" className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-faint" />
              <input type="search" defaultValue={params.get("q") ?? ""} placeholder="Search name or number"
                className="h-10 w-full rounded-xl border border-transparent bg-paper-sunk pl-9 pr-3 text-sm outline-none transition placeholder:text-ink-faint focus:border-pine/40 focus:bg-surface focus:ring-4 focus:ring-pine/10"
                onChange={(e) => { const p = new URLSearchParams(params); if (e.target.value) p.set("q", e.target.value); else p.delete("q"); setParams(p, { replace: true }); }} />
            </label>
            <div className="flex gap-1.5" role="tablist">
              {([["all", "All"], ["unread", "Unread"], ["open", "Chat open"], ...(d.conversations.some((c) => c.handoff) ? [["needs", "Needs you"]] : [])] as [Filter, string][]).map(([k, label]) => (
                <button key={k} type="button" role="tab" aria-selected={filter === k} onClick={() => setFilter(k)}
                  className={`flex items-center gap-1.5 rounded-full px-3 py-1.5 text-[12.5px] font-medium transition ${filter === k ? "bg-pine text-white" : "bg-paper-sunk text-ink-soft hover:text-ink"}`}>
                  {label}<span className={`num text-[11px] ${filter === k ? "text-white/75" : "text-ink-faint"}`}>{counts[k]}</span>
                </button>
              ))}
            </div>
          </div>
          <ul className="scroll-thin min-h-0 flex-1 overflow-y-auto px-2 py-2">
            {list.length === 0 && (
              <li className="flex flex-col items-center px-6 py-16 text-center">
                <span className="mb-3 grid h-14 w-14 place-items-center rounded-2xl bg-paper-sunk text-ink-faint"><Icon name="chat" className="h-6 w-6" /></span>
                <p className="text-sm font-semibold">{filter === "all" ? "No conversations yet" : filter === "unread" ? "You're all caught up" : "No open chats"}</p>
                <p className="mt-1 max-w-[240px] text-xs text-ink-soft">{filter === "all" ? (d.own ? "Messages customers send to your WhatsApp number appear here." : "Chats appear here after customers reply to an order message.") : "Nothing here right now."}</p>
              </li>
            )}
            {list.map((c) => {
              const on = d.active?.id === c.id;
              return (
                <li key={c.id}>
                  <button type="button" onClick={() => open(c.id)}
                    className={`group flex w-full items-center gap-3 rounded-xl px-2.5 py-2.5 text-left transition ${on ? "bg-pine-tint" : "hover:bg-paper"}`}>
                    <span className="relative">
                      <Avatar name={c.name} id={c.id} size="h-11 w-11 text-sm" />
                      {c.open && <span className="absolute bottom-0 right-0 h-3 w-3 rounded-full border-2 border-surface bg-[#25D366]" title="Chat open" />}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-baseline justify-between gap-2">
                        <span className={`truncate text-[14px] ${c.unread ? "font-semibold text-ink" : "font-medium text-ink"}`}>{c.name || fmtPhone(c.phone)}{c.handoff && <span className="ml-1.5 rounded bg-[#fde8e4] px-1.5 py-px align-middle text-[10px] font-semibold text-[#8e1f0b]" title={c.handoff}>Needs you</span>}</span>
                        <span className={`shrink-0 text-[11px] ${c.unread ? "font-semibold text-emerald-700" : "text-ink-faint"}`}>{listTime(c.at)}</span>
                      </span>
                      <span className="mt-0.5 flex items-center justify-between gap-2">
                        <span className={`flex min-w-0 items-center gap-1 truncate text-[12.5px] ${c.unread ? "font-medium text-ink" : "text-ink-soft"}`}>
                          {c.preview?.direction === "out" && <Ticks s={c.preview.status} />}
                          <span className="truncate">{c.preview ? c.preview.body.split("\n")[0] : c.replied ? "" : "Waiting for customer"}</span>
                        </span>
                        {c.unread > 0
                          ? <span className="num flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-[#25D366] px-1.5 text-[11px] font-bold text-white">{c.unread}</span>
                          : d.own && c.line !== "own" ? <span className="shrink-0 rounded bg-paper-sunk px-1.5 py-px text-[10px] font-medium text-ink-faint">Order msg</span> : null}
                      </span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </aside>

        {/* ---------- Thread ---------- */}
        {d.active ? (
          <Thread key={d.active.id} d={d} showInfo={showInfo} onInfo={() => { if (window.matchMedia("(min-width: 1280px)").matches) setShowInfo((v) => !v); else setSheet(true); }}
            onBack={() => { const p = new URLSearchParams(params); p.delete("c"); setParams(p); }} />
        ) : (
          <div className="hidden flex-col items-center justify-center bg-paper text-center lg:flex">
            <span className="mb-4 grid h-20 w-20 place-items-center rounded-3xl bg-surface text-[#25D366] shadow-sm ring-1 ring-rule"><Icon name="chat" className="h-9 w-9" /></span>
            <p className="text-lg font-semibold tracking-tight">Your WhatsApp inbox</p>
            <p className="mt-1 max-w-sm text-sm text-ink-soft">Pick a conversation on the left to read and reply. New messages show up here automatically.</p>
            <p className="mt-6 flex items-center gap-1.5 text-[11.5px] text-ink-faint"><Icon name="lock" className="h-3.5 w-3.5" />Only your team can see these chats</p>
          </div>
        )}

        {/* ---------- Customer details ---------- */}
        {d.active && showInfo && <Details d={d} />}
        {d.active && sheet && (
          <div className="fixed inset-0 z-50 flex flex-col bg-surface xl:hidden" role="dialog" aria-label="Customer details">
            <div className="flex h-14 shrink-0 items-center gap-2 border-b border-rule px-3">
              <button type="button" onClick={() => setSheet(false)} className="grid h-9 w-9 place-items-center rounded-lg text-ink-soft hover:bg-paper" aria-label="Back"><Icon name="arrow" className="h-4 w-4 rotate-180" /></button>
              <p className="text-[15px] font-semibold">Customer details</p>
            </div>
            <Details d={d} sheet />
          </div>
        )}
      </div>
      {!d.own && (
        <p className="px-1 text-[11.5px] text-ink-faint">
          Connect your own WhatsApp number in settings to reply from it.
        </p>
      )}
    </div>
  );
}

function useCountdown(closesAt: string | null) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 30_000); return () => clearInterval(t); }, []);
  if (!closesAt) return null;
  const ms = new Date(closesAt).getTime() - now;
  if (ms <= 0) return null;
  const h = Math.floor(ms / 3600_000);
  const m = Math.floor((ms % 3600_000) / 60_000);
  return h ? `${h}h ${m}m` : `${m}m`;
}

function Thread({ d, onBack, onInfo, showInfo }: { d: D; onBack: () => void; onInfo: () => void; showInfo: boolean }) {
  const a = d.active!;
  const send = useFetcher<{ ok: boolean; error?: string }>();
  const [text, setText] = useState("");
  const box = useRef<HTMLTextAreaElement>(null);
  const end = useRef<HTMLDivElement>(null);
  const left = useCountdown(a.closesAt);
  const ownLine = d.own && a.line === "own";
  useEffect(() => { end.current?.scrollIntoView({ block: "end" }); }, [a.messages.length]);
  useEffect(() => { if (send.state === "idle" && send.data?.ok) { setText(""); box.current?.focus(); } }, [send.state, send.data]);
  useEffect(() => { const t = box.current; if (t) { t.style.height = "auto"; t.style.height = `${Math.min(t.scrollHeight, 160)}px`; } }, [text]);
  const busy = send.state !== "idle";
  const submit = () => { if (text.trim() && !busy) send.submit({ intent: "reply", conversation: String(a.id), text }, { method: "post" }); };
  const pending = busy && send.formData?.get("intent") === "reply" ? String(send.formData.get("text") ?? "") : null;
  const [teachId, setTeachId] = useState<number | null>(null);
  // Attach a photo / video / audio / document (sent with the typed text as its caption)
  const { id: storeParam } = useParams();
  const revalidator = useRevalidator();
  const picker = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [fileBusy, setFileBusy] = useState(false);
  const [fileErr, setFileErr] = useState<string | null>(null);
  useEffect(() => { if (!file || !/^(image|video)\//.test(file.type)) { setPreview(null); return; } const u = URL.createObjectURL(file); setPreview(u); return () => URL.revokeObjectURL(u); }, [file]);
  useEffect(() => { setFile(null); setFileErr(null); }, [a.id]);
  const sendFile = async () => {
    if (!file || fileBusy) return;
    if (file.size > 16 * 1024 * 1024) { setFileErr("Files can be up to 16 MB."); return; }
    setFileBusy(true); setFileErr(null);
    try {
      const q = new URLSearchParams({ c: String(a.id), name: file.name, caption: text.trim() });
      const res = await fetch(`/store/${storeParam}/inbox/file?${q}`, { method: "POST", headers: { "Content-Type": file.type || "application/octet-stream" }, body: file });
      const j = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!j.ok) setFileErr(j.error ?? "Couldn't send the file");
      else { setFile(null); setText(""); revalidator.revalidate(); }
    } catch { setFileErr("Couldn't send the file. Check the connection and try again."); }
    setFileBusy(false);
  };

  // Group messages by day
  const groups: { day: string; items: typeof a.messages }[] = [];
  for (const m of a.messages) {
    const k = dayKey(m.at);
    if (groups.at(-1)?.day !== k) groups.push({ day: k, items: [] });
    groups.at(-1)!.items.push(m);
  }
  const followOk = ownLine ? d.ownFollowupReady : d.followupReady;

  return (
    <section className="flex min-h-0 min-w-0 flex-col">
      <header className="flex h-[68px] shrink-0 items-center gap-3 border-b border-rule bg-surface px-4">
        <button type="button" onClick={onBack} className="-ml-1 grid h-9 w-9 place-items-center rounded-lg text-ink-soft hover:bg-paper lg:hidden" aria-label="Back"><Icon name="arrow" className="h-4 w-4 rotate-180" /></button>
        <Avatar name={a.name} id={a.id} />
        <div className="min-w-0 flex-1">
          <p className="truncate text-[15px] font-semibold leading-tight">{a.name || fmtPhone(a.phone)}</p>
          <p className="mt-0.5 flex items-center gap-1.5 text-[12px] text-ink-faint">
            {a.open
              ? <><span className="h-1.5 w-1.5 rounded-full bg-[#25D366]" />Chat open{left ? ` · ${left} left` : ""}</>
              : a.lastInboundAt ? "24-hour window closed" : "Waiting for the customer to reply"}
          </p>
        </div>
        <a href={`https://wa.me/${a.phone.length === 10 ? `91${a.phone}` : a.phone}`} target="_blank" rel="noreferrer" title="Open in WhatsApp" aria-label="Open in WhatsApp"
          className="grid h-9 w-9 place-items-center rounded-lg text-ink-soft transition hover:bg-paper hover:text-ink"><Icon name="external" className="h-[18px] w-[18px]" /></a>
        <button type="button" onClick={onInfo} title="Customer details" aria-label="Customer details" aria-pressed={showInfo}
          className={`grid h-9 w-9 place-items-center rounded-lg transition ${showInfo ? "xl:bg-pine-tint xl:text-pine" : ""} text-ink-soft hover:bg-paper hover:text-ink`}><Icon name="user" className="h-[18px] w-[18px]" /></button>
      </header>
      <OrderStrip orders={a.orders} onOpen={onInfo} />
      {d.waiOn && (a.blocked ? (
        <div className="flex shrink-0 flex-wrap items-center gap-3 border-b border-rule bg-paper px-4 py-2">
          <img src="/wai-96.png" alt="" className="h-5 w-5 rounded-md opacity-60" />
          <p className="min-w-0 flex-1 text-[12.5px] text-ink-soft">Wai is off for this customer · stopped by {a.blocked.by}</p>
          {(d.canBlockWai || a.blocked.by.startsWith("Rule:")) && <button type="button" disabled={busy} onClick={() => send.submit({ intent: "waiUnblock", conversation: String(a.id) }, { method: "post" })} className="btn-secondary h-8 shrink-0 px-3 text-[12.5px]">Turn Wai back on</button>}
        </div>
      ) : d.canBlockWai ? (
        <div className="flex shrink-0 justify-end border-b border-rule px-4 py-1">
          <button type="button" disabled={busy} onClick={() => { if (confirm("Stop Wai for this customer? Wai won't reply to them until a manager turns it back on.")) send.submit({ intent: "waiBlock", conversation: String(a.id) }, { method: "post" }); }}
            className="text-[12px] font-medium text-ink-soft underline-offset-2 hover:text-ink hover:underline">Stop Wai for this customer</button>
        </div>
      ) : null)}
      {a.handoff && !a.blocked && (
        <div className="flex shrink-0 flex-wrap items-center gap-3 border-b border-[#f3c9bf] bg-[#fff3f0] px-4 py-2.5">
          <img src="/wai-96.png" alt="" className="h-6 w-6 rounded-md" />
          <div className="min-w-0 flex-1 text-[12.5px]">
            <p className="font-semibold text-[#8e1f0b]">{a.handoff.soft ? "Wai left a note for you" : `Wai handed this chat to you · ${a.handoff.reason}`}</p>
            {a.handoff.note && <p className="text-ink-soft">{a.handoff.note}</p>}
            <p className="text-[11px] text-ink-faint">{a.handoff.soft ? "Wai is still replying to the customer." : "Wai stays quiet here until you tap Done."}</p>
          </div>
          <button type="button" disabled={busy} onClick={() => send.submit({ intent: "handoffDone", conversation: String(a.id) }, { method: "post" })}
            className="btn-secondary h-8 shrink-0 px-3 text-[12.5px]">{a.handoff.soft ? "Done" : "Done · let Wai reply"}</button>
        </div>
      )}

      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto bg-[#f4f1ec] px-4 py-5 sm:px-8"
        style={{ backgroundImage: "radial-gradient(rgba(0,0,0,.045) 1px, transparent 1px)", backgroundSize: "16px 16px" }}>
        {groups.map((g) => (
          <div key={g.day} className="space-y-1">
            <div className="sticky top-0 z-10 flex justify-center py-2">
              <span className="rounded-lg bg-white/90 px-3 py-1 text-[11.5px] font-medium text-ink-soft shadow-sm backdrop-blur">{dayLabel(g.items[0].at)}</span>
            </div>
            {g.items.map((m, i) => {
              const out = m.direction === "out";
              const first = i === 0 || g.items[i - 1].direction !== m.direction;
              const sys = m.kind === "template" || m.kind === "auto" || m.kind === "followup";
              return (
                <div key={m.id} className={`flex ${teachId === m.id ? "flex-col items-end gap-2" : ""} ${out ? "justify-end" : "justify-start"} ${first ? "pt-2" : ""} ${d.canTeach && out && m.sentBy === "Wai" ? "pb-2" : ""}`}>
                  <div className={`relative max-w-[min(78%,560px)] rounded-2xl px-3 pb-1.5 pt-2 text-[14px] leading-[1.45] shadow-[0_1px_.5px_rgba(0,0,0,.13)] ${out ? "bg-[#d9fdd3] text-[#111b21]" : "bg-white text-[#111b21]"} ${first ? (out ? "rounded-tr-md" : "rounded-tl-md") : ""}`}>
                    {sys && (
                      <p className="mb-1 flex items-center gap-1 text-[10.5px] font-semibold uppercase tracking-wide text-emerald-700">
                        <Icon name={m.kind === "followup" ? "refresh" : m.kind === "auto" ? "zap" : "bag"} className="h-3 w-3" />
                        {m.kind === "template" ? "Order message" : m.kind === "auto" ? "Automatic reply" : "Follow-up"}
                      </p>
                    )}
                    {m.media && <MediaView msgId={m.id} type={m.media} file={m.file} />}
                    <p className="whitespace-pre-wrap break-words"><Linked text={m.body} /></p>
                    <p className="mt-0.5 flex items-center justify-end gap-1 text-[10.5px] text-[#667781]">
                      {out && m.sentBy && <span className="max-w-[140px] truncate">{m.sentBy} ·</span>}
                      {m.charged > 0 && <span>{rupees(m.charged)} ·</span>}
                      <span>{clock(m.at)}</span>
                      {out && <Ticks s={m.status} />}
                    </p>
                    {d.canTeach && out && m.sentBy === "Wai" && teachId !== m.id && (
                      <button type="button" onClick={() => setTeachId(m.id)} className="absolute -bottom-2.5 left-2 rounded-full border border-rule bg-white px-2 py-0.5 text-[10.5px] font-semibold text-pine shadow-sm hover:bg-paper">✏️ Teach Wai</button>
                    )}
                  </div>
                  {teachId === m.id && <TeachBox convId={a.id} msgId={m.id} question={lastAsk(g.items, i)} onClose={() => setTeachId(null)} />}
                </div>
              );
            })}
          </div>
        ))}
        {pending && (
          <div className="flex justify-end pt-1">
            <div className="max-w-[min(78%,560px)] rounded-2xl bg-[#d9fdd3]/70 px-3 pb-1.5 pt-2 text-[14px] text-[#111b21] shadow-sm">
              <p className="whitespace-pre-wrap break-words">{pending}</p>
              <p className="mt-0.5 flex justify-end text-[10.5px] text-[#667781]"><Icon name="clock" className="h-3 w-3" /></p>
            </div>
          </div>
        )}
        <div ref={end} />
      </div>

      <footer className="shrink-0 border-t border-rule bg-surface px-3 py-3 sm:px-4">
        {send.data && !send.data.ok && !busy && (
          <p className="mb-2 flex items-center gap-1.5 rounded-lg bg-red-50 px-3 py-2 text-xs font-medium text-bad" role="alert"><Icon name="alert" className="h-3.5 w-3.5" />{send.data.error}</p>
        )}
        {!a.lastInboundAt ? (
          <p className="flex items-center justify-center gap-2 rounded-xl bg-paper px-3 py-3 text-center text-[13px] text-ink-soft"><Icon name="lock" className="h-4 w-4" />You can reply once the customer messages you on WhatsApp.</p>
        ) : a.open ? (
          <div>
            {fileErr && <p className="mb-2 flex items-center gap-1.5 rounded-lg bg-red-50 px-3 py-2 text-xs font-medium text-bad" role="alert"><Icon name="alert" className="h-3.5 w-3.5" />{fileErr}</p>}
            {file && (
              <div className="mb-2 flex items-center gap-3 rounded-xl border border-rule bg-paper p-2">
                {preview && file.type.startsWith("image/") ? <img src={preview} alt="" className="h-14 w-14 rounded-lg object-cover" />
                  : preview ? <video src={preview} className="h-14 w-14 rounded-lg object-cover" muted />
                  : <span className="grid h-14 w-14 place-items-center rounded-lg bg-surface text-[11px] font-semibold uppercase text-ink-soft">{file.name.split(".").pop()?.slice(0, 4) || "file"}</span>}
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[13px] font-medium">{file.name}</p>
                  <p className="text-[11.5px] text-ink-faint">{(file.size / 1024 / 1024).toFixed(1)} MB · {file.type.startsWith("audio/") ? "sent without the text" : "the text you type goes with it"}</p>
                </div>
                <button type="button" onClick={() => setFile(null)} disabled={fileBusy} aria-label="Remove file" className="grid h-8 w-8 place-items-center rounded-lg text-ink-soft hover:bg-surface"><Icon name="close" className="h-4 w-4" /></button>
              </div>
            )}
            <div className="flex items-end gap-2 rounded-2xl border border-rule bg-paper px-2 py-1.5 transition focus-within:border-pine/40 focus-within:bg-surface focus-within:ring-4 focus-within:ring-pine/10">
              <input ref={picker} type="file" className="hidden" accept="image/*,video/*,audio/*,application/pdf,.doc,.docx,.xls,.xlsx,.csv,.txt,.zip"
                onChange={(e) => { const f = e.target.files?.[0] ?? null; e.target.value = ""; setFileErr(null); setFile(f); }} />
              <button type="button" onClick={() => picker.current?.click()} disabled={fileBusy} aria-label="Attach a photo, video, audio or file" title="Photo, video, audio or file"
                className="mb-0.5 grid h-10 w-10 shrink-0 place-items-center rounded-full text-ink-soft transition hover:bg-surface hover:text-ink">
                <svg viewBox="0 0 24 24" className="h-[20px] w-[20px]" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M21.4 11.1l-8.5 8.5a5.5 5.5 0 0 1-7.8-7.8l8.5-8.5a3.7 3.7 0 0 1 5.2 5.2l-8.5 8.5a1.8 1.8 0 0 1-2.6-2.6l7.8-7.8" /></svg>
              </button>
              <textarea ref={box} value={text} onChange={(e) => setText(e.target.value.slice(0, ownLine ? 4000 : 1000))} rows={1} placeholder={file ? "Add a caption (optional)" : "Type a message"}
                onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); if (file) void sendFile(); else submit(); } }}
                className="no-focus-outline max-h-40 min-h-[40px] flex-1 resize-none border-0 bg-transparent px-2 py-2 text-[14px] outline-none placeholder:text-ink-faint" />
              <button type="button" onClick={() => (file ? void sendFile() : submit())} disabled={busy || fileBusy || (!file && !text.trim())} aria-label="Send"
                className="mb-0.5 grid h-10 w-10 shrink-0 place-items-center rounded-full bg-[#25D366] text-white shadow-sm transition hover:bg-[#1fb658] disabled:bg-paper-sunk disabled:text-ink-faint">
                {busy || fileBusy ? <Spinner /> : <Icon name="send" className="h-[18px] w-[18px]" />}
              </button>
            </div>
            <p className="mt-1.5 flex flex-wrap items-center gap-x-2 px-1 text-[11px] text-ink-faint">
              <span>Enter to send · Shift + Enter for a new line</span>
            </p>
          </div>
        ) : (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-paper px-3.5 py-3">
            <p className="flex items-start gap-2 text-[12.5px] text-ink-soft"><Icon name="clock" className="mt-0.5 h-4 w-4 shrink-0" />It's been over 24 hours since the customer's last message. WhatsApp only allows an approved follow-up now.</p>
            {followOk
              ? <button type="button" disabled={busy} onClick={() => send.submit({ intent: "followup", conversation: String(a.id) }, { method: "post" })} className="btn-primary shrink-0">{busy ? <Spinner /> : "Send follow-up"}</button>
              : ownLine ? <Link to="../whatsapp" relative="path" className="shrink-0 text-xs font-semibold text-pine hover:underline">Add a follow-up template</Link>
                : <span className="text-[11px] text-ink-faint">Follow-up isn't set up yet</span>}
          </div>
        )}
      </footer>
    </section>
  );
}

/** Colour of an order's status pill. */
function orderTone(o: { state: string; ship: string | null }) {
  if (o.state === "Cancelled" || o.ship === "cancelled") return "bg-red-50 text-bad";
  if (o.ship === "delivered") return "bg-emerald-50 text-good";
  if (o.ship === "rto" || o.ship === "rto_transit" || o.ship === "returned") return "bg-red-50 text-bad";
  if (o.ship === "ndr") return "bg-orange-50 text-orange-800";
  if (o.ship === "out_for_delivery") return "bg-violet-50 text-violet-800";
  if (o.ship) return "bg-sky-50 text-sky-800";
  return o.state === "Paid" ? "bg-emerald-50 text-good" : "bg-amber-50 text-amber-800";
}

/** Phones and tablets: the customer's orders in one thin, scrollable row under the chat header (tap → full details). */
function OrderStrip({ orders, onOpen }: { orders: { id: string; name: string; total: number; state: string; ship: string | null }[]; onOpen: () => void }) {
  const delivered = orders.filter((o) => o.ship === "delivered").length;
  const rto = orders.filter((o) => o.ship === "rto" || o.ship === "rto_transit" || o.ship === "returned").length;
  return (
    <button type="button" onClick={onOpen} aria-label="Customer's orders"
      className="scroll-thin flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-rule bg-surface px-3 py-1.5 text-left xl:hidden">
      <span className="shrink-0 text-[11.5px] font-semibold text-ink-soft">
        {orders.length ? `${orders.length}${orders.length === 10 ? "+" : ""} order${orders.length === 1 ? "" : "s"}` : "No orders yet"}
        {delivered > 0 && <span className="text-good"> · {delivered} delivered</span>}{rto > 0 && <span className="text-bad"> · {rto} RTO</span>}
      </span>
      {orders.slice(0, 4).map((o) => (
        <span key={o.id} className={`num shrink-0 whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-semibold ${orderTone(o)}`}>
          {o.name} · {rupees(o.total)} · {o.state}
        </span>
      ))}
    </button>
  );
}

function Details({ d, sheet }: { d: D; sheet?: boolean }) {
  const a = d.active!;
  const [copied, setCopied] = useState(false);
  const spent = a.orders.filter((o) => o.state !== "Cancelled").reduce((s, o) => s + o.total, 0);
  const tone = orderTone;
  const delivered = a.orders.filter((o) => o.ship === "delivered").length;
  const rto = a.orders.filter((o) => o.ship === "rto" || o.ship === "rto_transit" || o.ship === "returned").length;
  return (
    <aside className={sheet ? "scroll-thin min-h-0 flex-1 overflow-y-auto bg-surface" : "scroll-thin hidden min-h-0 overflow-y-auto border-l border-rule bg-surface xl:block"}>
      <div className="flex flex-col items-center border-b border-rule px-5 pb-5 pt-7 text-center">
        <Avatar name={a.name} id={a.id} size="h-20 w-20 text-2xl" />
        <p className="mt-3 text-[16px] font-semibold">{a.name || "Customer"}</p>
        <button type="button" onClick={() => { void navigator.clipboard?.writeText(fmtPhone(a.phone)); setCopied(true); setTimeout(() => setCopied(false), 1500); }}
          className="num mt-0.5 flex items-center gap-1.5 text-[13px] text-ink-soft hover:text-ink" title="Copy number">
          {fmtPhone(a.phone)}<Icon name={copied ? "check" : "copy"} className="h-3.5 w-3.5" />
        </button>
        <div className="mt-4 grid w-full grid-cols-2 gap-2">
          <div className="rounded-xl bg-paper px-3 py-2.5"><p className="num text-[15px] font-semibold">{a.orders.length}{a.orders.length === 10 ? "+" : ""}</p><p className="text-[11px] text-ink-faint">Orders{a.orders.some((o) => o.state === "Cancelled") ? ` · ${a.orders.filter((o) => o.state === "Cancelled").length} cancelled` : ""}</p></div>
          <div className="rounded-xl bg-paper px-3 py-2.5"><p className="num text-[15px] font-semibold">{rupees(spent)}</p><p className="text-[11px] text-ink-faint">Spent</p></div>
          {(delivered > 0 || rto > 0) && <>
            <div className="rounded-xl bg-paper px-3 py-2.5"><p className="num text-[15px] font-semibold text-good">{delivered}</p><p className="text-[11px] text-ink-faint">Delivered</p></div>
            <div className="rounded-xl bg-paper px-3 py-2.5"><p className={`num text-[15px] font-semibold ${rto ? "text-bad" : ""}`}>{rto}</p><p className="text-[11px] text-ink-faint">RTO</p></div>
          </>}
        </div>
      </div>

      <dl className="space-y-3 border-b border-rule px-5 py-4 text-[12.5px]">
        <div className="flex justify-between gap-3"><dt className="text-ink-faint">Chatting on</dt><dd className="font-medium">{d.own && a.line === "own" ? "Your number" : "Order messages"}</dd></div>
        <div className="flex justify-between gap-3"><dt className="text-ink-faint">Customer since</dt><dd className="font-medium">{new Date(a.since).toLocaleDateString("en-IN", { ...IST, day: "numeric", month: "short", year: "numeric" })}</dd></div>
        <div className="flex justify-between gap-3"><dt className="text-ink-faint">Last message from them</dt><dd className="font-medium">{a.lastInboundAt ? `${listTime(a.lastInboundAt)}` : "Not yet"}</dd></div>
      </dl>

      <div className="px-5 py-4">
        <div className="mb-2 flex items-center justify-between">
          <p className="text-[12px] font-semibold uppercase tracking-wide text-ink-faint">Orders</p>
          {a.orders.length > 0 && <Link to={`/dashboard/orders?q=${a.phone.slice(-10)}`} className="text-[12px] font-medium text-pine hover:underline">View all</Link>}
        </div>
        {a.orders.length === 0 ? (
          <p className="rounded-xl bg-paper px-3 py-4 text-center text-[12.5px] text-ink-soft">No orders with this number yet</p>
        ) : (
          <ul className="space-y-1.5">
            {a.orders.map((o) => (
              <li key={o.id}>
                <Link to={`/dashboard/orders/${encodeURIComponent(o.id)}`} className="flex items-center gap-3 rounded-xl border border-rule px-3 py-2.5 transition hover:border-rule-strong hover:bg-paper">
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[13px] font-semibold">{o.name}</span>
                    <span className="block text-[11px] text-ink-faint">{new Date(o.at).toLocaleDateString("en-IN", { ...IST, day: "numeric", month: "short" })} · <span className="num">{rupees(o.total)}</span></span>
                  </span>
                  <span className={`shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-semibold ${tone(o)}`}>{o.state}</span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </div>
    </aside>
  );
}

/** The customer's message(s) just before a Wai reply (same day's list), for the Teach box. */
function lastAsk(items: { direction: string; body: string }[], i: number) {
  const out: string[] = [];
  for (let k = i - 1; k >= 0; k--) { if (items[k].direction === "out") { if (out.length) break; continue; } out.unshift(items[k].body); }
  return out.join("\n");
}

/** Teach Wai what it should have said. Saved as a lesson Wai follows from its next reply on. */
function TeachBox({ convId, msgId, question, onClose }: { convId: number; msgId: number; question: string; onClose: () => void }) {
  const f = useFetcher<{ ok: boolean; error?: string; taught?: boolean }>();
  const busy = f.state !== "idle";
  if (f.data?.taught) return (
    <div className="w-full max-w-[min(92%,560px)] rounded-2xl border border-emerald-200 bg-emerald-50 px-3 py-2.5 text-[13px] text-emerald-900">
      ✅ Wai learnt this. It follows it from the next reply, in all chats. <button type="button" onClick={onClose} className="ml-1 font-semibold underline">Close</button>
    </div>
  );
  return (
    <f.Form method="post" className="w-full max-w-[min(92%,560px)] space-y-2 rounded-2xl border border-rule bg-white p-3 text-[13px] shadow-md">
      <input type="hidden" name="intent" value="teach" />
      <input type="hidden" name="conversation" value={convId} />
      <input type="hidden" name="msg" value={msgId} />
      <p className="font-semibold">Teach Wai</p>
      <label className="block"><span className="text-[11.5px] font-medium text-ink-soft">When a customer asks</span>
        <textarea name="question" defaultValue={question} rows={2} className="input mt-1 w-full py-1.5 text-[13px]" /></label>
      <label className="block"><span className="text-[11.5px] font-medium text-ink-soft">Wai should say / do (write it your way, Wai puts it in its own words)</span>
        <textarea name="answer" required rows={4} autoFocus placeholder="e.g. Never say they can check the watch before paying. Say it's sealed packed, open box only on prepaid, 7-day replacement on this WhatsApp…" className="input mt-1 w-full py-1.5 text-[13px]" /></label>
      <div className="flex flex-wrap items-center gap-2">
        <select name="scope" className="input h-8 py-0 text-[12.5px]" defaultValue="all"><option value="all">All my stores</option><option value="store">Only this store</option></select>
        <span className="flex-1" />
        <button type="button" onClick={onClose} className="btn-secondary h-8 px-3 text-[12.5px]">Cancel</button>
        <button type="submit" disabled={busy} className="btn-primary h-8 px-3 text-[12.5px]">{busy ? "Saving…" : "Teach"}</button>
      </div>
      {f.data && !f.data.ok && <p className="text-[12px] text-bad">{f.data.error}</p>}
    </f.Form>
  );
}

/** Message text with its web links clickable (e.g. a customer's 📍 location opens in Maps). */
function Linked({ text }: { text: string }) {
  const parts = text.split(/(https?:\/\/[^\s]+)/g);
  return <>{parts.map((p, i) => (/^https?:\/\//.test(p)
    ? <a key={i} href={p} target="_blank" rel="noreferrer noopener" className="break-all text-[#027eb5] underline">{/maps\.google\./.test(p) ? "📍 Open in Maps" : p}</a>
    : <span key={i}>{p}</span>))}</>;
}

function Ticks({ s }: { s: string | null }) {
  if (s === "failed") return <span className="inline-flex text-bad" title="Not delivered"><Icon name="alert" className="h-3.5 w-3.5" /></span>;
  const read = s === "read";
  if (s === "read" || s === "delivered") {
    return (
      <svg viewBox="0 0 18 12" className={`h-3 w-[17px] shrink-0 ${read ? "text-[#53bdeb]" : "text-[#8696a0]"}`} fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-label={read ? "Read" : "Delivered"}>
        <path d="M1.5 6.5l3 3 6-7.5" /><path d="M7.5 9.5l.5.5 6-7.5" />
      </svg>
    );
  }
  if (s === "sent") return <svg viewBox="0 0 12 12" className="h-3 w-3 shrink-0 text-[#8696a0]" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-label="Sent"><path d="M1.5 6.5l3 3 6-7.5" /></svg>;
  return null;
}

/** A photo / voice note / video / document in the chat (from the customer, Wai or the team), loaded when the chat is open. */
function MediaView({ msgId, type, file }: { msgId: number; type: string; file?: string | null }) {
  const { id } = useParams();
  const src = `/store/${id}/inbox/media/${msgId}`;
  const [failed, setFailed] = useState(false);
  if (failed) return <p className="mb-1 text-[12px] text-ink-faint">This file is no longer available on WhatsApp.</p>;
  if (type === "image" || type === "sticker")
    return <a href={src} target="_blank" rel="noreferrer"><img src={src} alt="Photo" loading="lazy" onError={() => setFailed(true)} className="mb-1 max-h-72 max-w-full rounded-lg object-contain" /></a>;
  if (type === "audio") return <audio controls preload="none" src={src} onError={() => setFailed(true)} className="mb-1 h-10 w-64 max-w-full" />;
  if (type === "video") return <video controls preload="metadata" src={src} onError={() => setFailed(true)} className="mb-1 max-h-72 max-w-full rounded-lg" />;
  return (
    <a href={src} target="_blank" rel="noreferrer" className="mb-1 flex items-center gap-2.5 rounded-lg bg-black/[.04] px-2.5 py-2 hover:bg-black/[.07]">
      <span className="grid h-9 w-9 shrink-0 place-items-center rounded-md bg-white text-[10px] font-bold uppercase text-ink-soft">{file?.split(".").pop()?.slice(0, 4) || "file"}</span>
      <span className="min-w-0 truncate text-[13px] font-medium text-pine">{file || "Open the file"}</span>
      <Icon name="download" className="h-4 w-4 shrink-0 text-ink-soft" />
    </a>
  );
}
