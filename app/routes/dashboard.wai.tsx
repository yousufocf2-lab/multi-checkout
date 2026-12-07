// Super admin → Wai (AI): turn Wai on for any store and cap its questions per day / month. Stores never see this page.
import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/node";
import { json } from "@remix-run/node";
import { Form, useActionData, useLoaderData, useNavigation } from "@remix-run/react";
import { and, asc, eq, gte, sql } from "drizzle-orm";
import { useMemo, useState } from "react";
import { Notice, PageHeader } from "~/components/ui";
import { aiUsage, db, stores, users } from "~/db.server";
import { aiReady, aiStoreIds } from "~/lib/ai.server";
import { istToday } from "~/lib/ai-usage.server";
import { requireSuperAdmin } from "~/lib/auth.server";
import { INTRO_MAX, answerQuestion, answeredQuestions, avatarSettings, dismissQuestion, openQuestions, saveAvatar } from "~/lib/wai-avatar.server";

// What Anthropic charges for Wai (Haiku 5.5, prompts under 100K tokens), USD per million tokens, and the rupee rate
const PRICE = { in: 0.10, out: 0.50, cacheRead: 0.01, cacheWrite: 0.125 };
const USD_INR = Number(process.env.USD_INR) > 0 ? Number(process.env.USD_INR) : 95;
function apiCostPaise(u?: { tin: number; tout: number; cr: number; cw: number }) {
  if (!u) return 0;
  const usd = (Number(u.tin) * PRICE.in + Number(u.tout) * PRICE.out + Number(u.cr) * PRICE.cacheRead + Number(u.cw) * PRICE.cacheWrite) / 1e6;
  return Math.round(usd * USD_INR * 100 * 100) / 100; // paise, 2 decimals
}

export async function loader({ request }: LoaderFunctionArgs) {
  await requireSuperAdmin(request);
  const today = istToday(), month = `${today.slice(0, 7)}-01`;
  const [rows, use] = await Promise.all([
    db.select({ id: stores.id, name: stores.name, active: stores.active, ai: stores.aiSettings, owner: users.name })
      .from(stores).leftJoin(users, eq(users.id, stores.ownerId)).orderBy(asc(stores.name)),
    db.select({
      storeId: aiUsage.storeId,
      today: sql<number>`coalesce(sum(${aiUsage.questions}) filter (where ${aiUsage.day} = ${today}::date), 0)::int`,
      month: sql<number>`coalesce(sum(${aiUsage.questions}), 0)::int`,
      tokens: sql<number>`coalesce(sum(${aiUsage.tokensIn} + ${aiUsage.tokensOut} + ${aiUsage.cacheRead} + ${aiUsage.cacheWrite}), 0)::bigint`,
      tin: sql<number>`coalesce(sum(${aiUsage.tokensIn}), 0)::bigint`, tout: sql<number>`coalesce(sum(${aiUsage.tokensOut}), 0)::bigint`,
      cr: sql<number>`coalesce(sum(${aiUsage.cacheRead}), 0)::bigint`, cw: sql<number>`coalesce(sum(${aiUsage.cacheWrite}), 0)::bigint`,
    }).from(aiUsage).where(gte(aiUsage.day, month)).groupBy(aiUsage.storeId),
  ]);
  const byStore = new Map(use.map((u) => [u.storeId, u]));
  const [av, asks, done] = await Promise.all([avatarSettings(), openQuestions(), answeredQuestions()]);
  const fallback = aiStoreIds();
  return json({
    avatar: { on: av?.on ?? false, name: av?.name || "Yusuf Ameen", intro: av?.intro ?? "", updatedAt: av?.updatedAt ?? null, max: INTRO_MAX },
    asks: asks.map((q) => ({ id: q.id, store: q.store ?? "", asker: q.asker, question: q.question, at: q.at.toISOString() })),
    done: done.map((q) => ({ id: q.id, store: q.store ?? "", asker: q.asker, question: q.question, answer: q.answer ?? "", at: q.at?.toISOString() ?? "" })),
    ready: aiReady(),
    stores: rows.map((r) => ({
      id: r.id, name: r.name, owner: r.owner ?? "", active: r.active,
      on: r.ai?.on ?? fallback.includes(r.id), daily: r.ai?.daily ?? 0, monthly: r.ai?.monthly ?? 0,
      today: byStore.get(r.id)?.today ?? 0, month: byStore.get(r.id)?.month ?? 0, tokens: Number(byStore.get(r.id)?.tokens ?? 0),
      costPaise: apiCostPaise(byStore.get(r.id)),
    })),
  });
}

type Result = { ok: true; id: number; msg: string; q?: boolean } | { ok: false; id: number; error: string; q?: boolean };

export async function action({ request }: ActionFunctionArgs) {
  await requireSuperAdmin(request);
  const fd = await request.formData();
  const id = Number(fd.get("id"));
  const intent = String(fd.get("intent") ?? "");
  // Digital avatar (founder's intro) and the questions Wai passed on
  if (intent === "avatar") {
    const intro = String(fd.get("intro") ?? "");
    const on = fd.get("on") === "on";
    if (on && !intro.trim()) return json<Result>({ ok: false, id: 0, error: "Write the intro first, then turn the avatar on." });
    await saveAvatar({ on, name: String(fd.get("name") ?? "") || "Yusuf Ameen", intro });
    return json<Result>({ ok: true, id: 0, msg: on ? "Saved. Wai now talks in every store as your digital avatar." : "Saved. The avatar is off; Wai is a normal store assistant everywhere." });
  }
  if (intent === "answer") {
    const r = await answerQuestion(id, String(fd.get("answer") ?? ""));
    return json<Result>(r.ok ? { ok: true, id, q: true, msg: "Answer added to the intro. Wai will use it from now on." } : { ok: false, id, q: true, error: r.error });
  }
  if (intent === "dismiss") { await dismissQuestion(id); return json<Result>({ ok: true, id, q: true, msg: "Removed." }); }
  const [s] = Number.isInteger(id) ? await db.select({ id: stores.id, name: stores.name }).from(stores).where(eq(stores.id, id)).limit(1) : [];
  if (!s) return json<Result>({ ok: false, id, error: "Store not found." }, { status: 404 });
  const num = (k: string) => { const n = Math.floor(Number(fd.get(k) ?? 0)); return Number.isFinite(n) && n > 0 ? Math.min(n, 100_000) : 0; };
  const on = fd.get("on") === "1";
  const daily = num("daily"), monthly = num("monthly");
  await db.update(stores).set({ aiSettings: { on, daily, monthly } }).where(and(eq(stores.id, s.id)));
  const lim = [daily ? `${daily}/day` : null, monthly ? `${monthly}/month` : null].filter(Boolean).join(", ");
  return json<Result>({ ok: true, id, msg: on ? `Wai is on for ${s.name}${lim ? ` · limit ${lim}` : " · no limit"}.` : `Wai is off for ${s.name}.` });
}

export default function WaiAdmin() {
  const d = useLoaderData<typeof loader>();
  const res = useActionData<typeof action>();
  const [q, setQ] = useState("");
  const list = useMemo(() => {
    const t = q.trim().toLowerCase();
    const l = t ? d.stores.filter((s) => s.name.toLowerCase().includes(t) || s.owner.toLowerCase().includes(t)) : d.stores;
    return [...l].sort((a, b) => Number(b.on) - Number(a.on) || b.month - a.month);
  }, [d.stores, q]);
  const onCount = d.stores.filter((s) => s.on).length;
  return (
    <div className="mx-auto max-w-5xl">
      <PageHeader title="Wai (AI)" description={`Turn the AI assistant on per store and cap how many questions it can ask. ${onCount} store${onCount === 1 ? "" : "s"} on. Stores never see this page.`} />
      {!d.ready && <div className="mb-4"><Notice tone="warning">No AI key is set on the server, so Wai can't answer anywhere until one is added.</Notice></div>}
      <AvatarPanel d={d} res={res && !res.q && res.id === 0 ? res : null} qres={res && res.q ? res : null} />
      <h2 className="mb-2 mt-6 text-[13.5px] font-semibold">Stores</h2>
      <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search stores" className="input mb-3 max-w-xs" />
      <div className="overflow-hidden rounded-xl border border-rule bg-white">
        <div className="hidden grid-cols-[1.6fr_70px_110px_110px_1.2fr_90px] gap-3 border-b border-rule bg-paper-sunk px-4 py-2 text-[11.5px] font-semibold uppercase tracking-wide text-ink-soft md:grid">
          <span>Store</span><span>On</span><span>Per day</span><span>Per month</span><span>Used (today · this month)</span><span />
        </div>
        {list.map((s) => <Row key={s.id} s={s} res={res && !res.q && res.id === s.id ? res : null} />)}
      </div>
      <p className="mt-3 text-xs text-ink-faint">Limits count questions (one message to Wai = 1, however many steps it takes). Empty or 0 = no limit. Counts reset at midnight IST and on the 1st.</p>
    </div>
  );
}

type S = ReturnType<typeof useLoaderData<typeof loader>>["stores"][number];

function Row({ s, res }: { s: S; res: Result | null }) {
  const nav = useNavigation();
  const busy = nav.state !== "idle" && nav.formData?.get("id") === String(s.id);
  const [on, setOn] = useState(s.on);
  const bar = (used: number, max: number) => max ? Math.min(100, Math.round((used / max) * 100)) : 0;
  return (
    <Form method="post" className="grid grid-cols-2 items-center gap-3 border-b border-rule px-4 py-3 last:border-b-0 md:grid-cols-[1.6fr_70px_110px_110px_1.2fr_90px]">
      <input type="hidden" name="id" value={s.id} />
      <span className="col-span-2 min-w-0 md:col-span-1">
        <span className="block truncate text-[13.5px] font-medium">{s.name}{!s.active && <span className="ml-1.5 text-[11px] text-ink-faint">(inactive)</span>}</span>
        <span className="block truncate text-[11.5px] text-ink-faint">{s.owner || "—"}</span>
      </span>
      <label className="flex cursor-pointer items-center gap-2 text-[13px]">
        <input type="checkbox" name="on" value="1" checked={on} onChange={(e) => setOn(e.target.checked)} className="h-4 w-4 accent-[#1f8f5f]" />{on ? "On" : "Off"}
      </label>
      <input name="daily" type="number" min={0} defaultValue={s.daily || ""} placeholder="No limit" className="input h-8 text-[13px]" aria-label="Questions per day" />
      <input name="monthly" type="number" min={0} defaultValue={s.monthly || ""} placeholder="No limit" className="input h-8 text-[13px]" aria-label="Questions per month" />
      <span className="col-span-2 text-[12px] md:col-span-1">
        <span className="font-medium">{s.today}</span>{s.daily ? ` / ${s.daily}` : ""} today · <span className="font-medium">{s.month}</span>{s.monthly ? ` / ${s.monthly}` : ""} this month
        {(s.daily || s.monthly) ? <span className="mt-1 block h-1.5 overflow-hidden rounded-full bg-paper-sunk"><span className={`block h-full rounded-full ${bar(s.month, s.monthly) >= 90 || bar(s.today, s.daily) >= 90 ? "bg-[#d92d20]" : "bg-[#1f8f5f]"}`} style={{ width: `${Math.max(bar(s.today, s.daily), bar(s.month, s.monthly))}%` }} /></span> : null}
        {s.tokens ? <span className="block text-[11px] text-ink-faint">{(s.tokens / 1000).toFixed(0)}k tokens this month</span> : null}
        {s.month > 0 && s.costPaise > 0 ? <span className="block text-[11px] text-ink-faint">API cost ₹{(s.costPaise / 100).toFixed(2)} · <b>₹{(s.costPaise / 100 / s.month).toFixed(3)}</b> per question</span> : null}
      </span>
      <span className="col-span-2 flex items-center justify-end gap-2 md:col-span-1">
        <button className="btn-primary h-8 px-3 text-[12.5px]" disabled={busy}>{busy ? "Saving…" : "Save"}</button>
      </span>
      {res && <span className={`col-span-2 text-[12px] md:col-span-6 ${res.ok ? "text-[#067647]" : "text-bad"}`}>{res.ok ? res.msg : res.error}</span>}
    </Form>
  );
}

const when = (iso: string) => new Date(iso).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
type D = ReturnType<typeof useLoaderData<typeof loader>>;

/** Wai = the founder's digital avatar in every store: the intro, and the questions it couldn't answer. */
function AvatarPanel({ d, res, qres }: { d: D; res: Result | null; qres: Result | null }) {
  const nav = useNavigation();
  const [len, setLen] = useState(d.avatar.intro.length);
  const [on, setOn] = useState(d.avatar.on);
  return (
    <div className="space-y-4">
      {d.asks.length > 0 && (
        <section id="questions" className="scroll-mt-6 overflow-hidden rounded-xl border border-rule bg-white">
          <header className="flex items-center gap-2 border-b border-rule px-4 py-3">
            <img src="/wai-96.png" alt="" className="h-6 w-6 rounded-md" />
            <h2 className="text-[13.5px] font-semibold">Questions for you</h2>
            <span className="rounded-full bg-[#05524a] px-2 py-0.5 text-[11px] font-semibold text-white">{d.asks.length}</span>
          </header>
          <p className="px-4 pt-3 text-[12.5px] text-ink-soft">Wai told them "Main apne physical avatar se discuss karke bataunga". Your answer goes into the intro, so Wai knows it next time.</p>
          <ul className="divide-y divide-rule">
            {d.asks.map((q) => (
              <li key={q.id} className="px-4 py-3">
                <p className="text-[12.5px]"><span className="font-semibold">{q.asker}</span>{q.store && <span className="text-ink-soft"> · {q.store}</span>} <span className="text-[11px] text-ink-faint">· {when(q.at)}</span></p>
                <p className="mt-0.5 whitespace-pre-wrap text-[13.5px]">{q.question}</p>
                <Form method="post" className="mt-2 space-y-2">
                  <input type="hidden" name="id" value={q.id} />
                  <textarea name="answer" rows={2} maxLength={2000} placeholder="Your answer (Wai will use it next time)…" className="input text-[13px]" />
                  {qres && qres.id === q.id && !qres.ok && <p className="text-[12px] text-bad">{qres.error}</p>}
                  <div className="flex gap-2">
                    <button name="intent" value="answer" className="btn-primary h-8 px-3 text-[12.5px]" disabled={nav.state !== "idle"}>Answer & add to intro</button>
                    <button name="intent" value="dismiss" className="btn-secondary h-8 px-3 text-[12.5px]" disabled={nav.state !== "idle"}>Dismiss</button>
                  </div>
                </Form>
              </li>
            ))}
          </ul>
        </section>
      )}
      {qres?.ok && <Notice tone="success">{qres.msg}</Notice>}

      <Form method="post" className="space-y-4 rounded-xl border border-rule bg-white p-4">
        <input type="hidden" name="intent" value="avatar" />
        <div>
          <h2 className="text-[13.5px] font-semibold">Your digital avatar</h2>
          <p className="mt-0.5 text-[12.5px] text-ink-soft">When it's on, Wai speaks as you in every store — to store owners and their teams — and calls each person by their own name. Only you (super admin) see this; with your own login Wai stays the normal assistant.</p>
        </div>
        <label className="flex cursor-pointer items-center justify-between gap-4">
          <span className="text-sm font-medium">Wai talks as my digital avatar</span>
          <input type="checkbox" name="on" checked={on} onChange={(e) => setOn(e.target.checked)} className="h-4 w-4 accent-[#05524a]" />
        </label>
        <label className="block">
          <span className="text-[12.5px] font-medium text-ink-soft">Your name (as Wai says it)</span>
          <input name="name" defaultValue={d.avatar.name} maxLength={80} className="input mt-1" />
        </label>
        <label className="block">
          <span className="flex items-center justify-between text-[12.5px] font-medium text-ink-soft">
            <span>About you</span><span className="text-ink-faint">{len.toLocaleString("en-IN")} / {d.avatar.max.toLocaleString("en-IN")}</span>
          </span>
          <textarea name="intro" defaultValue={d.avatar.intro} maxLength={d.avatar.max} rows={22} onChange={(e) => setLen(e.target.value.length)}
            placeholder={"Your story, family, friends, how the business started…\nAlso write what Wai must never tell."}
            className="input mt-1 min-h-[360px] text-[13px] leading-relaxed" />
        </label>
        <ul className="space-y-1 rounded-lg bg-paper px-3.5 py-3 text-[12px] text-ink-soft">
          <li>• Wai answers about you only when asked; it never brings personal things up on its own.</li>
          <li>• It never tells anyone a product's purchase price ("Main ye jankari aapko nahi de sakta").</li>
          <li>• Anything not written here, or any promise, comes to you as a question above.</li>
        </ul>
        {res && (res.ok ? <Notice tone="success">{res.msg}</Notice> : <Notice tone="error">{res.error}</Notice>)}
        <div className="flex items-center justify-between gap-3">
          <span className="text-[11.5px] text-ink-faint">{d.avatar.updatedAt ? `Last saved ${when(d.avatar.updatedAt)}` : "Not saved yet"}</span>
          <button className="btn-primary" disabled={nav.state !== "idle"}>{nav.state !== "idle" && nav.formData?.get("intent") === "avatar" ? "Saving…" : "Save"}</button>
        </div>
      </Form>

      {d.done.length > 0 && (
        <details className="rounded-xl border border-rule bg-white">
          <summary className="cursor-pointer list-none px-4 py-3 text-[13px] font-semibold">Answered questions ({d.done.length})</summary>
          <ul className="divide-y divide-rule border-t border-rule">
            {d.done.map((q) => (
              <li key={q.id} className="px-4 py-3 text-[13px]">
                <p><span className="font-medium">{q.asker}</span>{q.store && <span className="text-ink-soft"> · {q.store}</span>}: {q.question}</p>
                <p className="mt-1 text-ink-soft">↳ {q.answer}</p>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
