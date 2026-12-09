// Courier tickets: the box on a delivery-day card (write the customer's problem, AI makes the English ticket)
// and the Tickets tab (Open → Raised → Solved, copy each part into the courier's form).
import { Link, useFetcher, useSearchParams } from "@remix-run/react";
import { liveSearch } from "~/lib/live-search";
import { useEffect, useState } from "react";
import { Icon } from "~/components/Icons";

type Res = { ok?: string | null; error?: string | null; ticket?: { id: number; parts: string[] } };
const MAX = 300;
const at = (iso: string) => new Date(iso).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });

export function CopyPart({ text, n, of }: { text: string; n: number; of: number }) {
  const [done, setDone] = useState(false);
  const copy = () => {
    const ok = () => { setDone(true); setTimeout(() => setDone(false), 1500); };
    if (navigator.clipboard?.writeText) void navigator.clipboard.writeText(text).then(ok, () => window.getSelection()?.selectAllChildren(document.getElementById(`tp-${n}-${text.length}`)!));
  };
  return (
    <div className="rounded-lg bg-white p-2.5 shadow-[inset_0_0_0_1px_#e4e7ec]">
      <div className="mb-1 flex items-center justify-between gap-2 text-[11px] text-ink-faint">
        <span>{of > 1 ? `Part ${n} of ${of}` : "Ticket"} · {text.length}/{MAX}</span>
        <button type="button" onClick={copy} className={`inline-flex h-7 items-center gap-1 rounded-md px-2.5 text-[12px] font-semibold ${done ? "bg-[#ecfdf3] text-[#067647]" : "bg-[#eef0fe] text-[#3442b8] hover:bg-[#e0e4fd]"}`}>
          <Icon name={done ? "check" : "copy"} className="h-3.5 w-3.5" />{done ? "Copied" : "Copy"}
        </button>
      </div>
      <p id={`tp-${n}-${text.length}`} className="select-all whitespace-pre-wrap text-[13px] leading-snug text-ink">{text}</p>
    </div>
  );
}

/** On a delivery-day card: write the problem, get the English ticket back. */
export function TicketBox({ orderId, onToast, onClose }: { orderId: string; onToast: (r: Res) => void; onClose: () => void }) {
  const f = useFetcher<Res>();
  const [note, setNote] = useState("");
  const busy = f.state !== "idle";
  useEffect(() => { if (f.state === "idle" && f.data) onToast(f.data); }, [f.state, f.data]); // eslint-disable-line react-hooks/exhaustive-deps
  const done = f.state === "idle" && f.data?.ticket;
  return (
    <div className="cl-in min-w-0 space-y-2 rounded-lg bg-[#f9fafb] p-3" {...(busy || note ? { "data-ofd-busy": "1" } : {})}>
      {done ? (
        <>
          <p className="text-[12.5px] font-semibold text-[#067647]">Ticket ready. Copy it into the courier's support form.</p>
          {f.data!.ticket!.parts.map((p, i, a) => <CopyPart key={i} text={p} n={i + 1} of={a.length} />)}
          <p className="text-[11.5px] text-ink-faint">Your note: {note}</p>
          <div className="flex justify-end gap-2">
            <Link to="?mode=tickets" className="text-[12.5px] font-medium text-[#3442b8] hover:underline">All tickets</Link>
            <button type="button" onClick={onClose} className="text-[12.5px] font-medium text-ink-soft hover:text-ink">Close</button>
          </div>
        </>
      ) : (
        <>
          <textarea value={note} onChange={(e) => setNote(e.target.value)} maxLength={1000} rows={3}
            placeholder="Customer ki problem apni bhasha me likho, e.g. delivery boy ne call nahi kiya aur fake attempt daal diya"
            className="input w-full resize-none py-2 text-[13px] max-sm:text-[16px]" />
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11.5px] text-ink-faint">AI writes it in short professional English (max {MAX} characters per part).</span>
            <button type="button" disabled={busy || note.trim().length < 3} onClick={() => f.submit({ intent: "ofd-ticket", orderId, note }, { method: "post" })}
              className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-lg bg-[#1a1a1a] px-3 text-[13px] font-semibold text-white disabled:opacity-50">
              <Icon name="sparkle" className="h-4 w-4" />{busy ? "Writing…" : "Make ticket"}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

type Ticket = {
  id: number; orderId: string; order: string; customer: string; phone: string; awb: string | null; courier: string; ship: string | null;
  actor: string; original: string; parts: string[]; status: string; courierTicket: string | null; raisedBy: string | null; raisedAt: string | null;
  solvedBy: string | null; solvedReason: string | null; solvedAt: string | null; createdAt: string;
};
type Board = { counts: { open: number; raised: number; solved: number }; items: Ticket[] };

export function TicketList({ data, filter, query, onToast }: { data: Board; filter: string; query: string; onToast: (r: Res) => void }) {
  const [sp] = useSearchParams();
  const link = (t: string) => { const n = new URLSearchParams(sp); n.set("mode", "tickets"); n.set("t", t); return `?${n}`; };
  const tabs = [
    { id: "open", label: "Open", n: data.counts.open },
    { id: "raised", label: "Raised", n: data.counts.raised },
    { id: "solved", label: "Solved", n: data.counts.solved },
  ];
  return (
    <section className="panel overflow-hidden p-0">
      <header className="flex flex-wrap items-center gap-3 px-4 pt-4">
        <div className="min-w-0 flex-1">
          <h2 className="text-[15px] font-semibold">Courier tickets</h2>
          <p className="text-[12px] text-ink-soft">Copy each part into the courier's support form, then mark it Raised. A ticket is solved when the parcel is delivered or goes RTO.</p>
        </div>
        <form method="get" className="flex items-center gap-2">
          <input type="hidden" name="mode" value="tickets" /><input type="hidden" name="t" value={filter} />
          <input name="q" defaultValue={query} onChange={liveSearch} placeholder="Order, AWB, name or mobile" className="input h-9 w-56 text-[13px] max-sm:text-[16px]" />
        </form>
      </header>
      <nav className="mt-2 flex gap-1 overflow-x-auto border-b border-rule px-2">
        {tabs.map((t) => (
          <Link key={t.id} to={link(t.id)} preventScrollReset aria-current={filter === t.id ? "page" : undefined}
            className={`flex shrink-0 items-center gap-1.5 border-b-2 px-3 py-3 text-[13px] font-medium ${filter === t.id ? "border-pine font-semibold text-pine" : "border-transparent text-ink-soft hover:text-ink"}`}>
            {t.label}<span className={`num rounded-md px-1.5 text-[11.5px] font-semibold ${filter === t.id ? "bg-pine-tint text-pine" : "bg-paper"}`}>{t.n}</span>
          </Link>
        ))}
      </nav>
      {data.items.length === 0 ? (
        <p className="px-4 py-12 text-center text-[13px] text-ink-faint">{filter === "open" ? "No open tickets. Make one from a delivery-day card with the Ticket button." : "Nothing here."}</p>
      ) : (
        <ul className="divide-y divide-rule">{data.items.map((t) => <TicketRow key={t.id} t={t} onToast={onToast} />)}</ul>
      )}
    </section>
  );
}

function TicketRow({ t, onToast }: { t: Ticket; onToast: (r: Res) => void }) {
  const f = useFetcher<Res>();
  const [ref, setRef] = useState(t.courierTicket ?? "");
  const busy = f.state !== "idle";
  useEffect(() => { if (f.state === "idle" && f.data) onToast(f.data); }, [f.state, f.data]); // eslint-disable-line react-hooks/exhaustive-deps
  const send = (intent: string) => f.submit({ intent, ticketId: String(t.id), courierTicket: ref }, { method: "post" });
  return (
    <li className="space-y-2.5 px-4 py-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="flex flex-wrap items-center gap-2 text-[14px] font-semibold"><span className="num">{t.order}</span>
            <span className="text-[13px] font-medium">{t.customer}</span>
            {t.ship && <span className="rounded-md bg-paper-sunk px-1.5 py-0.5 text-[11px] font-medium text-ink-soft">{t.ship.replace(/_/g, " ")}</span>}
          </p>
          <p className="text-[11.5px] text-ink-faint">{t.courier}{t.awb ? <> · <span className="font-mono">{t.awb}</span></> : null} · by {t.actor}, {at(t.createdAt)}</p>
        </div>
        <span className={`rounded-full px-2 py-0.5 text-[11.5px] font-semibold ${t.status === "open" ? "bg-[#fef0c7] text-[#93370d]" : t.status === "raised" ? "bg-[#eef0fe] text-[#3442b8]" : "bg-[#ecfdf3] text-[#067647]"}`}>
          {t.status === "open" ? "Open" : t.status === "raised" ? `Raised${t.courierTicket ? ` · ${t.courierTicket}` : ""}` : `Solved · ${t.solvedReason ?? ""}`}
        </span>
      </div>
      <div className="space-y-2">{t.parts.map((p, i, a) => <CopyPart key={i} text={p} n={i + 1} of={a.length} />)}</div>
      <p className="rounded-lg bg-[#f9fafb] px-3 py-2 text-[12px] text-ink-soft"><b className="font-semibold text-ink">Original note:</b> {t.original}</p>
      {t.status !== "solved" ? (
        <div className="flex flex-wrap items-center gap-2">
          {t.status === "open" && <input value={ref} onChange={(e) => setRef(e.target.value)} maxLength={60} placeholder="Courier ticket no. (optional)" className="input h-9 w-52 text-[13px] max-sm:text-[16px]" />}
          {t.status === "open" && <button type="button" disabled={busy} onClick={() => send("ofd-ticket-raise")} className="h-9 rounded-lg bg-[#1a1a1a] px-3 text-[13px] font-semibold text-white disabled:opacity-50">Mark raised</button>}
          {t.status === "raised" && t.raisedBy && <span className="text-[11.5px] text-ink-faint">Raised by {t.raisedBy}{t.raisedAt ? `, ${at(t.raisedAt)}` : ""}</span>}
          <span className="flex-1" />
          <button type="button" disabled={busy} onClick={() => send("ofd-ticket-rewrite")} className="h-9 rounded-lg bg-white px-3 text-[13px] font-semibold text-[#3442b8] shadow-[inset_0_0_0_1px_#c7d7fe] hover:bg-[#f5f7ff] disabled:opacity-50">{busy ? "…" : "Rewrite with AI"}</button>
          <button type="button" disabled={busy} onClick={() => send("ofd-ticket-solve")} className="h-9 rounded-lg bg-white px-3 text-[13px] font-semibold text-[#067647] shadow-[inset_0_0_0_1px_#abefc6] hover:bg-[#ecfdf3] disabled:opacity-50">Mark solved</button>
        </div>
      ) : (
        <div className="flex items-center gap-2 text-[11.5px] text-ink-faint">
          <span>Solved{t.solvedBy ? ` by ${t.solvedBy}` : ""}{t.solvedAt ? `, ${at(t.solvedAt)}` : ""}</span>
          <span className="flex-1" />
          <button type="button" disabled={busy} onClick={() => send("ofd-ticket-reopen")} className="text-[12px] font-medium text-[#3442b8] hover:underline">Open again</button>
        </div>
      )}
    </li>
  );
}
