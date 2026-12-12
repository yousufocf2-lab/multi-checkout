// Ends the admin login when the dashboard is opened again after every admin tab was closed.
// Each tab keeps a mark in sessionStorage (it survives reloads, not closing the tab). A tab without the
// mark asks the other open admin tabs whether they're there; if none answers, the login is ended.
import { useEffect } from "react";

const MARK = "gp:tab";
// Every open dashboard tab writes this every few seconds. A tab opened within a minute of the last beat is a reload
// (or a tab the browser threw away and brought back), not a fresh start after closing everything: no logout then.
const BEAT = "gp:tab-beat";
const BEAT_GRACE = 60_000;
const beat = () => { try { localStorage.setItem(BEAT, String(Date.now())); } catch { /* storage off */ } };
const recentBeat = () => { try { return Date.now() - Number(localStorage.getItem(BEAT) || 0) < BEAT_GRACE; } catch { return true; } };
const CHANNEL = "gp-admin-tabs";

/** Called on the login / signup pages: the tab that logs in is a live admin tab. */
export function markTabLoggedIn() {
  try { sessionStorage.setItem(MARK, "1"); } catch { /* storage off */ }
}

export function TabSession() {
  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return;
    if (/GrowpefyApp/.test(navigator.userAgent)) return; // the phone app keeps its login when closed
    // Phones and tablets: Safari (and others) drop sessionStorage when a tab is reloaded after being in the
    // background, so this check logged people out on refresh. There the login simply lasts 7 days (see auth.server).
    if (/Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Macintosh/.test(navigator.userAgent))) return;
    let ch: BroadcastChannel;
    try { ch = new BroadcastChannel(CHANNEL); } catch { return; }
    ch.onmessage = (e) => { if (e.data === "anyone?") ch.postMessage("here"); };
    let has = false;
    try { has = sessionStorage.getItem(MARK) === "1"; } catch { has = true; }
    const reload = recentBeat(); // read before this tab beats
    if (!has && reload) { markTabLoggedIn(); has = true; }
    const iv = window.setInterval(beat, 5_000);
    beat();
    const bye = () => beat();
    window.addEventListener("pagehide", bye);
    const off = () => { window.clearInterval(iv); window.removeEventListener("pagehide", bye); };
    if (has) return () => { off(); ch.close(); };
    let answered = false;
    const listen = (e: MessageEvent) => { if (e.data === "here") answered = true; };
    ch.addEventListener("message", listen);
    ch.postMessage("anyone?");
    const t = window.setTimeout(() => {
      ch.removeEventListener("message", listen);
      if (answered) { markTabLoggedIn(); return; }
      fetch("/logout", { method: "POST", body: new URLSearchParams({ reason: "closed" }), credentials: "same-origin" })
        .finally(() => { window.location.replace(`/login?closed=1&next=${encodeURIComponent(location.pathname + location.search)}`); });
    }, 600);
    return () => { window.clearTimeout(t); off(); ch.close(); };
  }, []);
  return null;
}
