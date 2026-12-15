import { useEffect, useRef, useState } from "react";
import { Icon } from "~/components/Icons";

type Turn = { role: "user" | "assistant"; text: string };
const HELLO: Turn = { role: "assistant", text: "Hi! I'm Wai 👋 Ask me anything about Growpefy — features, pricing or the free trial. आप हिंदी में भी पूछ सकते हैं।" };
const KEY = "gp:wai-site";
const SUGGEST = ["What does Growpefy do?", "Kitna charge hai?", "How does the free trial work?"];

/** Wai on growpefy.com: answers questions about Growpefy only. */
export function WaiChat() {
  const [open, setOpen] = useState(false);
  const [turns, setTurns] = useState<Turn[]>([HELLO]);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const end = useRef<HTMLDivElement>(null);

  useEffect(() => {
    try { const t = JSON.parse(sessionStorage.getItem(KEY) ?? "null"); if (Array.isArray(t) && t.length) setTurns(t); } catch { /* ignore */ }
  }, []);
  useEffect(() => {
    try { sessionStorage.setItem(KEY, JSON.stringify(turns.slice(-30))); } catch { /* ignore */ }
    end.current?.scrollIntoView({ block: "end" });
  }, [turns, open]);

  async function send(raw: string) {
    const said = raw.trim();
    if (!said || busy) return;
    const next = [...turns, { role: "user" as const, text: said.slice(0, 1000) }];
    setTurns(next); setText(""); setBusy(true);
    try {
      const r = await fetch("/api/growpefy-wai", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ history: next.filter((t) => t !== HELLO) }) });
      const j = (await r.json().catch(() => ({}))) as { reply?: string; error?: string };
      setTurns([...next, { role: "assistant", text: j.reply || j.error || "Sorry, please try again." }]);
    } catch {
      setTurns([...next, { role: "assistant", text: "Network problem. Please try again." }]);
    } finally { setBusy(false); }
  }

  return (
    <>
      {open && (
        <div role="dialog" aria-label="Chat with Wai" className="fixed bottom-24 right-4 z-50 flex h-[min(560px,calc(100vh-8rem))] w-[min(380px,calc(100vw-2rem))] flex-col overflow-hidden rounded-2xl border border-rule bg-white shadow-[0_30px_80px_-20px_rgba(11,22,48,.45)]">
          <div className="flex items-center gap-3 bg-[#101820] px-4 py-3 text-white">
            <span className="flex h-9 w-9 items-center justify-center rounded-full bg-emerald-300/15 text-emerald-200"><Icon name="sparkle" className="h-5 w-5" /></span>
            <div className="min-w-0 flex-1"><p className="text-sm font-semibold">Wai · Growpefy assistant</p><p className="text-[11px] text-slate-300">Answers about Growpefy, any time</p></div>
            <button type="button" onClick={() => setOpen(false)} aria-label="Close chat" className="rounded-lg p-1.5 text-slate-300 hover:bg-white/10 hover:text-white"><Icon name="close" className="h-4 w-4" /></button>
          </div>
          <div className="flex-1 space-y-2.5 overflow-y-auto bg-paper/60 px-3 py-4 text-sm">
            {turns.map((t, i) => (
              <p key={i} className={`w-fit max-w-[85%] whitespace-pre-line rounded-2xl px-3 py-2 leading-relaxed ${t.role === "user" ? "ml-auto rounded-br-md bg-pine text-white" : "rounded-bl-md border border-rule bg-white"}`}>{t.text}</p>
            ))}
            {busy && <p className="w-fit rounded-2xl rounded-bl-md border border-rule bg-white px-3 py-2 text-ink-faint">Wai is typing…</p>}
            {turns.length === 1 && !busy && (
              <div className="flex flex-wrap gap-1.5 pt-1">{SUGGEST.map((s) => <button key={s} type="button" onClick={() => send(s)} className="rounded-full border border-pine/30 bg-white px-3 py-1 text-xs font-medium text-pine hover:bg-pine-tint">{s}</button>)}</div>
            )}
            <div ref={end} />
          </div>
          <form onSubmit={(e) => { e.preventDefault(); send(text); }} className="flex items-center gap-2 border-t border-rule bg-white p-2.5">
            <input value={text} onChange={(e) => setText(e.target.value)} maxLength={1000} placeholder="Type your question…" aria-label="Your message" className="min-w-0 flex-1 rounded-xl border border-rule px-3 py-2 text-sm outline-none focus:border-pine" />
            <button type="submit" disabled={busy || !text.trim()} aria-label="Send" className="flex h-9 w-9 items-center justify-center rounded-xl bg-pine text-white disabled:opacity-40"><Icon name="send" className="h-4 w-4" /></button>
          </form>
        </div>
      )}
      <button type="button" onClick={() => setOpen((o) => !o)} aria-label={open ? "Close chat" : "Ask Wai about Growpefy"}
        className="fixed bottom-5 right-5 z-50 flex items-center gap-2 rounded-full bg-[#101820] py-3 pl-3 pr-4 text-sm font-semibold text-white shadow-[0_14px_34px_-10px_rgba(11,22,48,.6)] transition hover:-translate-y-0.5">
        <span className="flex h-6 w-6 items-center justify-center rounded-full bg-emerald-300/20 text-emerald-200"><Icon name={open ? "close" : "sparkle"} className="h-4 w-4" /></span>
        {open ? "Close" : "Ask Wai"}
      </button>
    </>
  );
}
