// Wai alerts for the delivery manager: an animated button above Wai's, with a popup list of what Wai found on
// WhatsApp about failed deliveries and returns (complaints with ready tickets, no replies, chats to read).
import { Link } from "@remix-run/react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Icon } from "./Icons";
import { WaiLogo } from "./Wai";

type A = {
  key: string; kind: "complaint" | "no_reply" | "asked" | "replied" | "not_sent"; about: "ndr" | "rto" | "other";
  storeId: number; store: string; orderId: string; name: string; customer: string; phone: string; city: string;
  said: string; text: string; summary?: string; at: string; chat: string | null; link: string; issueId?: number; ticket?: string[]; late?: boolean;
};

const LOOK: Record<A["kind"], { label: string; dot: string; chip: string }> = {
  complaint: { label: "Complaint · ticket ready", dot: "#d92d20", chip: "bg-[#fef3f2] text-[#b42318]" },
  no_reply: { label: "No reply · call them", dot: "#f79009", chip: "bg-[#fffaeb] text-[#b54708]" },
  not_sent: { label: "Couldn't message · call them", dot: "#667085", chip: "bg-[#f2f4f7] text-[#344054]" },
  replied: { label: "Customer replied", dot: "#2e90fa", chip: "bg-[#eff8ff] text-[#175cd3]" },
  asked: { label: "Wai asked · waiting", dot: "#12b76a", chip: "bg-[#ecfdf3] text-[#067647]" },
};
const ago = (iso: string) => {
  const m = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60_000));
  return m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
};

function ding() {
  try {
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new Ctx();
    [[880, 0], [1175, 0.12]].forEach(([f, t]) => {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.type = "sine"; o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, ctx.currentTime + t);
      g.gain.exponentialRampToValueAtTime(0.14, ctx.currentTime + t + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + t + 0.35);
      o.connect(g).connect(ctx.destination); o.start(ctx.currentTime + t); o.stop(ctx.currentTime + t + 0.4);
    });
    setTimeout(() => void ctx.close(), 900);
  } catch { /* sound blocked until the page is used */ }
}

export function WaiAlerts() {
  const [items, setItems] = useState<A[]>([]);
  const [open, setOpen] = useState(false);
  const [bump, setBump] = useState(0);
  const [msg, setMsg] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const known = useRef<Set<string> | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await fetch("/api/wai-alerts", { credentials: "same-origin", headers: { Accept: "application/json" } });
      if (!r.ok) return;
      const next = ((await r.json()) as { items: A[] }).items ?? [];
      const urgentNew = next.filter((a) => (a.kind === "complaint" || a.kind === "no_reply") && known.current && !known.current.has(`${a.key}:${a.kind}`));
      known.current = new Set(next.map((a) => `${a.key}:${a.kind}`));
      setItems(next);
      if (urgentNew.length) { setBump((b) => b + 1); ding(); }
    } catch { /* offline */ }
  }, []);
  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 45_000);
    window.addEventListener("focus", load);
    return () => { clearInterval(t); window.removeEventListener("focus", load); };
  }, [load]);

  const act = async (a: A, intent: "copied" | "done" | "seen") => {
    const fd = new FormData();
    fd.set("intent", intent); fd.set("storeId", String(a.storeId)); fd.set("id", intent === "seen" ? a.orderId : String(a.issueId ?? ""));
    if (intent !== "copied") setItems((l) => l.filter((x) => x.key !== a.key));
    const r = await fetch("/api/wai-alerts", { method: "POST", body: fd, credentials: "same-origin" }).then((x) => x.json()).catch(() => null) as { ok?: string; error?: string } | null;
    if (r?.ok || r?.error) { setMsg(r.ok ?? r.error ?? null); setTimeout(() => setMsg(null), 3500); }
  };
  const copy = (a: A, part: string, i: number) => {
    void navigator.clipboard?.writeText(part).then(() => {
      setCopied(`${a.key}-${i}`);
      if (i === (a.ticket?.length ?? 1) - 1) void act(a, "copied");
    });
  };

  if (!items.length) return null;
  const urgent = items.filter((a) => a.kind === "complaint" || a.kind === "no_reply" || a.kind === "not_sent").length;

  return (
    <>
      <style>{`
        @keyframes waRing{0%{transform:scale(1);opacity:.55}100%{transform:scale(1.9);opacity:0}}
        @keyframes waBob{0%,100%{transform:translateY(0)}50%{transform:translateY(-3px)}}
        @keyframes waShake{0%,100%{transform:rotate(0)}15%{transform:rotate(-14deg)}30%{transform:rotate(12deg)}45%{transform:rotate(-9deg)}60%{transform:rotate(6deg)}75%{transform:rotate(-3deg)}}
        @keyframes waPop{0%{transform:scale(.4)}60%{transform:scale(1.25)}100%{transform:scale(1)}}
        @keyframes waUp{from{transform:translateY(18px) scale(.97);opacity:0}to{transform:none;opacity:1}}
        @keyframes waSpin{to{transform:rotate(360deg)}}
        .wa-ring{animation:waRing 1.8s cubic-bezier(.2,.6,.3,1) infinite}
        .wa-ring2{animation:waRing 1.8s cubic-bezier(.2,.6,.3,1) .9s infinite}
        .wa-bob{animation:waBob 2.6s ease-in-out infinite}
        .wa-shake{animation:waShake .9s ease-in-out}
        .wa-pop{animation:waPop .45s cubic-bezier(.2,.9,.3,1.3)}
        .wa-up{animation:waUp .3s cubic-bezier(.2,.9,.3,1.15)}
        .wa-halo{animation:waSpin 6s linear infinite}
        @media (prefers-reduced-motion:reduce){.wa-ring,.wa-ring2,.wa-bob,.wa-shake,.wa-pop,.wa-up,.wa-halo{animation:none}}
      `}</style>

      {/* The button */}
      <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open} aria-label={`Wai alerts: ${items.length}`}
        title="Wai alerts · deliveries"
        className="wa-bob fixed bottom-[92px] right-5 z-[65] grid h-14 w-14 place-items-center rounded-full outline-none focus-visible:ring-4 focus-visible:ring-[#f79009]/40">
        {urgent > 0 && <><span className="wa-ring absolute inset-0 rounded-full bg-[#f04438]" /><span className="wa-ring2 absolute inset-0 rounded-full bg-[#f79009]" /></>}
        <span className="wa-halo absolute inset-0 rounded-full bg-[conic-gradient(from_0deg,#f04438,#f79009,#12b76a,#2e90fa,#f04438)] p-[3px] shadow-[0_10px_28px_-8px_rgba(240,68,56,.7)]">
          <span className="block h-full w-full rounded-full bg-[#0e1714]" />
        </span>
        <span key={bump} className={`relative grid h-10 w-10 place-items-center ${bump ? "wa-shake" : ""}`}>
          <WaiLogo className="h-9 w-9 rounded-xl" />
          <span className="absolute -bottom-1 -right-1 grid h-5 w-5 place-items-center rounded-full bg-white text-[#d92d20] shadow"><Icon name="bell" className="h-3 w-3" /></span>
        </span>
        <span key={`n${items.length}`} className="wa-pop absolute -right-1 -top-1 grid h-6 min-w-6 place-items-center rounded-full bg-[#d92d20] px-1.5 text-[11.5px] font-bold text-white ring-2 ring-white">
          {items.length > 99 ? "99+" : items.length}
        </span>
      </button>

      {/* The popup */}
      {open && (
        <div role="dialog" aria-label="Wai alerts"
          className="wa-up fixed bottom-[160px] right-4 z-[66] flex max-h-[min(70vh,620px)] w-[min(400px,calc(100vw-2rem))] flex-col overflow-hidden rounded-2xl bg-white shadow-[0_0_0_1px_rgba(16,24,40,.08),0_24px_48px_-12px_rgba(16,24,40,.35)]">
          <div className="flex items-center gap-2.5 bg-[linear-gradient(135deg,#0E1714,#0B5D4B)] px-4 py-3 text-white">
            <WaiLogo className="h-7 w-7 rounded-lg" />
            <div className="min-w-0 flex-1">
              <p className="text-[14px] font-semibold leading-tight">Wai alerts · Deliveries</p>
              <p className="text-[11.5px] text-white/70">{urgent ? `${urgent} need you now` : "Wai is on it, nothing urgent"}</p>
            </div>
            <button type="button" onClick={() => setOpen(false)} aria-label="Close" className="grid h-8 w-8 place-items-center rounded-lg hover:bg-white/10"><Icon name="close" className="h-4 w-4" /></button>
          </div>
          {msg && <p className="border-b border-rule bg-[#ecfdf3] px-4 py-2 text-[12px] text-[#067647]">{msg}</p>}
          <ul className="scroll-thin min-h-0 flex-1 divide-y divide-rule overflow-y-auto">
            {items.map((a) => {
              const L = LOOK[a.kind];
              return (
                <li key={a.key} className="px-4 py-3">
                  <div className="flex items-center gap-2">
                    <span className="relative h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: L.dot }}>
                      {(a.kind === "complaint" || a.kind === "no_reply") && <span className="wa-ring absolute inset-0 rounded-full" style={{ background: L.dot }} />}
                    </span>
                    <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${L.chip}`}>{L.label}</span>
                    {a.late && <span className="rounded-full bg-[#d92d20] px-2 py-0.5 text-[10.5px] font-bold text-white">LATE</span>}
                    <span className="ml-auto shrink-0 text-[11px] text-ink-faint">{ago(a.at)}</span>
                  </div>
                  <p className="mt-1.5 text-[13.5px] font-semibold">{a.name.replace(/^#/, "")} · {a.customer || "Customer"}<span className="font-normal text-ink-faint"> · {a.city}</span></p>
                  {a.said && <p className="text-[12.5px] text-ink-soft">Courier marked: <b className="text-ink">{a.said}</b></p>}
                  <p className="mt-0.5 text-[12.5px]">{a.text}</p>
                  {a.summary && <p className="mt-1 rounded-lg bg-[#eff8ff] px-2.5 py-1.5 text-[12.5px] text-[#1e3a5f]">💬 {a.summary}</p>}
                  {a.ticket && a.ticket.length > 0 && (
                    <div className="mt-2 space-y-1.5">
                      {a.ticket.map((t, i) => (
                        <div key={i} className="rounded-lg bg-[#f6f6f7] p-2 text-[12px]">
                          <p className="whitespace-pre-wrap">{t}</p>
                          <button type="button" onClick={() => copy(a, t, i)} className="mt-1.5 inline-flex h-7 items-center gap-1 rounded-md bg-[#0e1714] px-2.5 text-[11.5px] font-semibold text-white">
                            <Icon name={copied === `${a.key}-${i}` ? "check" : "copy"} className="h-3.5 w-3.5" />{copied === `${a.key}-${i}` ? "Copied" : a.ticket!.length > 1 ? `Copy part ${i + 1}` : "Copy ticket"}
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {a.phone && <a href={`tel:${a.phone}`} className="inline-flex h-8 items-center gap-1 rounded-lg bg-[#067647] px-3 text-[12px] font-semibold text-white"><Icon name="phone" className="h-3.5 w-3.5" />Call</a>}
                    {a.chat && <Link to={a.chat} onClick={() => setOpen(false)} className="btn-secondary h-8 px-3 text-[12px]">Open chat</Link>}
                    {a.kind === "complaint"
                      ? <button type="button" onClick={() => void act(a, "done")} className="btn-secondary h-8 px-3 text-[12px]">Solved</button>
                      : <button type="button" onClick={() => void act(a, "seen")} className="btn-secondary h-8 px-3 text-[12px]">Got it</button>}
                  </div>
                </li>
              );
            })}
          </ul>
          <Link to={items[0].link} onClick={() => setOpen(false)} className="border-t border-rule px-4 py-2.5 text-center text-[12.5px] font-semibold text-pine hover:bg-paper">Open Parcel alerts</Link>
        </div>
      )}
    </>
  );
}
