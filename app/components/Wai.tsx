// Wai: the store's AI assistant. WaiChat is the conversation (used on the Wai page and in the floating panel);
// WaiLauncher is the round button at the bottom right that opens a slim panel, which can be minimised or maximised
// over the main area (the sidebar stays visible). The chat is kept per store for the browser tab session.
import { useLocation, useNavigate } from "@remix-run/react";
import { useEffect, useRef, useState } from "react";
import { Icon, type IconName } from "~/components/Icons";
import { MiniMarkdown } from "~/components/MiniMarkdown";
import { Spinner } from "~/components/ui";

type Turn = { role: "user" | "assistant"; text: string; error?: boolean; design?: boolean; link?: { to: string; label: string }; files?: string[] };
type Reply = { ok: true; text: string; designChanged?: boolean; navigate?: string | null; navigateLabel?: string | null } | { ok: false; error: string };

export const WAI_GREEN = "#05524a";
export const WaiLogo = ({ className = "h-8 w-8" }: { className?: string }) => <img src="/wai-96.png" srcSet="/wai-96.png 1x, /wai-192.png 2x" alt="" className={`${className} shrink-0 select-none`} draggable={false} />;

const SUGGESTIONS: { icon: IconName; text: string }[] = [
  { icon: "chart", text: "Aaj kitne orders aaye aur kitni sale hui?" },
  { icon: "shipping", text: "Last 30 days ka delivery % aur RTO % batao" },
  { icon: "ads", text: "Is hafte Meta ads se kitne orders aaye?" },
  { icon: "tag", text: "Is mahine kaun sa product sabse zyada RTO ho raha hai?" },
  { icon: "pin", text: "Kis state me RTO sabse zyada hai? (last 60 days)" },
  { icon: "search", text: "Order #1234 ka status kya hai?" },
];

// Chats are kept in this browser (per store): the last 30, newest first.
type Chat = { id: string; title: string; at: number; turns: Turn[] };
const listKey = (id: number) => `gp_wai_chats_${id}`;
const curKey = (id: number) => `gp_wai_current_${id}`;
const EVT = "gp-wai-chat";
const newId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
function loadChats(id: number): Chat[] { try { return JSON.parse(localStorage.getItem(listKey(id)) ?? "[]") as Chat[]; } catch { return []; } }
function currentId(id: number) { try { return localStorage.getItem(curKey(id)); } catch { return null; } }
function setCurrent(id: number, chat: string | null) { try { if (chat) localStorage.setItem(curKey(id), chat); else localStorage.removeItem(curKey(id)); } catch { /* storage off */ } }
function saveChat(id: number, chatId: string, turns: Turn[]) {
  try {
    const rest = loadChats(id).filter((c) => c.id !== chatId);
    const first = turns.find((t) => t.role === "user")?.text ?? "New chat";
    const list = turns.length ? [{ id: chatId, title: first.slice(0, 70), at: Date.now(), turns: turns.slice(-40) }, ...rest] : rest;
    localStorage.setItem(listKey(id), JSON.stringify(list.slice(0, 30)));
    setCurrent(id, chatId);
    window.dispatchEvent(new CustomEvent(EVT, { detail: id }));
  } catch { /* storage off */ }
}
const ago = (t: number) => {
  const m = Math.round((Date.now() - t) / 60000);
  if (m < 1) return "just now"; if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60); if (h < 24) return `${h} h ago`;
  return new Date(t).toLocaleDateString("en-IN", { day: "numeric", month: "short" });
};

/** Three bouncing dots while Wai works. */
export function WaiTyping() {
  return (
    <span className="inline-flex items-center gap-1 py-2" aria-label="Wai is typing">
      {[0, 160, 320].map((d) => <span key={d} className="h-2 w-2 animate-[waidot_1.1s_ease-in-out_infinite] rounded-full bg-[#05524a]/70" style={{ animationDelay: `${d}ms` }} />)}
    </span>
  );
}

type Hooks = { beforeSend?: () => Promise<void>; onDesignChange?: () => void };
export function WaiChat({ storeId, action, storeName, firstName, compact = false, editor, avatar, beforeSend, onDesignChange }: { storeId: number; action: string; storeName: string; firstName?: string; compact?: boolean; editor?: string; /** owner's name when Wai is the owner's digital avatar (team only) */ avatar?: string } & Hooks) {
  const navigate = useNavigate();
  const location = useLocation();
  const [busy, setBusy] = useState(false);
  const [turns, setTurnsState] = useState<Turn[]>([]);
  const [chatId, setChatId] = useState<string>("");
  const [chats, setChats] = useState<Chat[]>([]);
  const [showList, setShowList] = useState(false);
  const [files, setFiles] = useState<File[]>([]);
  const [fileErr, setFileErr] = useState<string | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const addFiles = (list: FileList | File[] | null) => {
    if (!list) return;
    const next = [...files];
    for (const f of Array.from(list)) {
      if (f.type.startsWith("video/") || /\.(mp4|mov|avi|mkv|webm|m4v|3gp|wmv|flv)$/i.test(f.name)) { setFileErr("Videos can't be sent."); continue; }
      if (f.size > 15 * 1024 * 1024) { setFileErr(`${f.name} is over 15 MB.`); continue; }
      if (next.length >= 6) { setFileErr("Up to 6 files at a time."); break; }
      next.push(f);
    }
    setFiles(next);
  };
  const [text, setText] = useState("");
  const box = useRef<HTMLTextAreaElement>(null);
  const end = useRef<HTMLDivElement>(null);
  const chatRef = useRef("");
  const setTurns = (f: (t: Turn[]) => Turn[]) => setTurnsState((t) => {
    const n = f(t);
    if (!chatRef.current) { chatRef.current = newId(); setChatId(chatRef.current); }
    saveChat(storeId, chatRef.current, n);
    return n;
  });
  const openChat = (c: Chat | null) => {
    chatRef.current = c?.id ?? ""; setChatId(chatRef.current); setTurnsState(c?.turns ?? []); setCurrent(storeId, c?.id ?? null); setShowList(false);
  };

  useEffect(() => {
    const refresh = () => {
      const all = loadChats(storeId);
      setChats(all);
      const cur = currentId(storeId);
      const c = cur ? all.find((x) => x.id === cur) : undefined;
      chatRef.current = c?.id ?? ""; setChatId(chatRef.current); setTurnsState(c?.turns ?? []);
    };
    refresh();
    const sync = (e: Event) => { if ((e as CustomEvent).detail === storeId) { setChats(loadChats(storeId)); const cur = currentId(storeId); if (cur === chatRef.current) setTurnsState(loadChats(storeId).find((x) => x.id === cur)?.turns ?? []); } };
    window.addEventListener(EVT, sync);
    return () => window.removeEventListener(EVT, sync);
  }, [storeId]);
  useEffect(() => { end.current?.scrollIntoView({ behavior: "smooth", block: "end" }); }, [turns.length, busy]);
  useEffect(() => { const t = box.current; if (t) { t.style.height = "auto"; t.style.height = `${Math.min(t.scrollHeight, 160)}px`; } }, [text]);

  const send = (q: string) => {
    const question = q.trim();
    if ((!question && !files.length) || busy) return;
    const sending = files;
    const history = turns.filter((t) => !t.error).map(({ role, text, files: fs }) => ({ role, text: fs?.length ? `${text}\n[Attached earlier: ${fs.join(", ")}]` : text }));
    // A new chat gets its id now, before the question goes out: the reply is matched to this id, and React may run the
    // state update below later (the first answer used to be dropped because the id didn't exist yet)
    if (!chatRef.current) { chatRef.current = newId(); setChatId(chatRef.current); }
    setTurns((t) => [...t, { role: "user", text: question || "(files)", ...(sending.length ? { files: sending.map((f) => f.name) } : {}) }]);
    setText(""); setFiles([]); setFileErr(null);
    setBusy(true);
    const askedIn = chatRef.current;
    // Where the user is right now, so "ye order" / "is page" make sense
    const here = JSON.stringify({ path: `${location.pathname}${location.search}`.slice(0, 300), title: (typeof document !== "undefined" ? document.title : "").slice(0, 120) });
    const reply = (r: Turn) => {
      if (chatRef.current === askedIn) setTurns((t) => [...t, r]);
      else { const c = loadChats(storeId).find((x) => x.id === askedIn); if (c) saveChat(storeId, askedIn, [...c.turns, r]); }
    };
    // In the editor: save what's on screen first, so Wai works on the latest draft
    Promise.resolve(beforeSend?.()).catch(() => {})
      .then(() => {
        if (!sending.length) return fetch(action, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ question, history, page: here }), signal: AbortSignal.timeout(100_000) });
        const fd = new FormData();
        fd.set("question", question); fd.set("history", JSON.stringify(history)); fd.set("page", here);
        for (const f of sending) fd.append("files", f, f.name);
        return fetch(action, { method: "POST", body: fd, signal: AbortSignal.timeout(150_000) });
      })
      .then(async (res) => {
        const r = (await res.json().catch(() => null)) as Reply | null;
        if (r?.ok) {
          reply({ role: "assistant", text: r.text, design: Boolean(r.designChanged), ...(r.navigate ? { link: { to: r.navigate, label: r.navigateLabel ?? "Open page" } } : {}) });
          if (r.navigate) navigate(r.navigate);
          if (r.designChanged) onDesignChange?.();
        }
        else reply({ role: "assistant", text: r && !r.ok ? r.error : "Wai couldn't answer right now. Please try again.", error: true });
      })
      .catch(() => reply({ role: "assistant", text: "Couldn't reach Wai. Check your internet and try again.", error: true }))
      .finally(() => setBusy(false));
  };
  const empty = turns.length === 0;

  return (
    <div className="relative flex h-full min-h-0 flex-col">
      <div className={`flex shrink-0 items-center justify-between gap-2 border-b border-rule ${compact ? "px-3 py-1.5" : "px-1 pb-2"}`}>
        <button type="button" onClick={() => setShowList((v) => !v)} aria-expanded={showList}
          className="flex min-w-0 items-center gap-1.5 rounded-lg px-2 py-1.5 text-[12.5px] font-medium text-ink-soft transition hover:bg-paper hover:text-ink">
          <Icon name="clock" className="h-3.5 w-3.5 shrink-0" />
          <span className="truncate">{chats.find((c) => c.id === chatId)?.title ?? "Chats"}</span>
          {chats.length > 0 && <span className="num rounded-full bg-paper-sunk px-1.5 text-[10.5px] text-ink-faint">{chats.length}</span>}
        </button>
        <button type="button" onClick={() => openChat(null)} disabled={empty && !chatId}
          className="flex shrink-0 items-center gap-1 rounded-lg border border-rule px-2.5 py-1.5 text-[12.5px] font-semibold text-[#05524a] transition hover:bg-[#05524a]/5 disabled:opacity-50">
          <span className="text-[15px] leading-none">+</span>New chat
        </button>
      </div>
      {showList && (
        <div className="absolute inset-x-0 bottom-0 top-[45px] z-10 flex flex-col bg-surface">
          <div className="scroll-thin min-h-0 flex-1 overflow-y-auto overscroll-contain p-2">
            {chats.length === 0 && <p className="px-3 py-8 text-center text-[13px] text-ink-faint">No chats yet</p>}
            {chats.map((c) => (
              <div key={c.id} className={`group flex items-center gap-1 rounded-xl ${c.id === chatId ? "bg-[#05524a]/10" : "hover:bg-paper"}`}>
                <button type="button" onClick={() => openChat(c)} className="min-w-0 flex-1 px-3 py-2.5 text-left">
                  <span className="block truncate text-[13px] font-medium">{c.title}</span>
                  <span className="block text-[11px] text-ink-faint">{ago(c.at)} · {c.turns.filter((t) => t.role === "user").length} questions</span>
                </button>
                <button type="button" title="Delete chat" aria-label="Delete chat"
                  onClick={() => { try { localStorage.setItem(listKey(storeId), JSON.stringify(loadChats(storeId).filter((x) => x.id !== c.id))); } catch { /* storage off */ } setChats(loadChats(storeId)); if (c.id === chatId) openChat(null); }}
                  className="mr-1.5 grid h-7 w-7 shrink-0 place-items-center rounded-lg text-ink-faint opacity-0 transition hover:bg-red-50 hover:text-bad group-hover:opacity-100">
                  <Icon name="trash" className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
          </div>
        </div>
      )}
      <div className={`scroll-thin min-h-0 flex-1 overflow-y-auto overscroll-contain ${compact ? "px-4" : "px-1"} pb-3`}>
        {empty ? (
          <div className={`flex min-h-full flex-col items-center justify-center text-center ${compact ? "py-5" : "py-8"}`}>
            <WaiLogo className={compact ? "h-12 w-12" : "h-16 w-16"} />
            <h2 className={`mt-3 font-semibold tracking-tight ${compact ? "text-[16px]" : "text-xl"}`}>{firstName ? `Hi ${firstName}, ` : "Hi, "}I'm Wai</h2>
            <p className={`mt-1 max-w-md text-ink-soft ${compact ? "text-[12.5px]" : "text-sm"}`}>{avatar
              ? `${avatar}'s digital avatar. Ask me anything: about me, or ${storeName}'s orders, sales and shipping.`
              : `Ask me about ${storeName}'s orders, sales, shipping, RTO, products and ads, in English or Hinglish.`}</p>
            <div className={`mt-5 grid w-full gap-2 ${compact ? "" : "sm:grid-cols-2"}`}>
              {(compact ? SUGGESTIONS.slice(0, 4) : SUGGESTIONS).map((s) => (
                <button key={s.text} type="button" onClick={() => send(s.text)}
                  className="flex items-center gap-2.5 rounded-xl border border-rule bg-surface px-3 py-2.5 text-left text-[13px] transition hover:border-[#05524a]/40 hover:bg-[#05524a]/5">
                  <Icon name={s.icon} className="h-4 w-4 shrink-0 text-[#05524a]" />{s.text}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="space-y-4 pt-3">
            {turns.map((t, i) => t.role === "user" ? (
              <div key={i} className="flex justify-end">
                <div className="max-w-[85%] rounded-2xl rounded-br-md bg-[#05524a] px-3.5 py-2 text-[13.5px] text-white">
                  {t.files?.length ? <div className="mb-1 flex flex-wrap gap-1">{t.files.map((n) => <span key={n} className="inline-flex max-w-[200px] items-center gap-1 truncate rounded-md bg-white/15 px-1.5 py-0.5 text-[11.5px]"><Icon name="files" className="h-3 w-3 shrink-0" />{n}</span>)}</div> : null}
                  {t.text !== "(files)" && <span className="whitespace-pre-wrap">{t.text}</span>}
                </div>
              </div>
            ) : (
              <div key={i} className="flex gap-2.5">
                {t.error
                  ? <span className="mt-0.5 grid h-7 w-7 shrink-0 place-items-center rounded-lg bg-red-50 text-bad"><Icon name="alert" className="h-3.5 w-3.5" /></span>
                  : <WaiLogo className="mt-0.5 h-7 w-7" />}
                <div className={`min-w-0 flex-1 text-[13.5px] ${t.error ? "text-bad" : "text-ink"}`}>
                  {t.error ? <p className="py-1">{t.text}</p> : <MiniMarkdown text={t.text} />}
                  {t.link && (
                    <a href={t.link.to} onClick={(e) => { e.preventDefault(); navigate(t.link!.to); }} className="mt-2 inline-flex items-center gap-1.5 rounded-lg border border-[#05524a]/30 px-3 py-1.5 text-[12.5px] font-semibold text-[#05524a] hover:bg-[#05524a]/5">
                      <Icon name="arrow" className="h-3.5 w-3.5" />{t.link.label}
                    </a>
                  )}
                  {t.design && editor && (
                    <a href={editor} className="mt-2 inline-flex items-center gap-1.5 rounded-lg bg-[#05524a] px-3 py-1.5 text-[12.5px] font-semibold text-white hover:opacity-90">
                      <Icon name="eye" className="h-3.5 w-3.5" />Preview & publish in editor
                    </a>
                  )}
                  {t.error && i === turns.length - 1 && (
                    <button type="button" className="mt-1 text-xs font-semibold text-[#05524a] hover:underline"
                      onClick={() => { const q = turns[i - 1]?.text; setTurns((x) => x.slice(0, i - 1)); if (q) setTimeout(() => send(q), 0); }}>Try again</button>
                  )}
                </div>
              </div>
            ))}
            {busy && (
              <div className="flex items-center gap-2.5">
                <WaiLogo className="h-7 w-7" />
                <WaiTyping />
              </div>
            )}
            <div ref={end} />
          </div>
        )}
      </div>

      <div className={`shrink-0 ${compact ? "border-t border-rule px-3 pb-3 pt-2.5" : "pt-2"}`}>
        {(files.length > 0 || fileErr) && (
          <div className="mb-1.5 flex flex-wrap items-center gap-1.5 px-1">
            {files.map((f, i) => (
              <span key={`${f.name}${i}`} className="inline-flex max-w-[220px] items-center gap-1.5 rounded-lg border border-rule bg-paper px-2 py-1 text-[11.5px]">
                <Icon name="files" className="h-3.5 w-3.5 shrink-0 text-[#05524a]" /><span className="truncate">{f.name}</span>
                <span className="shrink-0 text-ink-faint">{f.size > 1048576 ? `${(f.size / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(f.size / 1024))} KB`}</span>
                <button type="button" aria-label={`Remove ${f.name}`} onClick={() => setFiles((x) => x.filter((_, j) => j !== i))} className="shrink-0 text-ink-faint hover:text-bad">×</button>
              </span>
            ))}
            {fileErr && <span className="text-[11.5px] text-bad">{fileErr}</span>}
          </div>
        )}
        <div onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); addFiles(e.dataTransfer.files); }}
          className="flex items-end gap-1 rounded-2xl border border-rule bg-surface px-1.5 py-1 shadow-sm transition focus-within:border-[#05524a]/40 focus-within:ring-4 focus-within:ring-[#05524a]/10">
          <input ref={picker} type="file" multiple className="hidden" onChange={(e) => { addFiles(e.target.files); e.target.value = ""; }} />
          <button type="button" onClick={() => picker.current?.click()} title="Attach photos or files (no videos)" aria-label="Attach files"
            className="mb-1 grid h-9 w-9 shrink-0 place-items-center rounded-xl text-ink-soft transition hover:bg-paper hover:text-[#05524a]">
            <svg viewBox="0 0 20 20" className="h-[18px] w-[18px]" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="M16.5 9.5l-6.4 6.4a4 4 0 01-5.7-5.7l6.8-6.8a2.7 2.7 0 013.8 3.8l-6.7 6.7a1.3 1.3 0 01-1.9-1.9l6.1-6.1" /></svg>
          </button>
          <textarea ref={box} value={text} rows={1} autoFocus placeholder="Ask Wai…" maxLength={2000}
            onChange={(e) => setText(e.target.value)}
            onPaste={(e) => { if (e.clipboardData.files.length) { e.preventDefault(); addFiles(e.clipboardData.files); } }}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(text); } }}
            className="no-focus-outline max-h-40 min-h-[40px] flex-1 resize-none border-0 bg-transparent px-2 py-2 text-[13.5px] shadow-none outline-none ring-0 placeholder:text-ink-faint focus:border-0 focus:shadow-none focus:outline-none focus:ring-0 max-sm:text-[16px]" />
          <button type="button" onClick={() => send(text)} disabled={busy || (!text.trim() && !files.length)} aria-label="Ask Wai"
            className="mb-1 grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-[#05524a] text-white transition hover:opacity-90 disabled:bg-paper-sunk disabled:text-ink-faint">
            {busy ? <Spinner /> : <Icon name="send" className="h-4 w-4" />}
          </button>
        </div>
        <div className="mt-1.5 flex items-center justify-between gap-2 px-1 text-[10.5px] text-ink-faint">
          <span className="truncate">Wai asks before changing anything. Check important numbers.</span>
        </div>
      </div>
    </div>
  );
}

type Mode = "closed" | "open" | "min" | "max";
const MODE_KEY = "gp_wai_mode";

const POS_KEY = "gp_wai_pos";
/**
 * Wai's button sits bottom-right; hold it (about 0.3 s, or press and move on a mouse) and drag it anywhere.
 * The spot is kept per browser as a distance from the bottom-right corner, kept inside the screen.
 */
function useDragPos() {
  const [pos, setPos] = useState<{ r: number; b: number }>({ r: 20, b: 20 });
  const st = useRef<{ x: number; y: number; r: number; b: number; armed: boolean; moved: boolean; timer: number | null; id: number } | null>(null);
  const clamp = (p: { r: number; b: number }) => ({
    r: Math.min(Math.max(8, p.r), Math.max(8, window.innerWidth - 72)),
    b: Math.min(Math.max(8, p.b), Math.max(8, window.innerHeight - 72)),
  });
  useEffect(() => {
    try { const v = JSON.parse(localStorage.getItem(POS_KEY) ?? "null"); if (v && typeof v.r === "number" && typeof v.b === "number") setPos(clamp(v)); } catch { /* storage off */ }
    const fit = () => setPos((p) => clamp(p));
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, []);
  const end = () => { const s = st.current; if (s?.timer) window.clearTimeout(s.timer); };
  return {
    style: { right: pos.r, bottom: pos.b } as React.CSSProperties,
    handlers: (onTap: () => void) => ({
      onPointerDown: (e: React.PointerEvent<HTMLElement>) => {
        if (e.button !== 0) return;
        const touch = e.pointerType !== "mouse";
        st.current = { x: e.clientX, y: e.clientY, r: pos.r, b: pos.b, armed: !touch, moved: false, timer: null, id: e.pointerId };
        // On touch a short hold starts the drag (so a normal swipe/tap still works)
        if (touch) st.current.timer = window.setTimeout(() => { if (st.current) { st.current.armed = true; try { navigator.vibrate?.(15); } catch { /* no vibrate */ } } }, 300);
        try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* old browser */ }
      },
      onPointerMove: (e: React.PointerEvent<HTMLElement>) => {
        const s = st.current;
        if (!s) return;
        const dx = e.clientX - s.x, dy = e.clientY - s.y;
        if (!s.armed) { if (Math.hypot(dx, dy) > 10) { end(); st.current = null; } return; }
        if (!s.moved && Math.hypot(dx, dy) < 5) return;
        s.moved = true;
        setPos(clamp({ r: s.r - dx, b: s.b - dy }));
      },
      onPointerUp: () => {
        const s = st.current;
        end(); st.current = null;
        if (s?.moved) { setPos((p) => { try { localStorage.setItem(POS_KEY, JSON.stringify(p)); } catch { /* storage off */ } return p; }); return; }
        onTap();
      },
      onPointerCancel: () => { end(); st.current = null; },
      onContextMenu: (e: React.MouseEvent) => e.preventDefault(),
    }),
  };
}

export function WaiLauncher({ storeId, action, page, storeName, firstName, editor, avatar, beforeSend, onDesignChange, maxClass }: { storeId: number; action: string; page: string; storeName: string; firstName?: string; editor?: string; avatar?: string; maxClass?: string } & Hooks) {
  const [mode, setModeState] = useState<Mode>("closed");
  useEffect(() => { try { const m = sessionStorage.getItem(MODE_KEY) as Mode | null; if (m && m !== "closed") setModeState(m); } catch { /* storage off */ } }, []);
  const setMode = (m: Mode) => { setModeState(m); try { sessionStorage.setItem(MODE_KEY, m); } catch { /* storage off */ } };
  useEffect(() => {
    if (mode !== "max" && mode !== "open") return;
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setMode(mode === "max" ? "open" : "closed"); };
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, [mode]);

  useEffect(() => {
    if (mode !== "max" && mode !== "open") return;
    if (mode === "open" && !window.matchMedia("(max-width: 639px)").matches) return;
    const html = document.documentElement, body = document.body;
    const prev = [html.style.overflow, body.style.overflow, body.style.overscrollBehavior];
    html.style.overflow = "hidden"; body.style.overflow = "hidden"; body.style.overscrollBehavior = "none";
    return () => { [html.style.overflow, body.style.overflow, body.style.overscrollBehavior] = prev; };
  }, [mode]);
  const drag = useDragPos();

  if (mode === "closed") {
    return (
      <button type="button" {...drag.handlers(() => setMode("open"))} aria-label="Open Wai (hold to move)" title="Ask Wai · hold and drag to move"
        style={drag.style}
        className="group fixed z-40 touch-none select-none rounded-[18px] shadow-[0_10px_30px_-8px_rgba(5,82,74,.55)] transition hover:-translate-y-0.5 hover:shadow-[0_14px_34px_-8px_rgba(5,82,74,.65)] focus:outline-none focus-visible:ring-4 focus-visible:ring-[#05524a]/30">
        <WaiLogo className="h-14 w-14" />
        <span className="pointer-events-none absolute right-full top-1/2 mr-3 -translate-y-1/2 whitespace-nowrap rounded-lg bg-ink px-2.5 py-1 text-xs font-medium text-white opacity-0 shadow transition group-hover:opacity-100">Ask Wai</span>
      </button>
    );
  }
  if (mode === "min") {
    return (
      <button type="button" {...drag.handlers(() => setMode("open"))} style={drag.style}
        className="fixed z-40 flex touch-none select-none items-center gap-2.5 rounded-2xl border border-rule bg-surface py-2 pl-2 pr-4 shadow-[0_10px_30px_-10px_rgba(16,24,40,.35)] transition hover:-translate-y-0.5">
        <WaiLogo className="h-8 w-8" />
        <span className="text-left"><span className="block text-[13px] font-semibold leading-tight">Wai</span><span className="block text-[11px] text-ink-faint">Tap to continue</span></span>
      </button>
    );
  }

  const max = mode === "max";
  return (
    <section role="dialog" aria-label="Wai"
      className={`fixed z-40 flex flex-col overflow-hidden border border-rule bg-surface shadow-[0_24px_60px_-16px_rgba(16,24,40,.35)] ${max
        ? (maxClass ?? "inset-0 lg:inset-auto lg:bottom-2 lg:left-[252px] lg:right-2 lg:top-2 lg:rounded-2xl")
        : "inset-x-2 bottom-2 top-16 rounded-2xl sm:inset-x-auto sm:bottom-5 sm:right-5 sm:top-auto sm:h-[min(640px,calc(100dvh-90px))] sm:w-[400px] animate-fadein"}`}>
      <header className="flex h-14 shrink-0 items-center gap-2.5 px-3.5 text-white" style={{ background: `linear-gradient(135deg, ${WAI_GREEN}, #0a6b5f)` }}>
        <WaiLogo className="h-8 w-8 rounded-[10px] ring-1 ring-white/20" />
        <div className="min-w-0 flex-1">
          <p className="text-[14.5px] font-semibold leading-tight">Wai</p>
          <p className="truncate text-[11px] text-white/70">{avatar ? `${avatar}'s digital avatar` : `AI assistant · ${storeName}`}</p>
        </div>
        <button type="button" onClick={() => setMode("min")} title="Minimise" aria-label="Minimise" className="grid h-8 w-8 place-items-center rounded-lg text-white/80 transition hover:bg-white/15 hover:text-white">
          <svg viewBox="0 0 16 16" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="M3.5 8h9" /></svg>
        </button>
        <button type="button" onClick={() => setMode(max ? "open" : "max")} title={max ? "Restore" : "Maximise"} aria-label={max ? "Restore" : "Maximise"} className="hidden h-8 w-8 place-items-center rounded-lg text-white/80 transition hover:bg-white/15 hover:text-white sm:grid">
          {max
            ? <svg viewBox="0 0 16 16" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="M6.5 2.5v4h-4M9.5 13.5v-4h4M6.5 6.5 2 2M9.5 9.5 14 14" /></svg>
            : <svg viewBox="0 0 16 16" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="M9.5 2.5h4v4M6.5 13.5h-4v-4M13.5 2.5 9 7M2.5 13.5 7 9" /></svg>}
        </button>
        <button type="button" onClick={() => setMode("closed")} title="Close" aria-label="Close" className="grid h-8 w-8 place-items-center rounded-lg text-white/80 transition hover:bg-white/15 hover:text-white">
          <svg viewBox="0 0 16 16" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="M4 4l8 8M12 4l-8 8" /></svg>
        </button>
      </header>
      <div className={`min-h-0 flex-1 bg-surface ${max ? "mx-auto w-full max-w-3xl px-2 sm:px-4" : ""}`}>
        <WaiChat storeId={storeId} action={action} storeName={storeName} firstName={firstName} compact={!max} editor={editor} avatar={avatar} beforeSend={beforeSend} onDesignChange={onDesignChange} />
      </div>
      {!max && <a href={page} className="sr-only">Open Wai page</a>}
    </section>
  );
}
