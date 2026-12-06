// Top card for a team member on every page: what they've earned this month (live), when the next pay comes,
// a break button (orders keep coming in turn) and leave requests.
import { Link, useFetcher, useLocation } from "@remix-run/react";
import { useCallback, useEffect, useState } from "react";
import { Icon } from "~/components/Icons";

type Up = { kind: "salary" | "incentive"; day: string; month: string; paise: number; final: boolean; note: string };
type Data = {
  pay: { month: string; total: number; salary: number; incentive: number; upcoming: Up[] } | null;
  onBreak: { kind: string; since: string } | null;
  leaves: { id: number; from: string; to: string; kind: "full" | "half"; reason: string | null; status: string; decidedBy: string | null }[];
};
const KINDS: [string, string][] = [["lunch", "Lunch"], ["namaz", "Namaz"], ["tea", "Tea"], ["personal", "Personal"]];
const inr = (p: number) => "₹" + Math.round(p / 100).toLocaleString("en-IN");
const day = (d: string) => new Date(`${d}T12:00:00+05:30`).toLocaleDateString("en-IN", { day: "numeric", month: "short" });
const today = () => new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);

function Clock({ since }: { since: string }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  const s = Math.max(0, Math.floor((now - Date.parse(since)) / 1000));
  return <span className="num">{String(Math.floor(s / 60)).padStart(2, "0")}:{String(s % 60).padStart(2, "0")}</span>;
}

export function TeamBar() {
  const [d, setD] = useState<Data | null>(null);
  const [menu, setMenu] = useState(false);
  const [leave, setLeave] = useState(false);
  const f = useFetcher<{ ok: boolean; error?: string }>();
  const loc = useLocation();
  const load = useCallback(async () => {
    try { const r = await fetch("/api/team-me", { headers: { Accept: "application/json" } }); if (r.ok) setD(await r.json()); } catch { /* offline */ }
  }, []);
  useEffect(() => { void load(); const t = setInterval(() => void load(), 60_000); return () => clearInterval(t); }, [load]);
  useEffect(() => { if (f.state === "idle" && f.data?.ok) { void load(); setLeave(false); } }, [f.state, f.data, load]);
  if (!d || loc.pathname.startsWith("/dashboard/my-pay")) return null;
  const busy = f.state !== "idle";
  const post = (data: Record<string, string>) => f.submit(data, { method: "post", action: "/api/team-me" });
  const pending = d.leaves.filter((l) => l.status === "pending").length;
  const next = d.leaves.find((l) => l.status === "approved" && l.to >= today());

  return (
    <div className="mb-5 overflow-hidden rounded-2xl bg-[linear-gradient(120deg,#0b5d4b_0%,#0f7a62_55%,#139a7a_100%)] text-white shadow-[0_12px_32px_-16px_rgba(11,93,75,.8)]">
      <div className="flex flex-wrap items-center gap-x-6 gap-y-3 px-5 py-4">
        {d.pay && (
          <Link to="/dashboard/my-pay" className="group min-w-[220px] flex-1">
            <p className="text-[11.5px] font-medium uppercase tracking-wide text-white/70">My earnings · {d.pay.month}</p>
            <p className="num mt-0.5 text-[28px] font-bold leading-none">{inr(d.pay.total)}</p>
            <p className="mt-1 text-[12.5px] text-white/80">Salary {inr(d.pay.salary)} so far · Incentive {inr(d.pay.incentive)} <span className="ml-1 underline-offset-2 group-hover:underline">See breakdown →</span></p>
          </Link>
        )}
        {d.pay && (
          <div className="flex flex-wrap gap-2">
            {d.pay.upcoming.map((u) => (
              <div key={u.kind} className="rounded-xl bg-white/12 px-3 py-2 ring-1 ring-white/15">
                <p className="text-[11px] text-white/70">{day(u.day)} · {u.kind === "salary" ? "Salary" : "Incentive"} ({u.month.split(" ")[0]})</p>
                <p className="num text-[16px] font-semibold">{inr(u.paise)}{!u.final && u.kind === "incentive" && <span className="ml-1 rounded bg-[#2dd496]/25 px-1 py-px text-[10px] font-bold text-[#b8ffe4]">LIVE</span>}</p>
              </div>
            ))}
          </div>
        )}
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {d.onBreak ? (
            <div className="flex items-center gap-2 rounded-xl bg-[#ffc21a] px-3 py-2 text-[#2b1d00]">
              <span className="h-2 w-2 animate-pulse rounded-full bg-[#2b1d00]" />
              <span className="text-[13px] font-semibold">{KINDS.find(([k]) => k === d.onBreak!.kind)?.[1] ?? "Break"} break · <Clock since={d.onBreak.since} /></span>
              <button type="button" disabled={busy} onClick={() => post({ intent: "break-end" })} className="ml-1 rounded-lg bg-[#2b1d00] px-2.5 py-1 text-[12.5px] font-semibold text-white">I'm back</button>
            </div>
          ) : (
            <div className="relative">
              <button type="button" onClick={() => setMenu(!menu)} className="flex h-10 items-center gap-2 rounded-xl bg-white/15 px-3.5 text-[13px] font-semibold ring-1 ring-white/20 hover:bg-white/20">
                <Icon name="clock" className="h-4 w-4" /> Take a break
              </button>
              {menu && (
                <div className="absolute right-0 top-11 z-30 w-44 overflow-hidden rounded-xl bg-white py-1 text-ink shadow-xl ring-1 ring-black/5">
                  {KINDS.map(([k, l]) => <button key={k} type="button" onClick={() => { setMenu(false); post({ intent: "break-start", kind: k }); }} className="block w-full px-3.5 py-2 text-left text-[13px] hover:bg-paper">{l}</button>)}
                  <p className="border-t border-rule px-3.5 py-1.5 text-[11px] text-ink-faint">Orders keep coming to you in turn.</p>
                </div>
              )}
            </div>
          )}
          <button type="button" onClick={() => setLeave(true)} className="flex h-10 items-center gap-2 rounded-xl bg-white px-3.5 text-[13px] font-semibold text-pine hover:bg-white/90">
            <Icon name="calendar" className="h-4 w-4" /> Request leave{pending ? <span className="rounded-full bg-[#ffc21a] px-1.5 text-[11px] text-[#2b1d00]">{pending}</span> : null}
          </button>
        </div>
      </div>
      {next && <p className="border-t border-white/10 bg-black/10 px-5 py-1.5 text-[12px] text-white/85">Leave approved: {day(next.from)}{next.to !== next.from ? ` – ${day(next.to)}` : ""} ({next.kind === "half" ? "half day" : "full day"}). No new orders come to you on full-day leave.</p>}

      {leave && (
        <div className="fixed inset-0 z-[70] flex items-end justify-center bg-black/40 p-3 sm:items-center" onClick={() => setLeave(false)}>
          <div className="w-full max-w-md rounded-2xl bg-white p-5 text-ink shadow-2xl" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between"><h3 className="text-[16px] font-bold">Request leave</h3><button type="button" onClick={() => setLeave(false)} aria-label="Close"><Icon name="close" className="h-5 w-5" /></button></div>
            <f.Form method="post" action="/api/team-me" className="mt-4 space-y-3">
              <input type="hidden" name="intent" value="leave" />
              <div className="grid grid-cols-2 gap-2">
                <label className="block"><span className="label">From</span><input type="date" name="from" min={today()} defaultValue={today()} required className="input" /></label>
                <label className="block"><span className="label">To</span><input type="date" name="to" min={today()} defaultValue={today()} required className="input" /></label>
              </div>
              <div className="flex gap-2">
                {(["full", "half"] as const).map((k) => (
                  <label key={k} className="flex flex-1 cursor-pointer items-center gap-2 rounded-xl border border-rule px-3 py-2 text-[13px] has-[:checked]:border-pine has-[:checked]:bg-pine-tint">
                    <input type="radio" name="kind" value={k} defaultChecked={k === "full"} /> {k === "full" ? "Full day" : "Half day"}
                  </label>
                ))}
              </div>
              <label className="block"><span className="label">Reason</span><textarea name="reason" rows={3} required maxLength={300} className="input py-2" placeholder="Why do you need leave?" /></label>
              {f.data?.error && <p className="text-[13px] text-bad">{f.data.error}</p>}
              <button type="submit" disabled={busy} className="btn-primary h-10 w-full">{busy ? "Sending…" : "Send request"}</button>
            </f.Form>
            {d.leaves.length > 0 && (
              <div className="mt-5">
                <p className="text-[12px] font-semibold uppercase tracking-wide text-ink-faint">My leave</p>
                <ul className="mt-2 divide-y divide-rule text-[13px]">
                  {d.leaves.slice(0, 6).map((l) => (
                    <li key={l.id} className="flex items-center gap-2 py-2">
                      <span className="flex-1">{day(l.from)}{l.to !== l.from ? ` – ${day(l.to)}` : ""} · {l.kind === "half" ? "Half day" : "Full day"}<span className="block truncate text-[12px] text-ink-faint">{l.reason}</span></span>
                      <span className={`rounded-md px-1.5 py-0.5 text-[11.5px] font-semibold ${l.status === "approved" ? "bg-[#e6f6ee] text-[#0a7a4b]" : l.status === "pending" ? "bg-[#fff6dc] text-[#8a6100]" : "bg-paper text-ink-soft"}`}>{l.status[0].toUpperCase() + l.status.slice(1)}</span>
                      {(l.status === "pending" || (l.status === "approved" && l.from >= today())) && <button type="button" onClick={() => post({ intent: "leave-cancel", id: String(l.id) })} className="text-[12px] text-ink-soft hover:underline">Cancel</button>}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
