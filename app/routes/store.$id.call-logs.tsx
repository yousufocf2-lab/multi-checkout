// Call logs from the store's phone system (Superfone): who called whom, how long, connected or not, recordings.
// Calls still happen in the Superfone app; Superfone pushes each call here through its Outbound Webhook.
import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/node";
import { json } from "@remix-run/node";
import { Form, Link, useLoaderData, useSearchParams } from "@remix-run/react";
import { useState } from "react";
import { Notice, PageHeader } from "~/components/ui";
import { can, isPrincipal, requireStore, requireViewer } from "~/lib/auth.server";
import { callRange, callReport, createHook, hookUrl } from "~/lib/phone-calls.server";
import { storePath } from "~/lib/store-code";

const RANGES = [["today", "Today"], ["yesterday", "Yesterday"], ["7d", "7 days"], ["30d", "30 days"]] as const;

export async function loader({ request, params }: LoaderFunctionArgs) {
  const viewer = await requireViewer(request);
  const store = await requireStore(viewer, params.id);
  if (!can(viewer, "team") && !can(viewer, "analytics")) throw new Response("No access", { status: 403 });
  const url = new URL(request.url);
  const r = RANGES.some(([k]) => k === url.searchParams.get("r")) ? url.searchParams.get("r")! : "today";
  const { from, to } = callRange(r);
  const rep = await callReport(store.id, from, to);
  const base = (process.env.APP_URL ?? url.origin).replace(/\/+$/, "");
  const full = isPrincipal(viewer) || viewer.role === "admin"; // full mobile numbers only for the owner / Growpefy
  const now = Date.now();
  return json({
    storeId: store.id, r, canSetup: can(viewer, "settings"),
    hook: store.callHook ? { url: hookUrl(base, store.callHook)!, lastAt: store.callHook.lastAt ?? null, count: store.callHook.count ?? 0 } : null,
    agents: rep.agents,
    calls: rep.recent.map((c) => ({
      id: c.id, dir: c.direction, phone: full ? c.phone : c.phone ? `xxxxxx${c.phone.slice(-4)}` : "", name: c.customerName, agent: c.agent || "—",
      answered: c.answered, disp: c.disposition, talk: c.talkSec, at: c.startedAt.toISOString(),
      rec: c.recordingUrl && (!c.recordingUntil || c.recordingUntil.getTime() > now) ? c.recordingUrl : null, summary: c.summary,
      order: c.phone ? rep.orderFor(c.phone) : null,
    })),
  });
}

export async function action({ request, params }: ActionFunctionArgs) {
  const viewer = await requireViewer(request);
  const store = await requireStore(viewer, params.id);
  if (!can(viewer, "settings")) return json({ error: "No access" }, { status: 403 });
  const fd = await request.formData();
  if (fd.get("intent") === "create" || fd.get("intent") === "reset") await createHook(store);
  return json({ ok: true });
}

const IST = { timeZone: "Asia/Kolkata" } as const;
const dur = (s: number) => (s >= 3600 ? `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m` : s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`);
const when = (iso: string) => new Date(iso).toLocaleString("en-IN", { ...IST, day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });

export default function CallLogs() {
  const d = useLoaderData<typeof loader>();
  const [sp] = useSearchParams();
  const [open, setOpen] = useState<number | null>(null);
  const [copied, setCopied] = useState(false);
  const tot = d.agents.reduce((a, x) => ({ calls: a.calls + x.calls, connected: a.connected + x.connected, talk: a.talk + x.talk, missed: a.missed + x.missed }), { calls: 0, connected: 0, talk: 0, missed: 0 });
  return (
    <div className="mx-auto max-w-6xl space-y-4">
      <PageHeader title="Call logs" icon="phone" description="Every call your team makes or gets on Superfone: who, whom, how long, connected or not, and the recording." />

      <div className="flex flex-wrap gap-1.5">
        {RANGES.map(([k, label]) => {
          const q = new URLSearchParams(sp); q.set("r", k);
          return <Link key={k} to={`?${q}`} className={`rounded-full px-3 py-1.5 text-[12.5px] font-medium ${d.r === k ? "bg-pine text-white" : "bg-paper-sunk text-ink-soft hover:text-ink"}`}>{label}</Link>;
        })}
      </div>

      {!d.hook && (
        <section className="panel p-4">
          <h2 className="text-[14px] font-semibold">Connect Superfone</h2>
          <p className="mt-1 text-[12.5px] text-ink-soft">Superfone sends every call here through its "Outbound Webhook" add-on. Create your link, then send it to Superfone support; they set it up on their side.</p>
          {d.canSetup ? <Form method="post" className="mt-3"><button name="intent" value="create" className="btn-primary">Create my link</button></Form>
            : <p className="mt-3 text-[12.5px] text-ink-faint">Ask the store owner to set this up.</p>}
        </section>
      )}
      {d.hook && d.canSetup && (
        <section className="panel space-y-2 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-[13.5px] font-semibold">Superfone link</h2>
            <span className={`rounded-full px-2.5 py-0.5 text-[11.5px] font-semibold ${d.hook.lastAt ? "bg-emerald-50 text-emerald-700" : "bg-amber-50 text-amber-800"}`}>
              {d.hook.lastAt ? `Receiving · last ${when(d.hook.lastAt)} · ${d.hook.count} events` : "Waiting for the first call"}
            </span>
          </div>
          <div className="flex gap-2">
            <input readOnly value={d.hook.url} className="input flex-1 font-mono text-[12px]" onFocus={(e) => e.target.select()} />
            <button type="button" className="btn-secondary shrink-0" onClick={() => { void navigator.clipboard?.writeText(d.hook!.url); setCopied(true); setTimeout(() => setCopied(false), 1500); }}>{copied ? "Copied" : "Copy"}</button>
          </div>
          <p className="text-[12px] text-ink-faint">Send this link to Superfone support as your "CRM endpoint URL" and ask them to push ALL_CALLS, MISSED_CALL, CDR_RECORDING_AVAILABLE and CDR_SUMMARY_READY. Keep it private: anyone with it can add calls.</p>
        </section>
      )}

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        {[["Calls", String(tot.calls)], ["Connected", `${tot.connected}${tot.calls ? ` · ${Math.round((tot.connected / tot.calls) * 100)}%` : ""}`], ["Talk time", dur(tot.talk)], ["Missed incoming", String(tot.missed)]].map(([k, v]) => (
          <div key={k} className="panel p-4"><p className="text-[12px] text-ink-soft">{k}</p><p className="num mt-1 text-[22px] font-semibold">{v}</p></div>
        ))}
      </div>

      <section className="panel overflow-x-auto">
        <h2 className="border-b border-rule px-4 py-3 text-[13.5px] font-semibold">By team member</h2>
        {d.agents.length === 0 ? <p className="px-4 py-6 text-center text-[13px] text-ink-faint">No calls in this period.</p> : (
          <table className="w-full min-w-[640px] text-[13px]">
            <thead className="text-left text-[11.5px] text-ink-faint"><tr className="border-b border-rule">
              {["Team member", "Calls", "Outgoing", "Incoming", "Connected", "Talk time", "Avg call", "Customers"].map((h) => <th key={h} className="px-4 py-2 font-medium">{h}</th>)}
            </tr></thead>
            <tbody className="divide-y divide-rule">
              {d.agents.map((a) => (
                <tr key={a.agent || "-"}>
                  <td className="px-4 py-2.5 font-medium">{a.agent || "Unknown"}</td>
                  <td className="num px-4">{a.calls}</td><td className="num px-4">{a.out}</td><td className="num px-4">{a.inc}{a.missed ? <span className="text-[#8e1f0b]"> ({a.missed} missed)</span> : null}</td>
                  <td className="num px-4">{a.connected}{a.calls ? <span className="text-ink-faint"> · {Math.round((a.connected / a.calls) * 100)}%</span> : null}</td>
                  <td className="num px-4">{dur(a.talk)}</td><td className="num px-4">{a.connected ? dur(Math.round(a.talk / a.connected)) : "—"}</td><td className="num px-4">{a.customers}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section className="panel overflow-hidden">
        <h2 className="border-b border-rule px-4 py-3 text-[13.5px] font-semibold">Calls</h2>
        {d.calls.length === 0 ? <p className="px-4 py-6 text-center text-[13px] text-ink-faint">{d.hook ? "No calls in this period." : "Connect Superfone to see calls here."}</p> : (
          <ul className="divide-y divide-rule">
            {d.calls.map((c) => (
              <li key={c.id} className="px-4 py-2.5">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px]">
                  <span title={c.dir === "in" ? "Incoming" : "Outgoing"} className={`grid h-7 w-7 place-items-center rounded-full text-[13px] ${c.answered ? "bg-emerald-50 text-emerald-700" : "bg-[#fde8e4] text-[#8e1f0b]"}`}>{c.dir === "in" ? "↙" : "↗"}</span>
                  <span className="min-w-[150px] flex-1">
                    <span className="font-medium">{c.name || c.phone || "Unknown"}</span>
                    {c.name && c.phone && <span className="text-ink-faint"> · {c.phone}</span>}
                    {c.order && <Link to={`/dashboard/orders/${c.order.id}`} className="ml-2 text-[12px] font-medium text-pine underline">{c.order.name}</Link>}
                  </span>
                  <span className="text-ink-soft">{c.agent}</span>
                  <span className="num w-20 text-right">{c.answered ? dur(c.talk) : <span className="text-[#8e1f0b]">{c.disp === "BUSY" ? "Busy" : c.dir === "in" ? "Missed" : "No answer"}</span>}</span>
                  <span className="w-32 text-right text-[12px] text-ink-faint">{when(c.at)}</span>
                  {(c.rec || c.summary) && <button type="button" onClick={() => setOpen(open === c.id ? null : c.id)} className="text-[12px] font-medium text-pine">{open === c.id ? "Hide" : c.rec ? "Play" : "Summary"}</button>}
                </div>
                {open === c.id && (
                  <div className="mt-2 space-y-2 pl-10">
                    {c.rec && <audio controls preload="none" src={c.rec} className="h-9 w-full max-w-md" />}
                    {c.summary && <p className="whitespace-pre-wrap rounded-lg bg-paper px-3 py-2 text-[12.5px] text-ink-soft">{c.summary}</p>}
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
      {!d.hook && !d.canSetup && <Notice tone="info">Call logs appear here once the store owner connects Superfone.</Notice>}
    </div>
  );
}
