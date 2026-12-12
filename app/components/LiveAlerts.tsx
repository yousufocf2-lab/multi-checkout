// Live alerts on every dashboard page: a toast (and a phone/desktop notification when allowed) for every new order,
// and a confetti blast for every delivery. Polls /api/feed every 20s.
import { useEffect, useRef, useState } from "react";
import { inQuiet, prefsWithDefaults, soundUrl, type NotifyPrefs } from "~/lib/notify-prefs";

type Ev = { key: string; kind: "order" | "delivered"; at: string; store: string; name: string; customer: string; amount: number; items: string; mine: boolean; place?: string; pay?: string };
type Toast = Ev & { id: number };

const inr = (p: number) => "₹" + Math.round(p / 100).toLocaleString("en-IN");
const PREF = "gp-live-notify";

function prefsNow(): NotifyPrefs {
  try { return prefsWithDefaults(JSON.parse(localStorage.getItem("gp-notify2") ?? "null"), false); } catch { return prefsWithDefaults(null, false); }
}

/** Plays the chosen sound for this kind (the same sounds as the phone app). */
function chime(kind: "order" | "delivered" | "alert", p = prefsNow()) {
  if (inQuiet(p.quiet)) return;
  // In the phone app with notifications on, the notification itself rings (with the same sound)
  try { if (/GrowpefyApp/.test(navigator.userAgent) && localStorage.getItem("gp-push-token")) return; } catch { /* ignore */ }
  try { void new Audio(soundUrl(kind, kind === "order" ? p.orderSound : kind === "delivered" ? p.deliveredSound : p.alertSound)).play().catch(() => {}); } catch { /* no sound */ }
}

/** Confetti burst on a full-screen canvas (no library). */
export function blast() {
  if (typeof document === "undefined" || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
  const c = document.createElement("canvas");
  c.style.cssText = "position:fixed;inset:0;width:100vw;height:100vh;pointer-events:none;z-index:9999";
  document.body.appendChild(c);
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  c.width = innerWidth * dpr; c.height = innerHeight * dpr;
  const x = c.getContext("2d")!; x.scale(dpr, dpr);
  const colors = ["#16a34a", "#22c55e", "#facc15", "#f97316", "#ec4899", "#3b82f6", "#a855f7"];
  const parts = Array.from({ length: 170 }, (_, i) => {
    const fromLeft = i % 2 === 0;
    const a = (fromLeft ? -60 : -120) * Math.PI / 180 + (Math.random() - 0.5) * 0.9;
    const v = 9 + Math.random() * 9;
    return { x: fromLeft ? 0 : innerWidth, y: innerHeight * 0.75, vx: Math.cos(a) * v, vy: Math.sin(a) * v, r: Math.random() * Math.PI, vr: (Math.random() - 0.5) * 0.3,
      w: 6 + Math.random() * 6, h: 8 + Math.random() * 8, col: colors[i % colors.length] };
  });
  const start = performance.now();
  const step = (t: number) => {
    const age = t - start;
    x.clearRect(0, 0, innerWidth, innerHeight);
    for (const p of parts) {
      p.vy += 0.28; p.vx *= 0.99; p.x += p.vx; p.y += p.vy; p.r += p.vr;
      x.save(); x.translate(p.x, p.y); x.rotate(p.r); x.globalAlpha = Math.max(0, 1 - age / 3200);
      x.fillStyle = p.col; x.fillRect(-p.w / 2, -p.h / 2, p.w, p.h * Math.abs(Math.cos(p.r * 2))); x.restore();
    }
    if (age < 3300) requestAnimationFrame(step); else c.remove();
  };
  requestAnimationFrame(step);
}

export function LiveAlerts() {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [perm, setPerm] = useState<string>("default");
  const [ask, setAsk] = useState(false);
  const since = useRef(0);
  const seen = useRef(new Set<string>());
  const n = useRef(0);

  useEffect(() => {
    if (typeof Notification === "undefined") return;
    setPerm(Notification.permission);
    let off = false; try { off = localStorage.getItem(PREF) === "off"; } catch { /* storage blocked */ }
    if (Notification.permission === "default" && !off) setAsk(true);
  }, []);

  useEffect(() => {
    let stop = false;
    let busy = false;
    // Deliveries are celebrated only while the screen is on. One that comes while the phone is locked, the tab is in the
    // background or nobody is logged in waits, and is celebrated the moment this person comes back or logs in.
    // The browser keeps, per login, the time of the last delivery it celebrated.
    const MARKS = "gp:del-marks";
    const marks = (): Record<string, number> => { try { return JSON.parse(localStorage.getItem(MARKS) ?? "{}") ?? {}; } catch { return {}; } };
    const saveMark = (w: string, at: number) => { try { const m = marks(); m[w] = at; localStorage.setItem(MARKS, JSON.stringify(m)); localStorage.setItem("gp:del-who", w); } catch { /* storage off */ } };
    let who = ""; try { who = localStorage.getItem("gp:del-who") ?? ""; } catch { /* ignore */ }
    const FIRST_LOOK = 12 * 3600_000; // a login this browser hasn't seen: deliveries of the last 12 hours
    const markOf = (w: string) => marks()[w] ?? Date.now() - FIRST_LOOK;
    const visible = () => document.visibilityState === "visible";

    const tick = async () => {
      if (busy || stop) return;
      busy = true;
      try {
        const first = since.current === 0;
        const r = await fetch(`/api/feed?since=${first ? 0 : since.current - 60_000}&del=${who ? markOf(who) : Date.now() - FIRST_LOOK}`, { headers: { Accept: "application/json" } });
        if (!r.ok) return;
        const d = (await r.json()) as { now: number; who?: string; items: Ev[] };
        if (stop) return;
        since.current = d.now;
        if (d.who && d.who !== who) { who = d.who; try { localStorage.setItem("gp:del-who", who); } catch { /* ignore */ } }
        const pr = prefsNow();
        const fresh = d.items.filter((e) => !seen.current.has(e.key));
        fresh.forEach((e) => seen.current.add(e.key));
        if (fresh.length && !first) window.dispatchEvent(new Event("gp:new-order")); // Home / Orders refresh themselves

        // New orders: only what came after the page opened
        const newOrders = first ? [] : fresh.filter((e) => e.kind === "order" && pr.orders);
        // Deliveries not celebrated yet for this login (held while the screen was off)
        const mark = markOf(who);
        const due = d.items.filter((e) => e.kind === "delivered" && Date.parse(e.at) > mark);
        const wanted = due.filter((e) => pr.deliveries === "all" || (pr.deliveries === "mine" && e.mine));
        const celebrate = visible() ? wanted : [];
        if (visible() && due.length) saveMark(who, Math.max(...due.map((e) => Date.parse(e.at))));

        const shown = [...newOrders, ...celebrate].sort((a, b) => a.at.localeCompare(b.at)).slice(-4);
        if (shown.length) {
          setToasts((t) => [...t, ...shown.map((e) => ({ ...e, id: ++n.current }))].slice(-5));
          const del = celebrate.length > 0;
          if (del) blast();
          chime(del ? "delivered" : "order", pr);
        }
        // Screen off / other tab: a system notification for what just arrived (the celebration waits for later)
        const alertNow = first ? [] : fresh.filter((e) => e.kind === "order" ? pr.orders : pr.deliveries === "all" || (pr.deliveries === "mine" && e.mine));
        if (alertNow.length && typeof Notification !== "undefined" && Notification.permission === "granted" && !visible()) {
          for (const e of alertNow.slice(-4)) {
            try {
              new Notification(`${e.name.replace(/^#/, "")} · ${e.customer} · ${inr(e.amount)}${e.kind === "delivered" ? " · Delivered ✅" : ""}`, {
                body: [e.place, e.pay, e.items].filter(Boolean).join(" · "), tag: e.key, icon: "/favicon.ico",
              });
            } catch { /* some phones need a service worker for this */ }
          }
        }
      } catch { /* offline */ } finally { busy = false; }
    };
    void tick();
    const t = setInterval(() => void tick(), 20_000);
    // Back on the screen (phone unlocked, tab opened again, page restored): check right away so held deliveries pop now
    const back = () => { if (visible()) void tick(); };
    document.addEventListener("visibilitychange", back);
    window.addEventListener("pageshow", back);
    window.addEventListener("focus", back);
    return () => { stop = true; clearInterval(t); document.removeEventListener("visibilitychange", back); window.removeEventListener("pageshow", back); window.removeEventListener("focus", back); };
  }, []);

  useEffect(() => {
    if (!toasts.length) return;
    const t = setTimeout(() => setToasts((x) => x.slice(1)), 7000);
    return () => clearTimeout(t);
  }, [toasts]);

  const allow = async () => {
    setAsk(false);
    try { setPerm(await Notification.requestPermission()); } catch { /* ignore */ }
  };
  const later = () => { setAsk(false); try { localStorage.setItem(PREF, "off"); } catch { /* ignore */ } };

  return (
    <>
      <style>{`@keyframes gp-pop{0%{transform:translateY(16px) scale(.92);opacity:0}60%{transform:translateY(-3px) scale(1.02);opacity:1}100%{transform:none}}.gp-pop{animation:gp-pop .45s cubic-bezier(.2,.9,.3,1.2) both}`}</style>
      <div className="pointer-events-none fixed bottom-4 right-4 z-[80] flex w-[min(360px,calc(100vw-2rem))] flex-col gap-2">
        {ask && perm === "default" && (
          <div className="gp-pop pointer-events-auto rounded-2xl bg-white p-3.5 text-[13px] shadow-xl ring-1 ring-black/5">
            <p className="font-semibold">Get an alert for every order and delivery?</p>
            <p className="mt-0.5 text-ink-soft">Even when this tab is in the background.</p>
            <div className="mt-2.5 flex gap-2">
              <button type="button" onClick={() => void allow()} className="btn-primary h-8 px-3 text-[12.5px]">Turn on</button>
              <button type="button" onClick={later} className="btn-secondary h-8 px-3 text-[12.5px]">Not now</button>
            </div>
          </div>
        )}
        {toasts.map((t) => (
          <button key={t.id} type="button" onClick={() => setToasts((x) => x.filter((y) => y.id !== t.id))}
            className={`gp-pop pointer-events-auto flex items-start gap-3 rounded-2xl p-3.5 text-left shadow-xl ring-1 ${t.kind === "delivered" ? "bg-[linear-gradient(120deg,#0b5d4b,#16a34a)] text-white ring-white/10" : "bg-white text-ink ring-black/5"}`}>
            <span className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[18px] ${t.kind === "delivered" ? "bg-white/15" : "bg-pine-tint"}`}>{t.kind === "delivered" ? "🎉" : "🛒"}</span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13.5px] font-bold">{t.name.replace(/^#/, "")} · {t.customer} · <span className="num">{inr(t.amount)}</span></span>
              <span className={`block text-[11.5px] font-semibold uppercase tracking-wide ${t.kind === "delivered" ? "text-white/80" : "text-pine"}`}>{t.kind === "delivered" ? (t.mine ? "Your order got delivered" : "Delivered") : "New order"}</span>
              <span className={`block truncate text-[12px] ${t.kind === "delivered" ? "text-white/75" : "text-ink-soft"}`}>{[t.place, t.pay, t.items].filter(Boolean).join(" · ")}</span>
            </span>
          </button>
        ))}
      </div>
    </>
  );
}
