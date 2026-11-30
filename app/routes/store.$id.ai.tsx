import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/node";
import { json } from "@remix-run/node";
import { useFetcher, useLoaderData } from "@remix-run/react";
import { useEffect, useRef, useState } from "react";
import { Icon } from "~/components/Icons";
import { MiniMarkdown } from "~/components/MiniMarkdown";
import { Spinner } from "~/components/ui";
import { askStoreAI, aiEnabledFor, type ChatTurn } from "~/lib/ai.server";
import { can, requireStore, requireViewer } from "~/lib/auth.server";

export async function loader({ request, params }: LoaderFunctionArgs) {
  const viewer = await requireViewer(request);
  const store = await requireStore(viewer, params.id);
  const firstName = (viewer.role === "admin" ? viewer.staff?.name ?? viewer.name : viewer.member?.name ?? viewer.name ?? "").split(" ")[0] ?? "";
  return json({ storeId: store.id, storeName: store.name, on: aiEnabledFor(store.id), allowed: can(viewer, "analytics"), firstName });
}

export async function action({ request, params }: ActionFunctionArgs) {
  const viewer = await requireViewer(request);
  const store = await requireStore(viewer, params.id);
  if (!can(viewer, "analytics")) return json({ ok: false as const, error: "You don't have access to store reports." }, { status: 403 });
  if (!aiEnabledFor(store.id)) return json({ ok: false as const, error: "AI isn't turned on for this store yet." }, { status: 400 });
  const body = (await request.json().catch(() => ({}))) as { question?: string; history?: ChatTurn[] };
  const question = String(body.question ?? "").trim();
  if (!question) return json({ ok: false as const, error: "Type a question" }, { status: 400 });
  const history = (Array.isArray(body.history) ? body.history : [])
    .filter((t) => (t.role === "user" || t.role === "assistant") && typeof t.text === "string")
    .map((t) => ({ role: t.role, text: t.text }));
  try {
    const r = await askStoreAI(store, history, question);
    return json({ ok: true as const, text: r.text });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`[ai] store ${store.id}:`, msg);
    const limit = /quota|rate|exhausted|429/i.test(msg);
    return json({ ok: false as const, error: limit ? "The free AI limit is used up for now. Please try again in a minute." : "The AI couldn't answer right now. Please try again in a minute." }, { status: 502 });
  }
}

const SUGGESTIONS = [
  { icon: "chart" as const, text: "Aaj kitne orders aaye aur kitni sale hui?" },
  { icon: "shipping" as const, text: "Last 30 days ka delivery % aur RTO % batao" },
  { icon: "ads" as const, text: "Is hafte Meta ads se kitne orders aaye?" },
  { icon: "tag" as const, text: "Is mahine kaun sa product sabse zyada RTO ho raha hai?" },
  { icon: "pin" as const, text: "Kis state me RTO sabse zyada hai? (last 60 days)" },
  { icon: "search" as const, text: "Order #1234 ka status kya hai?" },
];

type Turn = ChatTurn & { error?: boolean };
const key = (id: number) => `gp_ai_chat_${id}`;

export default function AskAI() {
  const d = useLoaderData<typeof loader>();
  const ask = useFetcher<{ ok: true; text: string } | { ok: false; error: string }>();
  const [turns, setTurns] = useState<Turn[]>([]);
  const [text, setText] = useState("");
  const box = useRef<HTMLTextAreaElement>(null);
  const end = useRef<HTMLDivElement>(null);
  const busy = ask.state !== "idle";

  // Keep the chat for this browser tab session
  useEffect(() => { try { const s = sessionStorage.getItem(key(d.storeId)); if (s) setTurns(JSON.parse(s) as Turn[]); } catch { /* storage off */ } }, [d.storeId]);
  useEffect(() => { try { sessionStorage.setItem(key(d.storeId), JSON.stringify(turns.slice(-40))); } catch { /* storage off */ } }, [turns, d.storeId]);
  useEffect(() => {
    if (ask.state !== "idle" || !ask.data) return;
    const r = ask.data;
    setTurns((t) => (t.at(-1)?.role === "user" ? [...t, r.ok ? { role: "assistant", text: r.text } : { role: "assistant", text: r.error, error: true }] : t));
  }, [ask.state, ask.data]);
  useEffect(() => { end.current?.scrollIntoView({ behavior: "smooth", block: "end" }); }, [turns.length, busy]);
  useEffect(() => { const t = box.current; if (t) { t.style.height = "auto"; t.style.height = `${Math.min(t.scrollHeight, 180)}px`; } }, [text]);

  const send = (q: string) => {
    const question = q.trim();
    if (!question || busy) return;
    const history = turns.filter((t) => !t.error).map(({ role, text }) => ({ role, text }));
    setTurns((t) => [...t, { role: "user", text: question }]);
    setText("");
    ask.submit({ question, history }, { method: "post", encType: "application/json" });
  };

  if (!d.on || !d.allowed) {
    return (
      <div className="panel mx-auto max-w-xl p-8 text-center">
        <span className="mx-auto mb-3 grid h-12 w-12 place-items-center rounded-2xl bg-pine-tint text-pine"><Icon name="sparkle" className="h-6 w-6" /></span>
        <p className="font-semibold">{d.allowed ? "AI isn't turned on for this store yet" : "You don't have access to store reports"}</p>
        <p className="mt-1 text-sm text-ink-soft">{d.allowed ? "Contact Growpefy support to turn it on." : "Ask the store owner to give you the Reports permission."}</p>
      </div>
    );
  }

  const empty = turns.length === 0;
  return (
    <div className="mx-auto flex h-[calc(100dvh-150px)] min-h-[520px] max-w-3xl flex-col">
      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto px-1 pb-4">
        {empty ? (
          <div className="flex min-h-full flex-col items-center justify-center py-8 text-center">
            <span className="mb-4 grid h-14 w-14 place-items-center rounded-2xl bg-gradient-to-br from-pine to-[#4f7cff] text-white shadow-lg shadow-pine/20"><Icon name="sparkle" className="h-7 w-7" /></span>
            <h2 className="text-xl font-semibold tracking-tight">{d.firstName ? `Hi ${d.firstName}, ` : ""}what do you want to know?</h2>
            <p className="mt-1 max-w-md text-sm text-ink-soft">Ask about {d.storeName}'s orders, sales, shipping, RTO, products and ads, in English or Hinglish. Answers come from your live data.</p>
            <div className="mt-6 grid w-full gap-2 sm:grid-cols-2">
              {SUGGESTIONS.map((s) => (
                <button key={s.text} type="button" onClick={() => send(s.text)}
                  className="flex items-center gap-3 rounded-xl border border-rule bg-surface px-3.5 py-3 text-left text-[13.5px] transition hover:border-pine/40 hover:bg-pine-tint/40">
                  <Icon name={s.icon} className="h-4 w-4 shrink-0 text-pine" />{s.text}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="space-y-5 pt-2">
            {turns.map((t, i) => t.role === "user" ? (
              <div key={i} className="flex justify-end">
                <div className="max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-br-md bg-pine px-4 py-2.5 text-[14px] text-white">{t.text}</div>
              </div>
            ) : (
              <div key={i} className="flex gap-3">
                <span className={`mt-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-xl ${t.error ? "bg-red-50 text-bad" : "bg-pine-tint text-pine"}`}><Icon name={t.error ? "alert" : "sparkle"} className="h-4 w-4" /></span>
                <div className={`min-w-0 flex-1 text-[14px] ${t.error ? "text-bad" : "text-ink"}`}>
                  {t.error ? <p className="py-1">{t.text}</p> : <MiniMarkdown text={t.text} />}
                  {t.error && i === turns.length - 1 && (
                    <button type="button" className="mt-1 text-xs font-semibold text-pine hover:underline"
                      onClick={() => { const q = turns[i - 1]?.text; setTurns((x) => x.slice(0, i - 1)); if (q) setTimeout(() => send(q), 0); }}>Try again</button>
                  )}
                </div>
              </div>
            ))}
            {busy && (
              <div className="flex gap-3">
                <span className="grid h-8 w-8 shrink-0 place-items-center rounded-xl bg-pine-tint text-pine"><Icon name="sparkle" className="h-4 w-4 animate-pulse" /></span>
                <p className="flex items-center gap-2 py-1.5 text-[13.5px] text-ink-soft"><Spinner />Looking at your data…</p>
              </div>
            )}
            <div ref={end} />
          </div>
        )}
      </div>

      <div className="shrink-0 pt-2">
        <div className="flex items-end gap-2 rounded-2xl border border-rule bg-surface px-2 py-1.5 shadow-sm transition focus-within:border-pine/40 focus-within:ring-4 focus-within:ring-pine/10">
          <textarea ref={box} value={text} rows={1} autoFocus placeholder="Ask about orders, sales, RTO, products…" maxLength={2000}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(text); } }}
            className="max-h-44 min-h-[44px] flex-1 resize-none bg-transparent px-2 py-2.5 text-[14px] outline-none placeholder:text-ink-faint" />
          <button type="button" onClick={() => send(text)} disabled={busy || !text.trim()} aria-label="Ask"
            className="mb-1 grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-pine text-white transition hover:opacity-90 disabled:bg-paper-sunk disabled:text-ink-faint">
            {busy ? <Spinner /> : <Icon name="send" className="h-[18px] w-[18px]" />}
          </button>
        </div>
        <div className="mt-1.5 flex items-center justify-between px-1 text-[11px] text-ink-faint">
          <span>AI reads your store data only. It can't change anything. Check important numbers in reports.</span>
          {!empty && <button type="button" onClick={() => setTurns([])} className="shrink-0 font-medium hover:text-ink">New chat</button>}
        </div>
      </div>
    </div>
  );
}
