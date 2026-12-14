// "Mail courier" for one shipped, not-delivered order: the courier's ticket number, then either the issue Wai already
// noted or the problem in your own words (any language). Wai writes it in professional English and it goes to the
// courier's escalation 1; later "Escalate" goes to escalation 2 in the same thread.
import { useEffect, useState } from "react";

type Info = {
  ready?: boolean; off?: boolean; escalateReady?: boolean; awb?: string | null; issue?: string | null; error?: string;
  level1?: { at: string; ticket: string | null }; level2?: { at: string };
};
const when = (iso: string) => new Date(iso).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });

export function NdrMail({ storeId, orderId, onToast, compact, startOpen }: { storeId: number; orderId: string; onToast?: (r: { ok?: string | null; error?: string | null }) => void; compact?: boolean; startOpen?: boolean }) {
  const [open, setOpen] = useState(false);
  const [info, setInfo] = useState<Info | null>(null);
  const [ticket, setTicket] = useState("");
  const [note, setNote] = useState("");
  const [useIssue, setUseIssue] = useState(true);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const load = async () => {
    setOpen(true); setErr(null);
    const r = await fetch(`/api/ndr-mail?storeId=${storeId}&orderId=${encodeURIComponent(orderId)}`, { credentials: "same-origin" }).then((x) => x.json()).catch(() => null) as Info | null;
    setInfo(r ?? { error: "Couldn't load" });
    setUseIssue(Boolean(r?.issue));
  };
  useEffect(() => { if (startOpen) void load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const send = async (level: 1 | 2) => {
    if (level === 1 && !ticket.trim()) { setErr("Courier ka ticket number daalo"); return; }
    if (level === 1 && !(useIssue && info?.issue) && !note.trim()) { setErr("Dikkat likho, ya Wai ka issue chuno"); return; }
    setBusy(true); setErr(null);
    const fd = new FormData();
    fd.set("storeId", String(storeId)); fd.set("orderId", orderId); fd.set("level", String(level)); fd.set("ticket", ticket.trim()); fd.set("note", note);
    if (useIssue && info?.issue) fd.set("useIssue", "1");
    const r = await fetch("/api/ndr-mail", { method: "POST", body: fd, credentials: "same-origin" }).then((x) => x.json()).catch(() => null) as { ok?: string; error?: string; text?: string } | null;
    setBusy(false);
    if (r?.ok) {
      setSent(r.text ?? ""); setNote("");
      const now = new Date().toISOString();
      setInfo((i) => i ? { ...i, ...(level === 1 ? { level1: { at: now, ticket: ticket.trim() } } : { level2: { at: now } }) } : i);
      onToast?.({ ok: r.ok });
    } else { setErr(r?.error ?? "Couldn't send"); onToast?.({ error: r?.error ?? "Couldn't send" }); }
  };

  if (!open) {
    return (
      <button type="button" onClick={() => void load()} className={`inline-flex items-center gap-1.5 rounded-lg bg-white font-semibold text-ink shadow-[inset_0_0_0_1px_#d0d5dd] hover:bg-[#f9fafb] ${compact ? "h-8 px-2.5 text-[12px]" : "h-9 px-3 text-[13px]"}`}>
        ✉️ Mail courier
      </button>
    );
  }
  return (
    <div className="w-full min-w-0 space-y-2 rounded-lg border border-rule bg-[#f9fafb] p-3 text-[12.5px]">
      <div className="flex items-center justify-between">
        <b className="text-[13px]">✉️ Mail to the courier (NDR)</b>
        <button type="button" onClick={() => { setOpen(false); setSent(null); setErr(null); }} className="text-[12px] text-ink-faint hover:underline">Close</button>
      </div>
      {!info ? <p className="text-ink-faint">Loading…</p>
        : info.error ? <p className="text-[#b42318]">{info.error}</p>
        : info.off ? <p className="text-ink-faint">Mail isn't on for this store.</p>
        : !info.ready ? <p className="text-ink-faint">Connect the mailbox and add the courier's NDR email in Mail → Settings first.</p>
        : !info.awb ? <p className="text-ink-faint">This order has no AWB yet.</p>
        : (
          <>
            {info.level1 && (
              <p className="text-ink-soft">Mailed {when(info.level1.at)}{info.level1.ticket ? <> · Ticket <b className="text-ink">{info.level1.ticket}</b></> : null}{info.level2 ? <> · Escalated {when(info.level2.at)}</> : null}</p>
            )}
            {!info.level1 ? (
              <>
                <input value={ticket} onChange={(e) => setTicket(e.target.value)} placeholder="Courier ticket number" className="input h-9 w-full text-[13px] max-sm:text-[16px]" autoFocus />
                {info.issue && (
                  <div className="flex flex-wrap gap-1.5">
                    <button type="button" onClick={() => setUseIssue(true)} className={`rounded-lg px-2.5 py-1 font-semibold ${useIssue ? "bg-[#0e1714] text-white" : "bg-white shadow-[inset_0_0_0_1px_#d0d5dd]"}`}>Wai ka issue</button>
                    <button type="button" onClick={() => setUseIssue(false)} className={`rounded-lg px-2.5 py-1 font-semibold ${!useIssue ? "bg-[#0e1714] text-white" : "bg-white shadow-[inset_0_0_0_1px_#d0d5dd]"}`}>Naya likho</button>
                  </div>
                )}
                {info.issue && useIssue && <p className="rounded-lg bg-white px-2.5 py-2 text-ink-soft"><b className="text-ink">Wai ko pata hai:</b> {info.issue}</p>}
                <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={3} className="input w-full py-2 text-[13px] max-sm:text-[16px]"
                  placeholder={info.issue && useIssue ? "Kuch aur jodna ho to likho (optional)" : "Dikkat apni bhasha mein likho, jaise: customer ghar par tha, delivery boy ne call nahi kiya aur fake NDR laga diya"} />
                <p className="text-[11.5px] text-ink-faint">Wai ise professional English mein likh ke courier ko bhejega.</p>
                <button type="button" disabled={busy} onClick={() => void send(1)} className="inline-flex h-9 items-center rounded-lg bg-[#0e1714] px-3 text-[13px] font-semibold text-white disabled:opacity-60">{busy ? "Writing & sending…" : "Send mail"}</button>
              </>
            ) : !info.level2 && info.escalateReady ? (
              <>
                <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} className="input w-full py-2 text-[13px] max-sm:text-[16px]" placeholder="Ab tak kya hua? (optional, kisi bhi bhasha mein)" />
                <button type="button" disabled={busy} onClick={() => void send(2)} className="inline-flex h-9 items-center rounded-lg border border-[#b42318] bg-white px-3 text-[13px] font-semibold text-[#b42318] disabled:opacity-60">{busy ? "Sending…" : "Escalate (level 2)"}</button>
              </>
            ) : null}
            {sent && (
              <details className="rounded-lg bg-white p-2">
                <summary className="cursor-pointer font-semibold text-[#067647]">✓ Mail sent · see what went</summary>
                <pre className="mt-1.5 whitespace-pre-wrap font-sans text-[12px] text-ink-soft">{sent}</pre>
              </details>
            )}
          </>
        )}
      {err && <p className="text-[#b42318]">{err}</p>}
    </div>
  );
}
