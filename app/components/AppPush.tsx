// Inside the Growpefy phone app only: asks for notification permission, registers the push token with the server,
// and opens the right page when a notification is tapped.
import { useNavigate } from "@remix-run/react";
import { useEffect, useRef } from "react";

type Listener = { remove: () => void };
type PushPlugin = {
  checkPermissions: () => Promise<{ receive: string }>;
  requestPermissions: () => Promise<{ receive: string }>;
  register: () => Promise<void>;
  addListener: (ev: string, cb: (x: { value?: string; notification?: { data?: { link?: string } } }) => void) => Promise<Listener> | Listener;
};
type Cap = { isNativePlatform?: () => boolean; getPlatform?: () => string; Plugins?: { PushNotifications?: PushPlugin } };

/** True inside the Growpefy app (Capacitor). */
export const inApp = () => typeof window !== "undefined" && (/GrowpefyApp/.test(navigator.userAgent) || !!(window as unknown as { Capacitor?: Cap }).Capacitor?.isNativePlatform?.());

export function AppPush() {
  const navigate = useNavigate();
  const go = useRef(navigate);
  go.current = navigate;
  useEffect(() => {
    const cap = (window as unknown as { Capacitor?: Cap }).Capacitor;
    const push = cap?.isNativePlatform?.() ? cap.Plugins?.PushNotifications : undefined;
    if (!push) return;
    const subs: Promise<Listener | undefined>[] = [];
    const add = (ev: string, cb: Parameters<PushPlugin["addListener"]>[1]) => subs.push(new Promise<Listener>((ok) => ok(push.addListener(ev, cb))).catch(() => undefined));
    add("registration", (t) => {
      if (!t.value) return;
      try { localStorage.setItem("gp-push-token", t.value); } catch { /* ignore */ }
      void fetch("/api/push-token", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: t.value, platform: cap?.getPlatform?.() ?? "android" }) });
    });
    add("pushNotificationActionPerformed", (a) => {
      const link = a.notification?.data?.link;
      if (link && link.startsWith("/")) go.current(link);
    });
    // Logging out in the app: this phone stops getting the account's notifications
    const onSubmit = (e: Event) => {
      const f = e.target as HTMLFormElement;
      if (!f?.getAttribute?.("action")?.endsWith("/logout")) return;
      let t: string | null = null;
      try { t = localStorage.getItem("gp-push-token"); } catch { /* ignore */ }
      if (t && !f.querySelector('input[name="pushToken"]')) { const i = document.createElement("input"); i.type = "hidden"; i.name = "pushToken"; i.value = t; f.appendChild(i); }
    };
    document.addEventListener("submit", onSubmit, true);
    void (async () => {
      let p = await push.checkPermissions();
      if (p.receive === "prompt" || p.receive === "prompt-with-rationale") p = await push.requestPermissions();
      if (p.receive === "granted") await push.register();
    })().catch(() => {});
    return () => { document.removeEventListener("submit", onSubmit, true); subs.forEach((s) => void s.then((l) => { try { l?.remove?.(); } catch { /* ignore */ } })); };
  }, []); // once per page load (not on every navigation)
  return null;
}
