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
    }).from(aiUsage).where(gte(aiUsage.day, month)).groupBy(aiUsage.storeId),
  ]);
  const byStore = new Map(use.map((u) => [u.storeId, u]));
  const fallback = aiStoreIds();
  return json({
    ready: aiReady(),
    stores: rows.map((r) => ({
      id: r.id, name: r.name, owner: r.owner ?? "", active: r.active,
      on: r.ai?.on ?? fallback.includes(r.id), daily: r.ai?.daily ?? 0, monthly: r.ai?.monthly ?? 0,
      today: byStore.get(r.id)?.today ?? 0, month: byStore.get(r.id)?.month ?? 0, tokens: Number(byStore.get(r.id)?.tokens ?? 0),
    })),
  });
}

type Result = { ok: true; id: number; msg: string } | { ok: false; id: number; error: string };

export async function action({ request }: ActionFunctionArgs) {
  await requireSuperAdmin(request);
  const fd = await request.formData();
  const id = Number(fd.get("id"));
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
      <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search stores" className="input mb-3 max-w-xs" />
      <div className="overflow-hidden rounded-xl border border-rule bg-white">
        <div className="hidden grid-cols-[1.6fr_70px_110px_110px_1.2fr_90px] gap-3 border-b border-rule bg-paper-sunk px-4 py-2 text-[11.5px] font-semibold uppercase tracking-wide text-ink-soft md:grid">
          <span>Store</span><span>On</span><span>Per day</span><span>Per month</span><span>Used (today · this month)</span><span />
        </div>
        {list.map((s) => <Row key={s.id} s={s} res={res && res.id === s.id ? res : null} />)}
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
      </span>
      <span className="col-span-2 flex items-center justify-end gap-2 md:col-span-1">
        <button className="btn-primary h-8 px-3 text-[12.5px]" disabled={busy}>{busy ? "Saving…" : "Save"}</button>
      </span>
      {res && <span className={`col-span-2 text-[12px] md:col-span-6 ${res.ok ? "text-[#067647]" : "text-bad"}`}>{res.ok ? res.msg : res.error}</span>}
    </Form>
  );
}
