// "Install the app" for store owners and their team: a link in the sidebar and, on Android phones, a small banner.
// Never shown inside the Growpefy app itself. On a computer it shows a QR code to open the download on the phone.
import { useEffect, useState } from "react";
import { Icon } from "~/components/Icons";
import { inApp } from "~/components/AppPush";

export const APK_URL = "https://github.com/yousufocf2-lab/multi-checkout/releases/download/android-latest/Growpefy.apk";
const HIDE = "gp-app-banner-hidden";

function useWhere() {
  const [w, setW] = useState<null | { app: boolean; android: boolean; ios: boolean }>(null);
  useEffect(() => {
    const ua = navigator.userAgent;
    setW({ app: inApp(), android: /Android/i.test(ua), ios: /iPhone|iPad|iPod/i.test(ua) });
  }, []);
  return w;
}

function QrBox({ onClose }: { onClose: () => void }) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => { void import("qrcode").then((q) => q.default.toDataURL(APK_URL, { margin: 1, width: 220, color: { dark: "#0B5D4B" } })).then(setSrc).catch(() => {}); }, []);
  return (
    <div className="fixed inset-0 z-[90] flex items-center justify-center bg-black/40 p-4" onClick={onClose}>
      <div className="w-full max-w-sm rounded-2xl bg-white p-5 text-center text-ink shadow-2xl" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between"><h3 className="text-[16px] font-bold">Get the Growpefy app</h3><button type="button" onClick={onClose} aria-label="Close"><Icon name="close" className="h-5 w-5" /></button></div>
        <p className="mt-1 text-[13px] text-ink-soft">Scan with your Android phone's camera to download it. New orders and deliveries come as notifications.</p>
        <div className="mx-auto mt-4 flex h-[220px] w-[220px] items-center justify-center rounded-xl bg-paper">{src ? <img src={src} alt="QR code to download the Growpefy app" width={220} height={220} /> : <span className="text-[12px] text-ink-faint">Loading…</span>}</div>
        <p className="mt-3 text-[12px] text-ink-faint">Android only for now. After downloading, tap the file and allow installing from this source.</p>
        <a href={APK_URL} className="btn-secondary mt-3 inline-flex h-9 items-center gap-1.5 px-3 text-[13px]"><Icon name="download" className="h-4 w-4" /> Download APK</a>
      </div>
    </div>
  );
}

/** Sidebar link (all screens except inside the app and iPhones). */
export function InstallAppLink() {
  const w = useWhere();
  const [qr, setQr] = useState(false);
  if (!w || w.app || w.ios) return null;
  const cls = "nav-link flex h-9 w-full items-center gap-2 rounded-lg px-2 text-left text-[13px] font-medium";
  return (
    <>
      {w.android
        ? <a href={APK_URL} className={cls}><Icon name="phone" className="h-4 w-4" />Install the app<span className="ml-auto rounded bg-[#2dd496]/20 px-1.5 text-[10px] font-bold text-[#2dd496]">NEW</span></a>
        : <button type="button" onClick={() => setQr(true)} className={cls}><Icon name="phone" className="h-4 w-4" />Get the phone app<span className="ml-auto rounded bg-[#2dd496]/20 px-1.5 text-[10px] font-bold text-[#2dd496]">NEW</span></button>}
      {qr && <QrBox onClose={() => setQr(false)} />}
    </>
  );
}

/** Banner at the top on Android phone browsers; "Not now" hides it for a week. */
export function InstallAppBanner() {
  const w = useWhere();
  const [hidden, setHidden] = useState(true);
  useEffect(() => {
    try { const t = Number(localStorage.getItem(HIDE) ?? 0); setHidden(Date.now() - t < 7 * 86400_000); } catch { setHidden(false); }
  }, []);
  if (!w || w.app || !w.android || hidden) return null;
  const later = () => { setHidden(true); try { localStorage.setItem(HIDE, String(Date.now())); } catch { /* ignore */ } };
  return (
    <div className="mb-4 flex items-center gap-3 rounded-2xl bg-[linear-gradient(120deg,#0b5d4b,#139a7a)] p-3 text-white shadow-[0_10px_26px_-16px_rgba(11,93,75,.8)]">
      <img src="/brand/icon-192.png" alt="" className="h-10 w-10 rounded-xl bg-white p-1" />
      <div className="min-w-0 flex-1">
        <p className="text-[13.5px] font-bold">Growpefy app for Android</p>
        <p className="text-[12px] text-white/80">Get a notification for every order and delivery.</p>
      </div>
      <a href={APK_URL} className="rounded-lg bg-white px-3 py-1.5 text-[12.5px] font-bold text-pine">Install</a>
      <button type="button" onClick={later} aria-label="Not now" className="text-white/70"><Icon name="close" className="h-4 w-4" /></button>
    </div>
  );
}

/** The app's own version (from its user agent: "GrowpefyApp/<code>"); 0 for the first builds that didn't send it. */
export function appVersion() {
  if (typeof navigator === "undefined") return null;
  const m = /GrowpefyApp(?:\/(\d+))?/.exec(navigator.userAgent);
  return m ? Number(m[1] ?? 0) : null;
}

/** Inside the app: a bar when a newer app is out. */
export function AppUpdateBar() {
  const [latest, setLatest] = useState<{ code: number; name: string } | null>(null);
  const [mine, setMine] = useState<number | null>(null);
  useEffect(() => {
    const v = appVersion();
    setMine(v);
    if (v == null) return;
    void fetch("/api/app-version").then((r) => r.json()).then((d: { latest: { code: number; name: string } | null }) => setLatest(d.latest)).catch(() => {});
  }, []);
  if (mine == null || !latest || latest.code <= mine) return null;
  return (
    <div className="mb-4 flex items-center gap-3 rounded-2xl bg-[#fff6dc] p-3 ring-1 ring-[#f0d68a]">
      <span className="text-[22px]">⬆️</span>
      <div className="min-w-0 flex-1">
        <p className="text-[13.5px] font-bold text-[#5c4300]">A new version of the app is ready</p>
        <p className="text-[12px] text-[#7a5c10]">Version {latest.name}. Download it and tap Install.</p>
      </div>
      <a href={APK_URL} className="rounded-lg bg-pine px-3 py-1.5 text-[12.5px] font-bold text-white">Update</a>
    </div>
  );
}
