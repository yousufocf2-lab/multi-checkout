import { useFetchers, useLocation, useNavigation, useRevalidator } from "@remix-run/react";
import { useEffect, useRef } from "react";

/** Team pages that show changing data (orders, shipments, remittance). Pages that refresh themselves (calls, inbox, live) and editing pages are left out. */
const LIVE_PAGES = [
  /^\/dashboard\/?$/,
  /^\/dashboard\/orders(\/abandoned)?\/?$/,
  /^\/store\/[^/]+\/?$/,
  /^\/store\/[^/]+\/(to-ship|ship-failed|logistics|remittance|team-report)\/?$/,
];

const EVERY_MS = 60_000;

/** Someone is in the middle of something: typing, a popup, or selecting text. */
function busyOnPage() {
  const a = document.activeElement as HTMLElement | null;
  if (a && (a.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(a.tagName))) return true;
  if (document.querySelector("dialog[open], [role='dialog'], [role='alertdialog'], [aria-modal='true']")) return true;
  // sheets and popups lock the page scroll while open
  if (document.body.style.overflow === "hidden" || document.documentElement.style.overflow === "hidden") return true;
  const sel = window.getSelection?.();
  return Boolean(sel && !sel.isCollapsed && sel.toString().trim());
}

/** Reloads the page's data every minute for team logins, so their screen stays current without a manual refresh. */
export function AutoRefresh() {
  const { pathname } = useLocation();
  const revalidator = useRevalidator();
  const navigation = useNavigation();
  const fetchers = useFetchers();
  const last = useRef(Date.now());
  const state = useRef({ revalidator, idle: true });
  state.current = { revalidator, idle: navigation.state === "idle" && revalidator.state === "idle" && fetchers.every((f) => f.state === "idle") };
  const on = LIVE_PAGES.some((r) => r.test(pathname));

  useEffect(() => {
    if (!on) return;
    last.current = Date.now();
    const run = () => {
      if (document.visibilityState !== "visible" || !state.current.idle || busyOnPage()) return;
      last.current = Date.now();
      state.current.revalidator.revalidate();
    };
    const t = setInterval(() => { if (Date.now() - last.current >= EVERY_MS) run(); }, 5_000);
    // back on the tab after a while: refresh straight away
    const onVis = () => { if (document.visibilityState === "visible" && Date.now() - last.current >= EVERY_MS) run(); };
    document.addEventListener("visibilitychange", onVis);
    return () => { clearInterval(t); document.removeEventListener("visibilitychange", onVis); };
  }, [on, pathname]);

  return null;
}
