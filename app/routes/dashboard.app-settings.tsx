// App settings: notification sounds (new order / delivered / alert), which notifications come, quiet hours.
// In the phone app the choices are saved for this phone (the server picks the sound for each push);
// in a browser they are kept in this browser for the on-screen alerts.
import type { MetaFunction } from "@remix-run/node";
import { useEffect, useRef, useState } from "react";
import { Icon } from "~/components/Icons";
import { appLock, inApp } from "~/components/AppPush";
import { APK_URL, appVersion } from "~/components/InstallApp";
import { prefsWithDefaults, SOUNDS, soundUrl, type NotifyPrefs, type SoundKind } from "~/lib/notify-prefs";

export const meta: MetaFunction = () => [{ title: "App settings · Growpefy" }];

const LOCAL = "gp-notify2";
const KINDS: { kind: SoundKind; title: string; desc: string; key: "orderSound" | "deliveredSound" | "alertSound"; emoji: string }[] = [
  { kind: "order", title: "New order", desc: "Plays when an order comes in", key: "orderSound", emoji: "🛒" },
  { kind: "delivered", title: "Delivered", desc: "Plays when an order gets delivered", key: "deliveredSound", emoji: "🎉" },
  { kind: "alert", title: "Urgent alert", desc: "A customer wants a cancelled order back", key: "alertSound", emoji: "🚨" },
];

function Toggle({ on, onChange, label }: { on: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} onClick={() => onChange(!on)}
      className={`relative h-6 w-11 shrink-0 rounded-full transition ${on ? "bg-pine" : "bg-[#d4d4d4]"}`}>
      <span className={`absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition-all ${on ? "left-[22px]" : "left-0.5"}`} />
    </button>
  );
}

export default function AppSettings() {
  const [app, setApp] = useState(false);
  const [token, setToken] = useState<string | null>(null);
  const [member, setMember] = useState(false);
  const [registered, setRegistered] = useState(false);
  const [p, setP] = useState<NotifyPrefs | null>(null);
  const [saved, setSaved] = useState<"" | "saving" | "saved" | string>("");
  const [testing, setTesting] = useState<SoundKind | null>(null);
  const [playing, setPlaying] = useState<string | null>(null);
  const audio = useRef<HTMLAudioElement | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>();

  useEffect(() => {
    const a = inApp();
    setApp(a);
    let t: string | null = null, local: Partial<NotifyPrefs> | null = null;
    try { t = localStorage.getItem("gp-push-token"); local = JSON.parse(localStorage.getItem(LOCAL) ?? "null"); } catch { /* ignore */ }
    setToken(t);
    void fetch(`/api/push-token${a && t ? `?token=${encodeURIComponent(t)}` : ""}`, { headers: { Accept: "application/json" } })
      .then((r) => r.json())
      .then((d: { found: boolean; member: boolean; prefs: NotifyPrefs }) => {
        setMember(d.member); setRegistered(d.found);
        setP(d.found ? d.prefs : prefsWithDefaults(local ?? d.prefs, d.member));
      })
      .catch(() => setP(prefsWithDefaults(local, false)));
  }, []);

  const save = (next: NotifyPrefs) => {
    setP(next);
    try { localStorage.setItem(LOCAL, JSON.stringify(next)); } catch { /* ignore */ }
    if (!app || !token || !registered) { setSaved("saved"); return; }
    setSaved("saving");
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      void fetch("/api/push-token", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ intent: "prefs", token, prefs: next }) })
        .then((r) => r.json()).then((d: { ok: boolean; error?: string }) => setSaved(d.ok ? "saved" : d.error ?? "Couldn't save"))
        .catch(() => setSaved("Couldn't save. Check the internet."));
    }, 500);
  };

  const play = (kind: SoundKind, id: string) => {
    try {
      audio.current?.pause();
      const a = new Audio(soundUrl(kind, id));
      audio.current = a; setPlaying(`${kind}:${id}`);
      a.onended = () => setPlaying(null);
      void a.play().catch(() => setPlaying(null));
    } catch { setPlaying(null); }
  };

  const test = async (kind: SoundKind) => {
    if (!token) return;
    setTesting(kind);
    const r = await fetch("/api/push-token", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ intent: "test", token, kind }) }).then((x) => x.json()).catch(() => ({ ok: false, error: "No internet" }));
    setTesting(null);
    setSaved(r.ok ? "Test sent. Lock the phone within 5 seconds to hear it on the lock screen." : r.error ?? "Couldn't send");
  };

  if (!p) return <div className="panel p-6 text-[13px] text-ink-soft">Loading…</div>;
  const canPush = app && !!token && registered;

  return (
    <div className="mx-auto max-w-3xl space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h1 className="text-[22px] font-bold">App settings</h1>
          <p className="text-[13px] text-ink-soft">{app ? "Notifications and sounds on this phone. They ring even when the phone is locked." : "Sounds for the alerts in this browser. The phone app has its own settings."}</p>
        </div>
        {saved && <span className={`text-[12.5px] font-medium ${saved === "saved" ? "text-[#0a7a4b]" : saved === "saving" ? "text-ink-faint" : "text-ink-soft"}`}>{saved === "saved" ? "✓ Saved" : saved === "saving" ? "Saving…" : saved}</span>}
      </div>

      {!app && (
        <div className="flex flex-wrap items-center gap-3 rounded-2xl bg-[linear-gradient(120deg,#0b5d4b,#139a7a)] p-4 text-white">
          <span className="text-[24px]">📱</span>
          <p className="min-w-[200px] flex-1 text-[13px]"><b>Get every order on your phone, even when it's locked.</b> Install the Growpefy app and choose its sounds there.</p>
          <a href={APK_URL} className="rounded-lg bg-white px-3 py-1.5 text-[12.5px] font-bold text-pine">Install the app</a>
        </div>
      )}
      {app && !registered && (
        <div className="rounded-xl bg-[#fff6dc] p-3.5 text-[13px] text-[#6b4b00]">Notifications are off for this phone. Allow notifications for Growpefy in your phone's settings, then open the app again.</div>
      )}

      <section className="panel divide-y divide-rule">
        <div className="p-4"><h2 className="text-[15px] font-semibold">Sounds</h2><p className="text-[12.5px] text-ink-soft">Each kind has its own sound, so you know what happened without looking. Tap ▶ to listen.</p></div>
        {KINDS.map((k) => (
          <div key={k.kind} className="p-4">
            <div className="flex items-center gap-2">
              <span className="text-[18px]">{k.emoji}</span>
              <div className="flex-1"><p className="text-[14px] font-semibold">{k.title}</p><p className="text-[12px] text-ink-faint">{k.desc}</p></div>
              {canPush && (
                <button type="button" disabled={testing !== null} onClick={() => void test(k.kind)} className="btn-secondary h-8 px-2.5 text-[12px]">
                  {testing === k.kind ? "Sending…" : "Send test"}
                </button>
              )}
            </div>
            <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
              {SOUNDS[k.kind].map((s) => {
                const on = p[k.key] === s.id;
                const now = playing === `${k.kind}:${s.id}`;
                return (
                  <div key={s.id} className={`flex items-center gap-2 rounded-xl border p-2.5 transition ${on ? "border-pine bg-pine-tint ring-1 ring-pine" : "border-rule hover:border-ink-faint"}`}>
                    <button type="button" onClick={() => play(k.kind, s.id)} aria-label={`Play ${s.label}`}
                      className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-white ${now ? "animate-pulse bg-[#139a7a]" : "bg-pine"}`}>
                      {now ? "♪" : "▶"}
                    </button>
                    <button type="button" onClick={() => { save({ ...p, [k.key]: s.id }); play(k.kind, s.id); }} className="min-w-0 flex-1 text-left">
                      <span className="block text-[13px] font-semibold">{s.label}{on && <Icon name="check" className="ml-1 inline h-3.5 w-3.5 text-pine" />}</span>
                      <span className="block truncate text-[11.5px] text-ink-faint">{s.hint}</span>
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        ))}
      </section>

      <section className="panel divide-y divide-rule">
        <div className="p-4"><h2 className="text-[15px] font-semibold">What to notify</h2></div>
        <div className="flex items-center gap-3 p-4">
          <div className="flex-1"><p className="text-[14px] font-medium">New orders</p><p className="text-[12px] text-ink-faint">Every order in {member ? "the stores you work on" : "your stores"}</p></div>
          <Toggle label="New orders" on={p.orders} onChange={(v) => save({ ...p, orders: v })} />
        </div>
        <div className="p-4">
          <p className="text-[14px] font-medium">Deliveries</p>
          <div className="mt-2 flex flex-wrap gap-1 rounded-lg bg-[#f1f1f1] p-0.5 text-[12.5px] sm:inline-flex">
            {([["all", member ? "All in my stores" : "Every delivery"], ...(member ? [["mine", "Only orders I confirmed"]] : []), ["off", "Off"]] as [NotifyPrefs["deliveries"], string][]).map(([v, l]) => (
              <button key={v} type="button" onClick={() => save({ ...p, deliveries: v })} className={`flex-1 rounded-md px-2.5 py-1 font-medium ${p.deliveries === v ? "bg-white shadow-[0_0_0_1px_rgba(0,0,0,.08)]" : "text-ink-soft"}`}>{l}</button>
            ))}
          </div>
        </div>
        <div className="flex items-center gap-3 p-4">
          <div className="flex-1"><p className="text-[14px] font-medium">Urgent alerts</p><p className="text-[12px] text-ink-faint">A customer wants a cancelled order back</p></div>
          <Toggle label="Urgent alerts" on={p.alerts} onChange={(v) => save({ ...p, alerts: v })} />
        </div>
      </section>

      <section className="panel p-4">
        <div className="flex items-center gap-3">
          <div className="flex-1"><h2 className="text-[15px] font-semibold">Quiet hours</h2><p className="text-[12px] text-ink-faint">Notifications still come, without sound, in these hours (India time).</p></div>
          <Toggle label="Quiet hours" on={p.quiet.on} onChange={(v) => save({ ...p, quiet: { ...p.quiet, on: v } })} />
        </div>
        {p.quiet.on && (
          <div className="mt-3 flex items-center gap-2 text-[13px]">
            From <input type="time" value={p.quiet.from} onChange={(e) => save({ ...p, quiet: { ...p.quiet, from: e.target.value } })} className="input h-9 w-32" />
            to <input type="time" value={p.quiet.to} onChange={(e) => save({ ...p, quiet: { ...p.quiet, to: e.target.value } })} className="input h-9 w-32" />
          </div>
        )}
      </section>

      {app && <LockBox />}
      {app && <VersionBox />}

      {app && (
        <section className="panel p-4 text-[12.5px] text-ink-soft">
          <h2 className="text-[15px] font-semibold text-ink">If a notification comes late or without sound</h2>
          <ul className="mt-2 list-disc space-y-1 pl-5">
            <li>Phone Settings → Apps → Growpefy → Battery: choose <b>Unrestricted</b> (or turn off battery optimisation).</li>
            <li>Phone Settings → Apps → Growpefy → Notifications: keep them on, and allow them on the lock screen.</li>
            <li>Keep the phone off silent / Do Not Disturb, or allow Growpefy in Do Not Disturb.</li>
          </ul>
        </section>
      )}
    </div>
  );
}

function VersionBox() {
  const [mine] = useState(() => appVersion() ?? 0);
  const [latest, setLatest] = useState<{ code: number; name: string } | null | undefined>(undefined);
  useEffect(() => { void fetch("/api/app-version").then((r) => r.json()).then((d) => setLatest(d.latest)).catch(() => setLatest(null)); }, []);
  const old = latest && latest.code > mine;
  return (
    <section className="panel flex flex-wrap items-center gap-3 p-4">
      <div className="flex-1">
        <h2 className="text-[15px] font-semibold">App version</h2>
        <p className="text-[12.5px] text-ink-soft">This phone: {mine ? `1.0.${mine}` : "an early test version"}{latest === undefined ? " · checking…" : old ? ` · new: ${latest!.name}` : latest ? " · up to date ✓" : ""}</p>
      </div>
      {old && <a href={APK_URL} className="btn-primary h-9 px-3 text-[13px]">Update the app</a>}
    </section>
  );
}

function LockBox() {
  const [st, setSt] = useState<{ available: boolean; enabled: boolean } | null | undefined>(undefined);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { const l = appLock(); if (!l) { setSt(null); return; } void l.status().then(setSt).catch(() => setSt(null)); }, []);
  const flip = async (v: boolean) => { setErr(null); try { setSt(await appLock()!.set({ enabled: v })); } catch (e) { setErr(e instanceof Error ? e.message : "Couldn't change it"); } };
  return (
    <section className="panel p-4">
      <div className="flex items-center gap-3">
        <div className="flex-1">
          <h2 className="text-[15px] font-semibold">Fingerprint lock</h2>
          <p className="text-[12px] text-ink-faint">
            {st === undefined ? "Checking…" : st === null ? "Update the app to use this." : !st.available ? "Set up a fingerprint or screen lock on this phone first." : "Off: the app just opens, logged in. On: it asks for your fingerprint once each time the app starts (not when you switch back to it)."}
          </p>
          {err && <p className="text-[12px] text-bad">{err}</p>}
        </div>
        {st && st.available && <Toggle label="Fingerprint lock" on={st.enabled} onChange={(v) => void flip(v)} />}
      </div>
    </section>
  );
}
