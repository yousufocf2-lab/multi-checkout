// One notification button above Wai's (bottom-right) with tabs:
//  • Follow-ups – the caller's follow-up calls that are due now (call / copy the number = one attempt)
//  • Deliveries – what Wai found on WhatsApp about failed deliveries and returns (for the delivery manager)
// Each person sees only the tabs that have something for them. A new due follow-up or an urgent delivery alert
// rings once and shakes the bell; a new follow-up also opens the panel on that tab.
import { Link } from "@remix-run/react";
import { softPing } from "~/lib/soft-ping";
import { useCallback, useEffect, useRef, useState } from "react";
import { Icon } from "./Icons";
import { WaiLogo } from "./Wai";

type A = {
  key: string; kind: "complaint" | "no_reply" | "asked" | "replied" | "not_sent" | "no_money" | "later_date" | "refused" | "boy" | "received"; about: "ndr" | "rto" | "other";
  storeId: number; store: string; orderId: string; orderLink: string; name: string; customer: string; phone: string; city: string;
  said: string; text: string; summary?: string; at: string; chat: string | null; link: string; issueId?: number; ticket?: string[]; late?: boolean;
  boy?: { phone?: string; shots: string[]; said?: string };
  mail?: { level1?: { at: string; ticket: string | null }; level2?: { at: string }; ready: boolean };
  state?: "open" | "solved" | "failed";
};
type Due = { id: string; kind?: "confirm" | "ofd"; name: string; customer: string; city: string; total: number; cod: boolean; followUpAt: string; note: string; items: string; link: string };
type Tab = "follow" | "delivery" | "solved" | "failed";

const LOOK: Record<A["kind"], { label: string; dot: string; chip: string }> = {
  complaint: { label: "Complaint · ticket ready", dot: "#d92d20", chip: "bg-[#fef3f2] text-[#b42318]" },
  no_reply: { label: "No reply · call them", dot: "#f79009", chip: "bg-[#fffaeb] text-[#b54708]" },
  not_sent: { label: "Couldn't message · call them", dot: "#667085", chip: "bg-[#f2f4f7] text-[#344054]" },
  replied: { label: "Customer replied", dot: "#2e90fa", chip: "bg-[#eff8ff] text-[#175cd3]" },
  asked: { label: "Wai asked · waiting", dot: "#12b76a", chip: "bg-[#ecfdf3] text-[#067647]" },
  received: { label: "EMERGENCY · Customer has it, courier not Delivered", dot: "#d92d20", chip: "bg-[#fef3f2] text-[#b42318]" },
  no_money: { label: "No money right now · no ticket", dot: "#7a5af8", chip: "bg-[#f4f3ff] text-[#5925dc]" },
  later_date: { label: "Wants delivery later · no ticket", dot: "#7a5af8", chip: "bg-[#f4f3ff] text-[#5925dc]" },
  refused: { label: "Customer wants to cancel · no ticket", dot: "#7a5af8", chip: "bg-[#f4f3ff] text-[#5925dc]" },
  boy: { label: "Delivery boy number", dot: "#0e9384", chip: "bg-[#f0fdf9] text-[#107569]" },
};
const inr = (p: number) => "₹" + Math.round(p / 100).toLocaleString("en-IN");
const ago = (iso: string) => {
  const m = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60_000));
  return m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
};
const late = (iso: string) => {
  const m = Math.floor((Date.now() - Date.parse(iso)) / 60_000);
  if (m < 1) return "due now";
  if (m < 60) return `${m} min late`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h ${m % 60}m late` : `${Math.floor(h / 24)}d late`;
};
const spaced = (p: string) => `${p.slice(0, 5)} ${p.slice(5)}`;

const ding = softPing; // short, gentle (was a long tone)

export function WaiAlerts({ followUps = true }: { followUps?: boolean }) {
  const [items, setItems] = useState<A[]>([]);
  const [due, setDue] = useState<Due[]>([]);
  const [open, setOpen] = useState(false);
  // The bell can be dragged anywhere on the screen; its place (distance from the bottom-right corner) is remembered
  const [pos, setPos] = useState<{ r: number; b: number }>({ r: 24, b: 88 });
  const drag = useRef<{ x: number; y: number; r: number; b: number; moved: boolean } | null>(null);
  useEffect(() => {
    try { const p = JSON.parse(localStorage.getItem("gp:bell-pos") ?? "null"); if (p && typeof p.r === "number" && typeof p.b === "number") setPos(clampBell(p)); } catch { /* storage off */ }
    const fit = () => setPos((p) => clampBell(p));
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, []);
  const onDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    drag.current = { x: e.clientX, y: e.clientY, r: pos.r, b: pos.b, moved: false };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    const d = drag.current; if (!d) return;
    const dx = e.clientX - d.x, dy = e.clientY - d.y;
    if (!d.moved && Math.hypot(dx, dy) < 6) return;
    d.moved = true;
    setPos(clampBell({ r: d.r - dx, b: d.b - dy }));
  };
  const onUp = () => {
    const d = drag.current; drag.current = null;
    if (!d) return;
    if (d.moved) { setPos((p) => { try { localStorage.setItem("gp:bell-pos", JSON.stringify(p)); } catch { /* storage off */ } return p; }); return; }
    setOpen((v) => !v);
  };
  const [tab, setTab] = useState<Tab>("delivery");
  const [opened, setOpened] = useState<Set<string>>(new Set()); // ticket parts read in full
  const [bump, setBump] = useState(0);
  const [msg, setMsg] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [shown, setShown] = useState<Record<string, { phone: string; copied: boolean }>>({});
  const [done, setDone] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<string | null>(null);
  const [mailOpen, setMailOpen] = useState<Record<string, { ticket: string; note: string }>>({});
  const [mailBusy, setMailBusy] = useState<string | null>(null);
  const known = useRef<Set<string> | null>(null);
  const knownDue = useRef<Set<string> | null>(null);

  const load = useCallback(async () => {
    try {
      const [a, f] = await Promise.all([
        fetch("/api/wai-alerts", { credentials: "same-origin", headers: { Accept: "application/json" } }).then((r) => (r.ok ? r.json() : { items: [] })).catch(() => ({ items: [] })),
        followUps ? fetch("/api/follow-ups-due", { credentials: "same-origin", headers: { Accept: "application/json" } }).then((r) => (r.ok ? r.json() : { items: [] })).catch(() => ({ items: [] })) : Promise.resolve({ items: [] }),
      ]) as [{ items: A[] }, { items: Due[] }];
      const next = a.items ?? [], nextDue = f.items ?? [];
      const urgentNew = next.filter((x) => (x.state ?? "open") === "open" && (x.kind === "complaint" || x.kind === "received" || x.kind === "no_reply" || x.kind === "no_money" || x.kind === "later_date" || x.kind === "refused") && known.current && !known.current.has(`${x.key}:${x.kind}`));
      const dueNew = nextDue.filter((x) => knownDue.current && !knownDue.current.has(x.id));
      const firstDue = knownDue.current == null && nextDue.length > 0;
      known.current = new Set(next.map((x) => `${x.key}:${x.kind}`));
      knownDue.current = new Set(nextDue.map((x) => x.id));
      setItems(next); setDue(nextDue);
      if (dueNew.length || firstDue) { setTab("follow"); setOpen(true); }
      if (urgentNew.length || dueNew.length || firstDue) { setBump((b) => b + 1); ding(); }
    } catch { /* offline */ }
  }, [followUps]);
  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 30_000);
    window.addEventListener("focus", load);
    return () => { clearInterval(t); window.removeEventListener("focus", load); };
  }, [load]);

  const dueList = due.filter((d) => !done.has(d.id));
  // Open: still to act on (newest first). Delivered → Solved; going back → Failed. Only Open rings and counts on the bell.
  const openItems = items.filter((a) => (a.state ?? "open") === "open");
  const solved = items.filter((a) => a.state === "solved");
  const failed = items.filter((a) => a.state === "failed");
  const total = dueList.length + openItems.length;
  // Show the tab that has something
  useEffect(() => {
    if (tab === "follow" && !dueList.length && openItems.length) setTab("delivery");
    if (tab === "delivery" && !openItems.length && dueList.length) setTab("follow");
  }, [tab, dueList.length, openItems.length]);

  if (!total && !solved.length && !failed.length) return null;
  const shownItems = tab === "solved" ? solved : tab === "failed" ? failed : openItems;

  const act = async (a: A, intent: "copied" | "done" | "seen" | "seen_flag" | "seen_boy") => {
    const fd = new FormData();
    fd.set("intent", intent); fd.set("storeId", String(a.storeId)); fd.set("id", intent === "seen" || intent === "seen_flag" || intent === "seen_boy" ? a.orderId : String(a.issueId ?? ""));
    if (intent !== "copied") setItems((l) => l.filter((x) => x.key !== a.key));
    const r = await fetch("/api/wai-alerts", { method: "POST", body: fd, credentials: "same-origin" }).then((x) => x.json()).catch(() => null) as { ok?: string; error?: string } | null;
    if (r?.ok || r?.error) { setMsg(r.ok ?? r.error ?? null); setTimeout(() => setMsg(null), 3500); }
  };
  // NDR escalation by mail: level 1 needs the courier's ticket number; level 2 goes in the same thread
  const sendMail = async (a: A, level: 1 | 2) => {
    const box = mailOpen[a.key] ?? { ticket: "", note: "" };
    if (level === 1 && !box.ticket.trim()) { setMsg("Type the courier's ticket number"); setTimeout(() => setMsg(null), 3500); return; }
    const fd = new FormData();
    fd.set("intent", `ndr${level}`); fd.set("storeId", String(a.storeId)); fd.set("id", a.orderId); fd.set("ticket", box.ticket.trim()); fd.set("note", box.note);
    setMailBusy(a.key);
    const r = await fetch("/api/wai-alerts", { method: "POST", body: fd, credentials: "same-origin" }).then((x) => x.json()).catch(() => null) as { ok?: string; error?: string } | null;
    setMailBusy(null);
    if (r?.ok) {
      const now = new Date().toISOString();
      setItems((l) => l.map((x) => x.key === a.key ? { ...x, mail: { ...(x.mail ?? { ready: true }), ...(level === 1 ? { level1: { at: now, ticket: box.ticket.trim() } } : { level2: { at: now } }) } } : x));
      setMailOpen((m) => { const n = { ...m }; delete n[a.key]; return n; });
    }
    setMsg(r?.ok ?? r?.error ?? "Couldn't send"); setTimeout(() => setMsg(null), 4000);
  };
  const when = (iso: string) => new Date(iso).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
  const copyPart = (a: A, part: string, i: number) => {
    void navigator.clipboard?.writeText(part).then(() => {
      setCopied(`${a.key}-${i}`);
      if (i === (a.ticket?.length ?? 1) - 1) void act(a, "copied");
    });
  };
  // A call or a copy from a follow-up is one call attempt
  const attempt = async (d: Due, call: boolean) => {
    setBusy(d.id);
    try {
      const fd = new FormData(); fd.set("orderId", d.id); fd.set("kind", d.kind ?? "confirm");
      const r = await fetch("/api/follow-ups-due", { method: "POST", body: fd, credentials: "same-origin" });
      const j = (await r.json()) as { phone?: string; error?: string };
      if (!j.phone) { setMsg(j.error ?? "Couldn't get the number."); setTimeout(() => setMsg(null), 3500); return; }
      let ok = false;
      if (!call) { try { await navigator.clipboard.writeText(j.phone); ok = true; } catch { /* number stays on screen */ } }
      setShown((s) => ({ ...s, [d.id]: { phone: j.phone!, copied: ok } }));
      if (call) window.location.href = `tel:+91${j.phone}`;
    } catch { setMsg("No connection. Try again."); setTimeout(() => setMsg(null), 3500); } finally { setBusy(null); }
  };

  const urgent = dueList.length + openItems.filter((a) => a.kind === "complaint" || a.kind === "no_reply" || a.kind === "not_sent").length;
  const tabs: { id: Tab; label: string; n: number }[] = [
    { id: "delivery" as const, label: "Open", n: openItems.length },
    ...(dueList.length ? [{ id: "follow" as const, label: "Follow-ups", n: dueList.length }] : []),
    { id: "solved" as const, label: "Solved", n: solved.length },
    { id: "failed" as const, label: "Failed", n: failed.length },
  ];

  return (
    <>
      <style>{`
        @keyframes waRing{0%{transform:scale(1);opacity:.45}100%{transform:scale(1.4);opacity:0}}
        @keyframes waShake{0%,100%{transform:rotate(0)}15%{transform:rotate(-14deg)}30%{transform:rotate(12deg)}45%{transform:rotate(-9deg)}60%{transform:rotate(6deg)}75%{transform:rotate(-3deg)}}
        @keyframes waPop{0%{transform:scale(.4)}60%{transform:scale(1.2)}100%{transform:scale(1)}}
        @keyframes waUp{from{transform:translateY(14px) scale(.98);opacity:0}to{transform:none;opacity:1}}
        @keyframes waSpin{to{transform:rotate(360deg)}}
        .wa-ring{animation:waRing 2s ease-out infinite}
        .wa-shake{animation:waShake .9s ease-in-out}
        .wa-pop{animation:waPop .45s cubic-bezier(.2,.9,.3,1.3)}
        .wa-up{animation:waUp .25s ease-out}
        .wa-halo{animation:waSpin 6s linear infinite}
        @media (prefers-reduced-motion:reduce){.wa-ring,.wa-shake,.wa-pop,.wa-up,.wa-halo{animation:none}}
      `}</style>

      {/* The button: right above Wai's (Wai sits 20 px from the corner, 56 px tall) */}
      <button type="button" onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={() => { drag.current = null; }}
        onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setOpen((v) => !v); } }}
        aria-expanded={open} aria-label={`Notifications: ${total}`} title="Notifications (drag to move)"
        style={{ right: pos.r, bottom: pos.b, touchAction: "none" }}
        className="fixed z-[45] grid h-12 w-12 cursor-grab select-none place-items-center rounded-full outline-none active:cursor-grabbing focus-visible:ring-4 focus-visible:ring-[#f79009]/40">
        {urgent > 0 && total > 0 && <span className="wa-ring absolute inset-0 rounded-full bg-[#f04438]" />}
        <span className="wa-halo absolute inset-0 rounded-full bg-[conic-gradient(from_0deg,#f04438,#f79009,#12b76a,#2e90fa,#f04438)] p-[2.5px] shadow-[0_8px_20px_-8px_rgba(16,24,40,.55)]">
          <span className="block h-full w-full rounded-full bg-[#0e1714]" />
        </span>
        <span key={bump} className={`relative grid place-items-center text-white ${bump ? "wa-shake" : ""}`}><Icon name="bell" className="h-[22px] w-[22px]" /></span>
        {total > 0 && <span key={`n${total}`} className="wa-pop absolute -right-1 -top-1 grid h-5 min-w-5 place-items-center rounded-full bg-[#d92d20] px-1 text-[11px] font-bold text-white ring-2 ring-white">
          {total > 99 ? "99+" : total}
        </span>}
      </button>

      {/* The panel */}
      {open && (
        <div role="dialog" aria-label="Notifications"
          style={panelAt(pos)}
          className="wa-up fixed z-[66] flex max-h-[min(72vh,640px)] w-[min(400px,calc(100vw-1.5rem))] flex-col overflow-hidden rounded-2xl bg-white shadow-[0_0_0_1px_rgba(16,24,40,.08),0_24px_48px_-12px_rgba(16,24,40,.35)]">
          <div className="flex items-center gap-2.5 bg-[linear-gradient(135deg,#0E1714,#0B5D4B)] px-4 pb-2 pt-3 text-white">
            <WaiLogo className="h-7 w-7 rounded-lg" />
            <div className="min-w-0 flex-1">
              <p className="text-[14px] font-semibold leading-tight">Notifications</p>
              <p className="text-[11.5px] text-white/70">{urgent ? `${urgent} need you now` : "Wai is on it, nothing urgent"}</p>
            </div>
            <button type="button" onClick={() => setOpen(false)} aria-label="Close" className="grid h-8 w-8 place-items-center rounded-lg hover:bg-white/10"><Icon name="close" className="h-4 w-4" /></button>
          </div>
          {tabs.length > 0 && (
            <div className="flex gap-1 bg-[#0B5D4B] px-3 pb-2" role="tablist">
              {tabs.map((t) => (
                <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} onClick={() => setTab(t.id)}
                  className={`flex h-8 flex-1 items-center justify-center gap-1.5 rounded-lg text-[12.5px] font-semibold transition ${tab === t.id ? "bg-white text-ink" : "text-white/80 hover:bg-white/10"}`}>
                  {t.label}<span className={`rounded-full px-1.5 text-[11px] ${tab === t.id ? (t.id === "solved" ? "bg-[#067647] text-white" : t.id === "failed" ? "bg-[#667085] text-white" : "bg-[#d92d20] text-white") : "bg-white/20"}`}>{t.n}</span>
                </button>
              ))}
            </div>
          )}
          {msg && <p className="border-b border-rule bg-[#ecfdf3] px-4 py-2 text-[12px] text-[#067647]">{msg}</p>}

          {tab === "follow" ? (
            <ul className="scroll-thin min-h-0 flex-1 divide-y divide-rule overflow-y-auto">
              {dueList.map((d) => {
                const s = shown[d.id];
                return (
                  <li key={d.id} className="px-4 py-3">
                    <div className="flex items-center gap-2">
                      <span className="relative h-2.5 w-2.5 shrink-0 rounded-full bg-[#f79009]"><span className="wa-ring absolute inset-0 rounded-full bg-[#f79009]" /></span>
                      <span className="rounded-full bg-[#fffaeb] px-2 py-0.5 text-[11px] font-semibold text-[#b54708]">{d.kind === "ofd" ? "Delivery follow-up" : "Follow-up call"}</span>
                      <span className="ml-auto shrink-0 text-[11px] font-medium text-[#b54708]">{late(d.followUpAt)}</span>
                    </div>
                    <p className="mt-1.5 text-[13.5px] font-semibold">{d.customer}<span className="font-normal text-ink-faint"> · {d.name}{d.city ? ` · ${d.city}` : ""}</span></p>
                    <p className="text-[12.5px] text-ink-soft">{inr(d.total)}{d.cod ? " COD" : ""}{d.items ? ` · ${d.items}` : ""}</p>
                    {d.note && <p className="mt-1 rounded-lg bg-[#fffaeb] px-2.5 py-1.5 text-[12px] italic text-[#7a2e0e]">{d.note}</p>}
                    {s ? (
                      <div className="mt-2 flex flex-wrap items-center gap-1.5">
                        <a href={`tel:+91${s.phone}`} className="num text-[15px] font-bold">{spaced(s.phone)}</a>
                        <span className="text-[11.5px] text-ink-faint">{s.copied ? "Copied · attempt saved" : "Attempt saved"}</span>
                        <Link to={d.link} onClick={() => { setDone((x) => new Set(x).add(d.id)); setOpen(false); }} className="btn-primary ml-auto h-8 px-3 text-[12px]">Update the order</Link>
                        <button type="button" onClick={() => setDone((x) => new Set(x).add(d.id))} className="btn-secondary h-8 px-3 text-[12px]">Done</button>
                      </div>
                    ) : (
                      <div className="mt-2 flex gap-1.5">
                        <button type="button" disabled={busy === d.id} onClick={() => void attempt(d, true)} className="inline-flex h-8 items-center gap-1 rounded-lg bg-[#067647] px-3 text-[12px] font-semibold text-white disabled:opacity-60"><Icon name="phone" className="h-3.5 w-3.5" />Call now</button>
                        <button type="button" disabled={busy === d.id} onClick={() => void attempt(d, false)} className="btn-secondary h-8 px-3 text-[12px]"><Icon name="copy" className="h-3.5 w-3.5" />Copy number</button>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          ) : (
            <ul className="scroll-thin min-h-0 flex-1 divide-y divide-rule overflow-y-auto">
              {!shownItems.length && <li className="px-4 py-8 text-center text-[12.5px] text-ink-faint">{tab === "solved" ? "Nothing solved in the last few days." : tab === "failed" ? "No failed parcels." : "All clear. Nothing open right now."}</li>}
              {shownItems.map((a) => {
                const L = LOOK[a.kind];
                return (
                  <li key={a.key} className="px-4 py-3">
                    <div className="flex items-center gap-2">
                      <span className="relative h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: L.dot }}>
                        {(a.kind === "complaint" || a.kind === "no_reply") && <span className="wa-ring absolute inset-0 rounded-full" style={{ background: L.dot }} />}
                      </span>
                      {a.state === "solved" ? <span className="rounded-full bg-[#ecfdf3] px-2 py-0.5 text-[11px] font-semibold text-[#067647]">Delivered · Solved</span>
                        : a.state === "failed" ? <span className="rounded-full bg-[#f2f4f7] px-2 py-0.5 text-[11px] font-semibold text-[#344054]">RTO · Failed</span>
                        : <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${L.chip}`}>{L.label}</span>}
                      {a.late && <span className="rounded-full bg-[#d92d20] px-2 py-0.5 text-[10.5px] font-bold text-white">LATE</span>}
                      <span className="ml-auto shrink-0 text-[11px] text-ink-faint">{ago(a.at)}</span>
                    </div>
                    <p className="mt-1.5 text-[13.5px] font-semibold">
                      <Link to={a.orderLink} onClick={() => setOpen(false)} className="underline-offset-2 hover:text-pine hover:underline">{a.name.replace(/^#/, "")}</Link> · {a.customer || "Customer"}<span className="font-normal text-ink-faint"> · {a.city}</span>
                    </p>
                    {a.said && <p className="text-[12.5px] text-ink-soft">Courier marked: <b className="text-ink">{a.said}</b></p>}
                    <p className="mt-0.5 text-[12.5px]">{a.text}</p>
                    {a.summary && <p className="mt-1 rounded-lg bg-[#eff8ff] px-2.5 py-1.5 text-[12.5px] text-[#1e3a5f]">💬 {a.summary}</p>}
                    {a.boy && (
                      <div className="mt-2 rounded-lg bg-[#f0fdf9] px-2.5 py-2 text-[12.5px] text-[#0b4a43]">
                        <p className="font-semibold">🛵 Delivery boy{a.boy.phone ? <>: <a href={`tel:${a.boy.phone}`} className="underline">{a.boy.phone}</a></> : ""}</p>
                        {a.boy.said && <p className="mt-0.5">{a.boy.said}</p>}
                        {a.boy.shots.length > 0 && (
                          <div className="mt-1.5 flex flex-wrap gap-1.5">
                            {a.boy.shots.map((u, i) => (
                              <a key={u} href={u} target="_blank" rel="noreferrer" className="block h-16 w-16 overflow-hidden rounded-md ring-1 ring-black/10" title={`Screenshot ${i + 1}`}>
                                <img src={u} alt={`Screenshot ${i + 1}`} className="h-full w-full object-cover" loading="lazy" />
                              </a>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                    {a.ticket && a.ticket.length > 0 && (
                      <div className="mt-2 space-y-1.5">
                        <p className="text-[11px] font-semibold uppercase tracking-wide text-ink-faint">Courier ticket{a.ticket.length > 1 ? ` · ${a.ticket.length} parts` : ""}</p>
                        {a.ticket.map((t, i) => {
                          const k = `${a.key}-${i}`, full = opened.has(k);
                          return (
                            <div key={i} className="flex items-start gap-2 rounded-lg bg-[#f6f6f7] p-2 text-[12px]">
                              <div className="min-w-0 flex-1">
                                <p className={full ? "whitespace-pre-wrap" : "truncate"}>{t}</p>
                                <button type="button" onClick={() => setOpened((x) => { const n = new Set(x); if (full) n.delete(k); else n.add(k); return n; })}
                                  className="mt-0.5 text-[11.5px] font-semibold text-pine hover:underline">{full ? "Show less" : "Read more"}</button>
                              </div>
                              <button type="button" onClick={() => copyPart(a, t, i)} title={a.ticket!.length > 1 ? `Copy part ${i + 1}` : "Copy ticket"}
                                className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md bg-[#0e1714] px-2.5 text-[11.5px] font-semibold text-white">
                                <Icon name={copied === k ? "check" : "copy"} className="h-3.5 w-3.5" />{copied === k ? "Copied" : a.ticket!.length > 1 ? `Copy ${i + 1}` : "Copy"}
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    )}
                    {a.mail && (
                      <div className="mt-2 rounded-lg border border-rule bg-white px-2.5 py-2 text-[12.5px]">
                        {a.mail.level1 && (
                          <p className="text-ink-soft">✉️ Mailed the courier {when(a.mail.level1.at)}{a.mail.level1.ticket ? <> · Ticket <b className="text-ink">{a.mail.level1.ticket}</b></> : null}
                            {a.mail.level2 ? <> · Escalated {when(a.mail.level2.at)}</> : null}</p>
                        )}
                        {!a.mail.ready ? <p className="text-ink-faint">Add the courier's NDR email in Mail → Settings to mail them from here.</p>
                          : !a.mail.level1 ? (mailOpen[a.key] ? (
                            <div className="space-y-1.5">
                              <input value={mailOpen[a.key].ticket} onChange={(e) => setMailOpen((m) => ({ ...m, [a.key]: { ...m[a.key], ticket: e.target.value } }))}
                                placeholder="Courier ticket number" className="input h-8 w-full text-[12.5px]" autoFocus />
                              <textarea value={mailOpen[a.key].note} onChange={(e) => setMailOpen((m) => ({ ...m, [a.key]: { ...m[a.key], note: e.target.value } }))}
                                placeholder="Anything to add (optional)" rows={2} className="input w-full py-1.5 text-[12.5px]" />
                              <div className="flex gap-1.5">
                                <button type="button" disabled={mailBusy === a.key} onClick={() => void sendMail(a, 1)} className="inline-flex h-8 items-center rounded-lg bg-[#0e1714] px-3 text-[12px] font-semibold text-white disabled:opacity-60">{mailBusy === a.key ? "Sending…" : "Send mail"}</button>
                                <button type="button" onClick={() => setMailOpen((m) => { const n = { ...m }; delete n[a.key]; return n; })} className="btn-secondary h-8 px-3 text-[12px]">Cancel</button>
                              </div>
                            </div>
                          ) : (
                            <button type="button" onClick={() => setMailOpen((m) => ({ ...m, [a.key]: { ticket: "", note: "" } }))} className="inline-flex h-8 items-center gap-1 rounded-lg bg-[#0e1714] px-3 text-[12px] font-semibold text-white">✉️ Mail courier (NDR)</button>
                          )) : !a.mail.level2 ? (
                            <button type="button" disabled={mailBusy === a.key} onClick={() => void sendMail(a, 2)} className="mt-1.5 inline-flex h-8 items-center rounded-lg border border-[#b42318] px-3 text-[12px] font-semibold text-[#b42318] disabled:opacity-60">{mailBusy === a.key ? "Sending…" : "Escalate (level 2)"}</button>
                          ) : null}
                      </div>
                    )}
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {a.phone && <a href={`tel:${a.phone}`} className="inline-flex h-8 items-center gap-1 rounded-lg bg-[#067647] px-3 text-[12px] font-semibold text-white"><Icon name="phone" className="h-3.5 w-3.5" />Call</a>}
                      {a.chat && <Link to={a.chat} onClick={() => setOpen(false)} className="btn-secondary h-8 px-3 text-[12px]">Open chat</Link>}
                      {a.kind === "complaint"
                        ? <button type="button" onClick={() => void act(a, "done")} className="btn-secondary h-8 px-3 text-[12px]">Solved</button>
                        : <button type="button" onClick={() => void act(a, a.kind === "boy" ? "seen_boy" : a.kind === "no_money" || a.kind === "later_date" || a.kind === "refused" || a.kind === "received" ? "seen_flag" : "seen")} className="btn-secondary h-8 px-3 text-[12px]">Got it</button>}
                    </div>
                  </li>
                );
              })}
              {tab === "delivery" && openItems[0] && <li><Link to={openItems[0].link} onClick={() => setOpen(false)} className="block px-4 py-2.5 text-center text-[12.5px] font-semibold text-pine hover:bg-paper">Open Parcel alerts</Link></li>}
            </ul>
          )}
        </div>
      )}
    </>
  );
}

const BELL = 48;
/** Keeps the bell fully on screen. */
function clampBell(p: { r: number; b: number }) {
  if (typeof window === "undefined") return p;
  return { r: Math.min(Math.max(8, p.r), window.innerWidth - BELL - 8), b: Math.min(Math.max(8, p.b), window.innerHeight - BELL - 8) };
}
/** The panel opens next to the bell: above it when the bell is low on the screen, below it when high; on its side horizontally. */
function panelAt(p: { r: number; b: number }): React.CSSProperties {
  if (typeof window === "undefined") return { right: 12, bottom: 148 };
  const W = window.innerWidth, H = window.innerHeight;
  const low = p.b < H / 2, rightSide = p.r < W / 2;
  return {
    ...(low ? { bottom: p.b + BELL + 12 } : { top: H - p.b + 12 }),
    ...(rightSide ? { right: Math.max(12, p.r - 12) } : { left: Math.max(12, W - p.r - BELL - 12) }),
  };
}
