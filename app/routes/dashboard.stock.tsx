// Stock of the owner's own products, shared by all their stores: what's in hand, RTO parcels to check, new stock
// coming in, packing rates, and which store products take stock. See app/lib/stock.server.ts for the rules.
import type { ActionFunctionArgs, LoaderFunctionArgs, MetaFunction } from "@remix-run/node";
import { json } from "@remix-run/node";
import { Form, Link, useActionData, useLoaderData, useNavigation, useSearchParams } from "@remix-run/react";
import { useEffect, useMemo, useState } from "react";
import { requireViewer } from "~/lib/auth.server";
import {
  addBillFile, addItem, addModel, addPurchase, checkInReturns, removeBillFile, deleteItem, deleteModel, deletePurchase, linkableProducts, recheckReturn, renameItem, setBill, setLinks, setRate, setStyle, stockPage,
  type BillInput, type PackLine,
} from "~/lib/stock.server";
import { CONDITION_LABEL, LOT_STATES, PACK_KEYS, STYLE_LABEL, conditionsFor } from "~/lib/stock";
import type { LotState, PackKey, PackStyle, ReturnCondition } from "~/db/schema";

export const meta: MetaFunction = () => [{ title: "Stock · Growpefy" }];

async function owner(request: Request) {
  const v = await requireViewer(request);
  if (v.role === "admin") {
    const id = Number(new URL(request.url).searchParams.get("owner"));
    if (!id || v.staff) throw new Response("Not found", { status: 404 });
    return { ownerId: id, by: v.name, readOnly: false };
  }
  if (v.role !== "owner") throw new Response("Not found", { status: 404 });
  // A team member opens it with Stock (or Accounts view: read only; the dashboard guard refuses their saves)
  return { ownerId: v.userId, by: v.member?.name ?? v.name, readOnly: !!v.member && !v.member.perms.includes("stock") };
}

export async function loader({ request }: LoaderFunctionArgs) {
  const o = await owner(request);
  const tab = new URL(request.url).searchParams.get("tab") ?? "stock";
  const [page, products] = await Promise.all([stockPage(o.ownerId), tab === "setup" ? linkableProducts(o.ownerId) : Promise.resolve([])]);
  const ownerQ = new URL(request.url).searchParams.get("owner") ? `?owner=${o.ownerId}` : "";
  return json({ ...page, products, readOnly: o.readOnly, ownerQ });
}

const paise = (v: FormDataEntryValue | null) => Math.round(Number(String(v ?? "").replace(/[^0-9.]/g, "")) * 100);
const maybePaise = (v: FormDataEntryValue | null) => String(v ?? "").trim() === "" ? null : paise(v);
function billFrom(fd: FormData): BillInput {
  const t = (k: string) => String(fd.get(k) ?? "");
  return {
    supplier: t("supplier"), gstin: t("gstin"), invoiceNo: t("invoiceNo"), invoiceDate: t("invoiceDate"),
    taxablePaise: maybePaise(fd.get("taxable")), gstPaise: maybePaise(fd.get("gst")), billTotalPaise: maybePaise(fd.get("billTotal")),
    sharePct: Number(fd.get("share")) || 100, pending: fd.get("pending") === "on",
  };
}
const DAY = /^\d{4}-\d{2}-\d{2}$/;

export async function action({ request }: ActionFunctionArgs) {
  const o = await owner(request);
  const fd = await request.formData();
  const intent = String(fd.get("intent") ?? "");
  const day = (k: string) => { const d = String(fd.get(k) ?? ""); return DAY.test(d) ? d : new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10); };
  if (intent === "bill-file") {
    const f = fd.get("file");
    return json(await addBillFile(o.ownerId, Number(fd.get("id")), f instanceof File ? f : (null as unknown as File)).catch((e) => ({ error: e instanceof Error ? e.message : "Upload failed." })));
  }
  if (intent === "bill-file-remove") return json(await removeBillFile(o.ownerId, Number(fd.get("id")), Number(fd.get("n"))));
  if (intent === "check-in") {
    const marks = fd.getAll("mark").map((x) => { const [m, c, st] = String(x).split(":"); return { moveId: Number(m), condition: c as ReturnCondition, style: (st === "panni" ? "panni" : "box") as PackStyle }; }).filter((m) => m.moveId > 0);
    const n = await checkInReturns(o.ownerId, marks, o.by);
    return json({ ok: `${n} piece${n === 1 ? "" : "s"} checked in.` });
  }
  if (intent === "recheck") {
    const ok = await recheckReturn(o.ownerId, Number(fd.get("id")), String(fd.get("condition")) as ReturnCondition, o.by);
    return json(ok ? { ok: "Updated." } : { error: "This piece has already gone out again." });
  }
  if (intent === "purchase") {
    const lines = fd.getAll("line").map((x) => { const [item, model, qty, rate, state] = String(x).split("|"); return { itemId: Number(item), modelId: Number(model), qty: Math.round(Number(qty)), unitPaise: Math.round(Number(rate) * 100), state: (state || "raw") as LotState }; });
    const packs: PackLine[] = fd.getAll("pack").map((x) => { const [key, name, qty, per, amount] = String(x).split("|"); return { key: key as PackLine["key"], name, qty: Math.round(Number(qty)), perUnit: Math.round(Number(per) || 1), costPaise: Math.round(Number(amount) * 100) }; });
    const r = await addPurchase(o.ownerId, { receivedOn: day("receivedOn"), courierPaise: paise(fd.get("courier")), note: String(fd.get("note") ?? ""), lines, packs, bill: billFrom(fd) }, o.by);
    return json("error" in r ? { error: r.error } : { ok: "Stock added. Packing rates and orders since that day were worked out again." });
  }
  if (intent === "bill") {
    await setBill(o.ownerId, Number(fd.get("id")), billFrom(fd));
    return json({ ok: "Bill saved." });
  }
  if (intent === "delete-purchase") { await deletePurchase(o.ownerId, Number(fd.get("id"))); return json({ ok: "Purchase removed. Orders were worked out again." }); }
  if (intent === "rate") { await setRate(o.ownerId, String(fd.get("key")) as PackKey, paise(fd.get("rate")), day("from"), o.by); return json({ ok: "Rate saved." }); }
  if (intent === "style") { await setStyle(o.ownerId, String(fd.get("style")) as PackStyle, day("from"), o.by); return json({ ok: "Packing style saved." }); }
  if (intent === "item") {
    const name = String(fd.get("name") ?? "").trim();
    if (!name) return json({ error: "Give the product a name." });
    await addItem(o.ownerId, name, String(fd.get("models") ?? "").split(","));
    return json({ ok: "Product added." });
  }
  if (intent === "model") { await addModel(o.ownerId, Number(fd.get("itemId")), String(fd.get("name") ?? "")); return json({ ok: "Model added." }); }
  if (intent === "delete-item") return json(await deleteItem(o.ownerId, Number(fd.get("itemId"))));
  if (intent === "delete-model") return json(await deleteModel(o.ownerId, Number(fd.get("modelId"))));
  if (intent === "rename") { await renameItem(o.ownerId, Number(fd.get("itemId")), String(fd.get("name") ?? "")); return json({ ok: "Renamed." }); }
  if (intent === "links") {
    const picks = fd.getAll("link").map((x) => { const [s, c] = String(x).split(":"); return { storeId: Number(s), catalogItemId: Number(c) }; }).filter((p) => p.storeId && p.catalogItemId);
    await setLinks(o.ownerId, Number(fd.get("itemId")), picks);
    return json({ ok: "Products linked." });
  }
  return json({ error: "Unknown action" });
}

const inr = (p: number | null | undefined) => p == null ? "—" : `₹${(p / 100).toLocaleString("en-IN", { maximumFractionDigits: p % 100 ? 2 : 0 })}`;
const dayLabel = (d: string) => new Date(`${d}T12:00:00+05:30`).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" });
const when = (iso: string) => new Date(iso).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" });

type D = ReturnType<typeof useLoaderData<typeof loader>>;
const TABS = [
  { id: "stock", label: "Stock" },
  { id: "rto", label: "RTO check-in" },
  { id: "purchases", label: "New stock" },
  { id: "packing", label: "Packing" },
  { id: "setup", label: "Products" },
];

export default function Stock() {
  const d = useLoaderData<typeof loader>();
  const res = useActionData<typeof action>();
  const [sp, setSp] = useSearchParams();
  const tab = sp.get("tab") ?? "stock";
  const go = (t: string) => { const n = new URLSearchParams(sp); n.set("tab", t); setSp(n, { replace: true }); };
  const pending = d.pending.reduce((a, p) => a + p.pieces.length, 0);
  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-[22px] font-bold">Stock</h1>
        <p className="text-[13px] text-ink-soft">One stock for all your stores. Pieces go out in this order: RTO parcels back at the warehouse (after they are checked), then new stock, oldest first. RTO in transit is not counted until it is back.</p>
      </div>
      <div className="flex flex-wrap gap-1.5">
        {TABS.map((t) => (
          <button key={t.id} type="button" onClick={() => go(t.id)}
            className={`inline-flex h-9 items-center gap-1.5 rounded-full px-4 text-[13px] font-semibold ${tab === t.id ? "bg-[#0e1714] text-white" : "bg-white text-ink ring-1 ring-rule hover:bg-paper"}`}>
            {t.label}
            {t.id === "rto" && pending > 0 && <span className="rounded-full bg-[#d92d20] px-1.5 text-[11px] text-white">{pending}</span>}
          </button>
        ))}
      </div>
      {res && "ok" in res && <p className="rounded-lg bg-[#ecfdf3] px-3 py-2 text-[13px] text-[#067647]">{res.ok}</p>}
      {res && "error" in res && <p className="rounded-lg bg-[#fef3f2] px-3 py-2 text-[13px] text-[#b42318]">{res.error}</p>}
      {!d.items.length && tab !== "setup" && (
        <div className="panel p-5 text-[13.5px]">
          Start by adding your product (e.g. <b>CiberModa Watch</b>) with its models (T500, S8 Pro) and linking the store products to it.{" "}
          <button type="button" onClick={() => go("setup")} className="font-semibold text-pine underline">Add product</button>
        </div>
      )}
      {tab === "stock" && <Checklist d={d} go={go} />}
      {tab === "stock" && <Overview d={d} go={go} />}
      {tab === "rto" && <CheckIn d={d} />}
      {tab === "purchases" && <Purchases d={d} />}
      {tab === "packing" && <Packing d={d} />}
      {tab === "setup" && <Setup d={d} />}
    </div>
  );
}

// Shown until the stock is set up: what to do, in order
function Checklist({ d, go }: { d: D; go: (t: string) => void }) {
  const rated = d.pack.rates.filter((r) => r.now > 0).length;
  const steps = [
    { done: d.items.length > 0 && d.items.every((i) => i.models.length > 0), tab: "setup", title: "Add the product and its models",
      note: d.items.length > 1 ? `You have ${d.items.length} products. Keep one (e.g. CiberModa Watch) and delete the extra ones in Products.` : "e.g. CiberModa Watch, with models T500, S8 Pro." },
    { done: d.items.length > 0 && d.items.every((i) => i.links.length > 0), tab: "setup", title: "Tick the store products that are this product", note: "In Products, tick the CiberModa products of every store and press Save links." },
    { done: rated >= 3, tab: "packing", title: "Set the packing rates", note: "Label, outer box, inner box, heat-gun panni, courier panni: type the rate and press Set." },
    { done: d.purchases.length > 0, tab: "purchases", title: "Add the stock you have today", note: "In New stock: today's date, note \"Opening stock\", each model with its quantity and rate." },
  ];
  if (steps.every((x) => x.done)) return null;
  return (
    <div className="panel p-4">
      <h2 className="text-[15px] font-bold">Set up stock: 4 steps</h2>
      <ol className="mt-2 space-y-2">
        {steps.map((x, i) => (
          <li key={i} className="flex items-start gap-3">
            <span className={`mt-0.5 grid h-6 w-6 shrink-0 place-items-center rounded-full text-[12px] font-bold ${x.done ? "bg-[#067647] text-white" : "bg-paper text-ink ring-1 ring-rule"}`}>{x.done ? "✓" : i + 1}</span>
            <div className="min-w-0 flex-1">
              <p className={`text-[13.5px] font-semibold ${x.done ? "text-ink-faint line-through" : ""}`}>{x.title}</p>
              {!x.done && <p className="text-[12.5px] text-ink-soft">{x.note}</p>}
            </div>
            {!x.done && <button type="button" onClick={() => go(x.tab)} className="btn-secondary h-8 shrink-0 px-3 text-[12.5px]">Open</button>}
          </li>
        ))}
      </ol>
    </div>
  );
}

function Overview({ d, go }: { d: D; go: (t: string) => void }) {
  return (
    <div className="space-y-4">
      {d.items.map((it) => (
        <div key={it.id} className="panel p-4">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="text-[17px] font-bold">{it.name}</h2>
            <span className="text-[12.5px] text-ink-soft">{it.shipped} pieces sent out since stock began{it.perDay > 0 ? ` · ${it.perDay}/day lately${it.daysLeft != null ? ` · lasts ~${it.daysLeft} days` : ""}` : ""}</span>
          </div>
          <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
            <Stat label="New stock in hand" value={String(it.newLeft)} note={`${it.newRaw} not packed · ${it.newBox} box · ${it.newPanni} panni${it.startRto ? ` · ${it.startRto} RTO` : ""} · ${inr(it.newValue)}`} tone="pine" />
            <Stat label="RTO ready to send" value={String(it.readyBox + it.readyPanni)} note={`${it.readyBox} box · ${it.readyPanni} panni · worth ${inr(it.readyValue)}`} tone="blue" />
            <Stat label="With the courier" value={String(it.withCourier)} note="shipped, not delivered or back yet" tone="plain" />
            <Stat label="RTO to check" value={String(it.waiting)} note={it.waiting ? "back at the warehouse, not checked yet" : "nothing waiting"} tone={it.waiting ? "amber" : "plain"} onClick={it.waiting ? () => go("rto") : undefined} />
            <Stat label="Lost" value={String(it.damaged + it.stolen)} note={`${it.damaged} product damaged · ${it.stolen} stolen · ${inr(it.damagedValue + it.stolenValue)}`} tone={it.damaged + it.stolen ? "red" : "plain"} />
          </div>
          {it.short > 0 && (
            <p className="mt-3 rounded-lg bg-[#fffaeb] px-3 py-2 text-[12.5px] text-[#93370d]">
              {it.short} piece{it.short === 1 ? "" : "s"} went out with no stock entered. Add the purchase they came from in <b>New stock</b> (with its date) and they will be worked out again.
            </p>
          )}
          <div className="mt-3 overflow-x-auto">
            <table className="w-full min-w-[420px] text-[13px]">
              <thead><tr className="text-left text-[11.5px] uppercase tracking-wide text-ink-faint"><th className="py-1.5">Model</th><th className="py-1.5 text-right">Bought</th><th className="py-1.5 text-right">In hand</th><th className="py-1.5 text-right">Value</th></tr></thead>
              <tbody className="divide-y divide-rule">
                {it.models.map((m) => (
                  <tr key={m.id}><td className="py-1.5 font-semibold">{m.name}</td><td className="py-1.5 text-right">{m.bought}</td><td className="py-1.5 text-right font-semibold">{m.left}</td><td className="py-1.5 text-right">{inr(m.value)}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
          {!it.links.length && <p className="mt-2 text-[12.5px] text-[#b42318]">No store product is linked yet, so orders don't take stock. Link them in Products.</p>}
        </div>
      ))}
      {d.recent.length > 0 && <Recent d={d} />}
    </div>
  );
}

function Stat({ label, value, note, tone, onClick }: { label: string; value: string; note: string; tone: "pine" | "blue" | "amber" | "red" | "plain"; onClick?: () => void }) {
  const c = { pine: "bg-[#ecfdf3] text-[#067647]", blue: "bg-[#eff8ff] text-[#175cd3]", amber: "bg-[#fffaeb] text-[#b54708]", red: "bg-[#fef3f2] text-[#b42318]", plain: "bg-paper text-ink" }[tone];
  const body = (<><p className="text-[12px] font-semibold opacity-80">{label}</p><p className="text-[24px] font-bold leading-tight">{value}</p><p className="text-[11.5px] opacity-80">{note}</p></>);
  return onClick ? <button type="button" onClick={onClick} className={`rounded-xl p-3 text-left ${c}`}>{body}</button> : <div className={`rounded-xl p-3 ${c}`}>{body}</div>;
}

function Recent({ d }: { d: D }) {
  const busy = useNavigation().state !== "idle";
  const [q, setQ] = useState("");
  const qq = q.trim().toLowerCase();
  const rows = d.recent.filter((r) => !qq || [r.customer, r.city, r.order, r.awb, r.phone4, r.item].filter(Boolean).join(" ").toLowerCase().includes(qq));
  return (
    <div className="panel p-4">
      <h2 className="text-[15px] font-bold">RTO pieces checked</h2>
      <p className="text-[12.5px] text-ink-soft">A stolen or damaged piece can be changed until it goes out again (e.g. it was found). Box empty? Find the customer here and change it to Stolen.</p>
      <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search name, city, order no. or AWB" className="input mt-2 h-9 w-full max-w-sm" />
      <div className="mt-2 overflow-x-auto">
        <table className="w-full min-w-[640px] text-[12.5px]">
          <thead><tr className="text-left text-[11px] uppercase tracking-wide text-ink-faint"><th className="py-1.5">Checked</th><th>Customer</th><th>Piece</th><th>Condition</th><th>Re-pack</th><th>Status</th><th></th></tr></thead>
          <tbody className="divide-y divide-rule">
            {rows.slice(0, qq ? 300 : 100).map((r) => (
              <tr key={r.id}>
                <td className="py-1.5">{when(r.at)}<span className="block text-ink-faint">{r.by}</span></td>
                <td><span className="font-semibold">{r.customer ?? "—"}</span>{r.city ? ` · ${r.city}` : ""}<span className="block text-ink-faint">{[r.order, r.awb].filter(Boolean).join(" · ")}</span></td>
                <td>{r.item}{r.model ? ` · ${r.model}` : ""}<span className="block text-ink-faint">{r.style === "panni" ? "Panni" : "Box"} · {inr(r.productPaise)}</span></td>
                <td className={r.condition === "stolen" || r.condition === "product_damaged" ? "font-semibold text-[#b42318]" : ""}>{CONDITION_LABEL[r.condition]}</td>
                <td>{r.repackStyle ? `${r.repackStyle === "panni" ? "Panni" : "Box"} · ${inr(r.repackPaise)}` : "—"}</td>
                <td>{r.counted ? "In opening count" : r.used ? "Sent again" : r.repackStyle ? "Ready" : "Lost"}</td>
                <td className="text-right">
                  {!r.used && (
                    <Form method="post" className="inline-flex gap-1">
                      <input type="hidden" name="intent" value="recheck" /><input type="hidden" name="id" value={r.id} />
                      <select name="condition" defaultValue={r.condition} className="h-7 rounded-md border border-rule px-1 text-[12px]">
                        {conditionsFor((r.style ?? "box") as PackStyle).map((c) => <option key={c} value={c}>{CONDITION_LABEL[c]}</option>)}
                      </select>
                      <button disabled={busy} className="btn-secondary h-7 px-2 text-[12px]">Change</button>
                    </Form>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function CheckIn({ d }: { d: D }) {
  const busy = useNavigation().state !== "idle";
  const [marks, setMarks] = useState<Record<number, ReturnCondition>>({});
  const [styles, setStyles] = useState<Record<number, PackStyle>>({});
  const styleOf = (x: { moveId: number; style: PackStyle | null }): PackStyle => x.style ?? styles[x.moveId] ?? "box";
  useEffect(() => { setMarks({}); setStyles({}); }, [d.pending.length]);
  const item = (id: number) => d.items.find((i) => i.id === id)?.name ?? "?";
  const model = (id: number | null) => (id ? d.models.find((m) => m.id === id)?.name : null) ?? null;
  const all = d.pending.flatMap((p) => p.pieces);
  const cond = (id: number): ReturnCondition => marks[id] ?? "ok";
  // The stock manager's summary: panni / box, how many damaged, and what they become after re-packing
  const sum = useMemo(() => {
    const panni = all.filter((x) => styleOf(x) === "panni"), box = all.filter((x) => styleOf(x) !== "panni");
    const inner = panni.filter((x) => cond(x.moveId) === "inner_damaged").length, outer = box.filter((x) => cond(x.moveId) === "outer_damaged").length;
    const lost = all.filter((x) => ["product_damaged", "stolen"].includes(cond(x.moveId)));
    const okPanni = panni.filter((x) => cond(x.moveId) === "ok").length;
    const toBox = box.filter((x) => ["ok", "outer_damaged"].includes(cond(x.moveId))).length + inner;
    return { panni: panni.length, box: box.length, inner, outer, damaged: lost.filter((x) => cond(x.moveId) === "product_damaged").length, stolen: lost.filter((x) => cond(x.moveId) === "stolen").length, okPanni, toBox };
  }, [all, marks, styles]); // eslint-disable-line react-hooks/exhaustive-deps
  const r = d.pack.repack;
  if (!all.length) return <div className="panel p-5 text-[13.5px] text-ink-soft">No RTO parcel is waiting to be checked. Parcels show here once the courier marks them returned (RTO in transit is not here yet).</div>;
  return (
    <Form method="post" className="space-y-4">
      <input type="hidden" name="intent" value="check-in" />
      {all.map((x) => <input key={x.moveId} type="hidden" name="mark" value={`${x.moveId}:${cond(x.moveId)}:${styleOf(x)}`} />)}
      <div className="panel p-4">
        <p className="text-[14px] font-bold">{all.length} piece{all.length === 1 ? "" : "s"} back from RTO</p>
        <div className="mt-2 grid gap-2 text-[13px] sm:grid-cols-2">
          <p className="rounded-lg bg-paper px-3 py-2"><b>Panni: {sum.panni}</b> · {sum.inner} inner box damaged</p>
          <p className="rounded-lg bg-paper px-3 py-2"><b>Box: {sum.box}</b> · {sum.outer} outer box damaged</p>
        </div>
        <p className="mt-2 text-[13px]">After re-packing: <b>{sum.toBox} box</b> and <b>{sum.okPanni} panni</b> ready to send{sum.damaged + sum.stolen ? <>; <b className="text-[#b42318]">{sum.damaged} product damaged, {sum.stolen} stolen</b> (a loss)</> : ""}.</p>
        <p className="mt-1 text-[12px] text-ink-soft">Re-pack cost today: box good {inr(r.box_ok)} (label) · box damaged {inr(r.box_outer)} (outer box + label) · panni good {inr(r.panni_ok)} (courier panni + label) · panni with inner box damaged {inr(r.panni_inner)} (goes in an outer box + label).</p>
        <div className="mt-3 flex flex-wrap gap-2">
          <button disabled={busy} className="btn-primary h-10 px-5">{busy ? "Saving…" : `Save ${all.length} piece${all.length === 1 ? "" : "s"}`}</button>
          <button type="button" onClick={() => setMarks({})} className="btn-secondary h-10 px-4">Mark all good</button>
        </div>
      </div>
      <ul className="space-y-2">
        {d.pending.map((p) => (
          <li key={p.orderId} className="panel p-3">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <p className="text-[13.5px] font-semibold"><Link to={`/dashboard/orders/${encodeURIComponent(p.orderId)}`} className="hover:underline">{p.name.replace(/^#/, "")}</Link> · {p.customer}<span className="font-normal text-ink-faint"> · {p.city} · {p.store}</span></p>
              <span className="text-[11.5px] text-ink-faint">{p.courier ?? ""} {p.awb ?? ""}{p.at ? ` · back ${when(p.at)}` : ""}</span>
            </div>
            {p.pieces.map((x) => (
              <div key={x.moveId} className="mt-2">
                {x.style ? (
                  <p className="text-[12.5px] text-ink-soft">{item(x.itemId)}{model(x.modelId) ? ` · ${model(x.modelId)}` : ""} · packed in <b>{x.style === "panni" ? "panni" : "box"}</b></p>
                ) : (
                  <div className="flex flex-wrap items-center gap-1.5 text-[12.5px] text-ink-soft">
                    {item(x.itemId)} · sent before stock began, how was it packed?
                    {(["box", "panni"] as PackStyle[]).map((st) => (
                      <button key={st} type="button" onClick={() => { setStyles((m) => ({ ...m, [x.moveId]: st })); setMarks((m) => { const n = { ...m }; delete n[x.moveId]; return n; }); }}
                        className={`h-7 rounded-full px-3 text-[12px] font-semibold ring-1 ${styleOf(x) === st ? "bg-[#0e1714] text-white ring-[#0e1714]" : "bg-white text-ink ring-rule"}`}>{st === "box" ? "Box" : "Panni"}</button>
                    ))}
                  </div>
                )}
                <div className="mt-1 flex flex-wrap gap-1.5">
                  {conditionsFor(styleOf(x)).map((c) => (
                    <button key={c} type="button" onClick={() => setMarks((m) => ({ ...m, [x.moveId]: c }))}
                      className={`h-8 rounded-full px-3 text-[12px] font-semibold ring-1 ${cond(x.moveId) === c
                        ? c === "ok" ? "bg-[#067647] text-white ring-[#067647]" : c === "stolen" || c === "product_damaged" ? "bg-[#b42318] text-white ring-[#b42318]" : "bg-[#b54708] text-white ring-[#b54708]"
                        : "bg-white text-ink ring-rule"}`}>{CONDITION_LABEL[c]}</button>
                  ))}
                </div>
              </div>
            ))}
          </li>
        ))}
      </ul>
    </Form>
  );
}

const PACK_CHOICES: { key: string; label: string; per: number }[] = [
  ...PACK_KEYS.map((k) => ({ key: k.key as string, label: k.label, per: k.key === "label" ? 400 : 1 })),
  { key: "other", label: "Other (tape etc., not a per-parcel cost)", per: 1 },
];
const num = (v: string) => Number(v) || 0;

function Purchases({ d }: { d: D }) {
  const busy = useNavigation().state !== "idle";
  const first = d.models[0];
  type L = { key: number; model: string; qty: string; rate: string; state: LotState };
  type K = { key: number; kind: string; name: string; qty: string; per: string; amount: string };
  const blank = (k: number): L => ({ key: k, model: first ? `${first.itemId}|${first.id}` : "", qty: "", rate: "", state: "raw" });
  const blankK = (k: number): K => ({ key: k, kind: "meesho_panni", name: "Courier panni (Meesho)", qty: "", per: "1", amount: "" });
  const [lines, setLines] = useState<L[]>([]);
  const [packs, setPacks] = useState<K[]>([]);
  const [courier, setCourier] = useState("");
  const [billOpen, setBillOpen] = useState(false);
  const [confirmDel, setConfirmDel] = useState<number | null>(null);
  const [editBill, setEditBill] = useState<number | null>(null);
  const goods = lines.reduce((a, l) => a + num(l.qty) * num(l.rate), 0);
  const packValue = packs.reduce((a, x) => a + num(x.amount), 0);
  const value = goods + packValue;
  const tr = num(courier);
  const share = (v: number) => (value > 0 ? (tr * v) / value : 0);
  const any = lines.some((l) => num(l.qty) > 0) || packs.some((x) => num(x.qty) > 0);
  useEffect(() => { setLines([]); setPacks([]); setCourier(""); setBillOpen(false); }, [d.purchases.length]); // eslint-disable-line react-hooks/exhaustive-deps
  const itemName = (id: number) => d.items.find((i) => i.id === id)?.name ?? "";
  const input = "mt-1 h-10 w-full rounded-lg border border-rule px-2 text-[14px]";
  return (
    <div className="space-y-4">
      {!d.readOnly && (
        <Form method="post" className="panel space-y-3 p-4">
          <input type="hidden" name="intent" value="purchase" />
          <h2 className="text-[15px] font-bold">Add new stock</h2>
          <p className="text-[12.5px] text-ink-soft">One entry for one delivery: products and/or packing material. Prices are your share, <b>before GST</b> (the GST is claimed back). The transport charge is shared by value, so a watch takes more of it than a panni. Packing material sets the packing rate from this day.</p>
          <div className="grid gap-3 sm:grid-cols-3">
            <label className="text-[12.5px] font-semibold">Received on<input type="date" name="receivedOn" defaultValue={d.today} max={d.today} className={input} required /></label>
            <label className="text-[12.5px] font-semibold">Transport (₹, your share)<input name="courier" inputMode="decimal" value={courier} onChange={(e) => setCourier(e.target.value.replace(/[^0-9.]/g, ""))} placeholder="Porter + courier" className={input} /></label>
            <label className="text-[12.5px] font-semibold">Note<input name="note" placeholder="e.g. Half of the bill, other half in the other account" className={input} /></label>
          </div>

          <div className="space-y-2">
            <p className="text-[12.5px] font-bold uppercase tracking-wide text-ink-faint">Products</p>
            {lines.map((l, i) => (
              <div key={l.key} className="grid grid-cols-[1fr_80px_100px_32px] items-end gap-2 sm:grid-cols-[1fr_200px_80px_100px_32px]">
                <label className="text-[12px] font-semibold">Model
                  <select value={l.model} onChange={(e) => setLines((x) => x.map((y, j) => j === i ? { ...y, model: e.target.value } : y))} className={input}>
                    {d.models.map((m) => <option key={m.id} value={`${m.itemId}|${m.id}`}>{itemName(m.itemId)} · {m.name}</option>)}
                  </select>
                </label>
                <label className="col-span-4 text-[12px] font-semibold sm:col-span-1">Condition
                  <select value={l.state} onChange={(e) => setLines((x) => x.map((y, j) => j === i ? { ...y, state: e.target.value as LotState } : y))} className={`${input} text-[13px]`}>
                    {LOT_STATES.map((st) => <option key={st.id} value={st.id}>{st.label}</option>)}
                  </select>
                </label>
                <label className="text-[12px] font-semibold">Qty<input inputMode="numeric" value={l.qty} onChange={(e) => setLines((x) => x.map((y, j) => j === i ? { ...y, qty: e.target.value.replace(/\D/g, "") } : y))} className={input} /></label>
                <label className="text-[12px] font-semibold">Rate (₹/pc)<input inputMode="decimal" value={l.rate} onChange={(e) => setLines((x) => x.map((y, j) => j === i ? { ...y, rate: e.target.value.replace(/[^0-9.]/g, "") } : y))} className={input} /></label>
                <button type="button" onClick={() => setLines((x) => x.filter((_, j) => j !== i))} className="h-10 text-[18px] text-ink-faint" title="Remove">×</button>
                {num(l.qty) > 0 && l.model && <input type="hidden" name="line" value={`${l.model}|${num(l.qty)}|${num(l.rate)}|${l.state}`} />}
              </div>
            ))}
            {d.models.length > 0
              ? <button type="button" onClick={() => setLines((x) => [...x, blank(Date.now())])} className="text-[13px] font-semibold text-pine">+ Product model</button>
              : <p className="text-[12.5px] text-ink-soft">Add a product and its models in Products to enter product stock.</p>}
          </div>

          <div className="space-y-2">
            <p className="text-[12.5px] font-bold uppercase tracking-wide text-ink-faint">Packing material</p>
            {packs.map((x, i) => {
              const set = (patch: Partial<K>) => setPacks((a) => a.map((y, j) => j === i ? { ...y, ...patch } : y));
              const pieces = num(x.qty) * Math.max(1, num(x.per));
              const each = pieces ? (num(x.amount) + share(num(x.amount))) / pieces : 0;
              return (
                <div key={x.key} className="grid grid-cols-2 items-end gap-2 sm:grid-cols-[1fr_1fr_80px_90px_110px_32px]">
                  <label className="text-[12px] font-semibold">Material
                    <select value={x.kind} onChange={(e) => { const c = PACK_CHOICES.find((k) => k.key === e.target.value)!; set({ kind: c.key, name: c.key === "other" ? "" : c.label, per: String(c.per) }); }} className={`${input} text-[13px]`}>
                      {PACK_CHOICES.map((k) => <option key={k.key} value={k.key}>{k.label}</option>)}
                    </select>
                  </label>
                  <label className="text-[12px] font-semibold">Name on bill<input value={x.name} onChange={(e) => set({ name: e.target.value })} placeholder="e.g. Self adhesive tape" className={input} /></label>
                  <label className="text-[12px] font-semibold">Qty<input inputMode="numeric" value={x.qty} onChange={(e) => set({ qty: e.target.value.replace(/\D/g, "") })} placeholder="rolls / pcs" className={input} /></label>
                  <label className="text-[12px] font-semibold">Pcs per unit<input inputMode="numeric" value={x.per} onChange={(e) => set({ per: e.target.value.replace(/\D/g, "") })} title="A label roll has 400 labels" className={input} /></label>
                  <label className="text-[12px] font-semibold">Amount (₹)<input inputMode="decimal" value={x.amount} onChange={(e) => set({ amount: e.target.value.replace(/[^0-9.]/g, "") })} placeholder="before GST" className={input} /></label>
                  <button type="button" onClick={() => setPacks((a) => a.filter((_, j) => j !== i))} className="h-10 text-[18px] text-ink-faint" title="Remove">×</button>
                  {pieces > 0 && x.kind !== "other" && <p className="col-span-2 -mt-1 text-[11.5px] text-ink-soft sm:col-span-6">{pieces.toLocaleString("en-IN")} pcs · ₹{each.toFixed(2)} each with transport → new {PACK_CHOICES.find((k) => k.key === x.kind)?.label.toLowerCase()} rate</p>}
                  {num(x.qty) > 0 && x.name.trim() && <input type="hidden" name="pack" value={`${x.kind}|${x.name.replace(/\|/g, " ")}|${num(x.qty)}|${Math.max(1, num(x.per))}|${num(x.amount)}`} />}
                </div>
              );
            })}
            <button type="button" onClick={() => setPacks((a) => [...a, blankK(Date.now())])} className="text-[13px] font-semibold text-pine">+ Packing material</button>
          </div>

          <div className="rounded-lg border border-rule">
            <button type="button" onClick={() => setBillOpen((o) => !o)} className="flex w-full items-center justify-between px-3 py-2.5 text-left text-[13.5px] font-semibold">
              Supplier's bill (for your CA, input tax credit) <span className="text-ink-faint">{billOpen ? "−" : "+"}</span>
            </button>
            {billOpen && <BillFields />}
          </div>

          <div className="rounded-lg bg-paper px-3 py-2 text-[13px]">
            Goods ₹{value.toLocaleString("en-IN", { maximumFractionDigits: 2 })} + transport ₹{tr.toLocaleString("en-IN")} = <b>₹{(value + tr).toLocaleString("en-IN", { maximumFractionDigits: 2 })}</b> (before GST)
            {lines.filter((l) => num(l.qty) > 0).map((l) => { const m = d.models.find((x) => `${x.itemId}|${x.id}` === l.model); const t = share(num(l.qty) * num(l.rate)) / num(l.qty); return <span key={l.key} className="block text-[12px] text-ink-soft">{m?.name}: ₹{num(l.rate).toFixed(2)} + ₹{t.toFixed(2)} transport = <b>₹{(num(l.rate) + t).toFixed(2)}</b> per piece</span>; })}
          </div>
          <button disabled={busy || !any} className="btn-primary h-10 px-5">{busy ? "Saving…" : "Add stock"}</button>
        </Form>
      )}
      <div className="panel p-4">
        <h2 className="text-[15px] font-bold">Stock received</h2>
        {!d.purchases.length && <p className="mt-1 text-[13px] text-ink-soft">Nothing yet.</p>}
        <ul className="mt-2 divide-y divide-rule">
          {d.purchases.map((p) => (
            <li key={p.id} className="py-2.5 text-[13px]">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <p className="font-semibold">{dayLabel(p.receivedOn)}{p.pieces ? ` · ${p.pieces} pieces` : ""} · {inr(p.value)}{p.note ? <span className="font-normal text-ink-soft"> · {p.note}</span> : ""}</p>
                {!d.readOnly && (
                  <Form method="post" className="inline">
                    <input type="hidden" name="intent" value="delete-purchase" /><input type="hidden" name="id" value={p.id} />
                    {confirmDel === p.id
                      ? <span className="inline-flex gap-1"><button disabled={busy} className="h-7 rounded-md bg-[#b42318] px-2 text-[12px] font-semibold text-white">Yes, remove</button><button type="button" onClick={() => setConfirmDel(null)} className="btn-secondary h-7 px-2 text-[12px]">No</button></span>
                      : <button type="button" onClick={() => setConfirmDel(p.id)} className="text-[12px] text-ink-faint hover:text-[#b42318]">Remove</button>}
                  </Form>
                )}
              </div>
              {p.lines.map((l, i) => (
                <p key={i} className="text-[12.5px] text-ink-soft">{l.item} · <b className="text-ink">{l.model}</b> · {LOT_STATES.find((x) => x.id === l.state)?.label ?? ""} · {l.qty} × {inr(l.unitPaise)} + {inr(l.courierEachPaise)} transport · <b className="text-ink">{l.left} left</b></p>
              ))}
              {p.packs.map((x, i) => (
                <p key={`k${i}`} className="text-[12.5px] text-ink-soft">{x.name} · {x.qty}{x.perUnit > 1 ? ` × ${x.perUnit} pcs` : ""} · {inr(x.costPaise)} + {inr(x.transportPaise)} transport{x.key !== "other" ? <> · <b className="text-ink">{inr(x.eachPaise)} each</b></> : " · shared by every parcel"}</p>
              ))}
              <BillLine b={p.bill} />
              {(p.bill.files.length > 0 || !d.readOnly) && (
                <div className="mt-1 flex flex-wrap items-center gap-2 text-[12.5px]">
                  {p.bill.files.map((f) => (
                    <span key={f.n} className="inline-flex items-center gap-1.5 rounded-full bg-pine-tint/60 px-2.5 py-1">
                      <a href={`/dashboard/stock/bill/${p.id}/${f.n}${d.ownerQ}`} className="font-semibold text-pine underline" download>⬇ {f.name}</a>
                      {!d.readOnly && <Form method="post" className="inline"><input type="hidden" name="intent" value="bill-file-remove" /><input type="hidden" name="id" value={p.id} /><input type="hidden" name="n" value={f.n} /><button className="text-ink-faint hover:text-[#b42318]" title="Remove this file">×</button></Form>}
                    </span>
                  ))}
                  {!d.readOnly && (
                    <Form method="post" encType="multipart/form-data" className="inline-flex items-center gap-1.5">
                      <input type="hidden" name="intent" value="bill-file" /><input type="hidden" name="id" value={p.id} />
                      <label className="cursor-pointer font-semibold text-pine">+ Attach bill (PDF / photo)
                        <input type="file" name="file" accept="application/pdf,image/jpeg,image/png,image/webp" className="sr-only" onChange={(e) => e.currentTarget.form?.requestSubmit()} />
                      </label>
                    </Form>
                  )}
                </div>
              )}
              <p className="text-[11.5px] text-ink-faint">Transport {inr(p.courierPaise)}{p.by ? ` · added by ${p.by}` : ""}
                {!d.readOnly && <button type="button" onClick={() => setEditBill(editBill === p.id ? null : p.id)} className="ml-2 font-semibold text-pine">{p.bill.invoiceNo ? "Edit bill" : "Add bill details"}</button>}
              </p>
              {editBill === p.id && (
                <Form method="post" className="mt-2 rounded-lg border border-rule" onSubmit={() => setEditBill(null)}>
                  <input type="hidden" name="intent" value="bill" /><input type="hidden" name="id" value={p.id} />
                  <BillFields b={p.bill} />
                  <div className="px-3 pb-3"><button disabled={busy} className="btn-primary h-9 px-4 text-[13px]">Save bill</button></div>
                </Form>
              )}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

type Bill = D["purchases"][number]["bill"];
const rs = (p: number | null | undefined) => (p == null ? "" : String(p / 100));
function BillFields({ b }: { b?: Bill }) {
  const input = "mt-1 h-9 w-full rounded-lg border border-rule px-2 text-[13.5px]";
  return (
    <div className="grid gap-2 p-3 sm:grid-cols-3">
      <label className="text-[12px] font-semibold">Supplier<input name="supplier" defaultValue={b?.supplier ?? ""} className={input} /></label>
      <label className="text-[12px] font-semibold">Supplier GSTIN<input name="gstin" defaultValue={b?.gstin ?? ""} className={input} /></label>
      <label className="text-[12px] font-semibold">Invoice no.<input name="invoiceNo" defaultValue={b?.invoiceNo ?? ""} className={input} /></label>
      <label className="text-[12px] font-semibold">Invoice date<input type="date" name="invoiceDate" defaultValue={b?.invoiceDate ?? ""} className={input} /></label>
      <label className="text-[12px] font-semibold">Full bill total (₹, with GST)<input name="billTotal" inputMode="decimal" defaultValue={rs(b?.total)} className={input} /></label>
      <label className="text-[12px] font-semibold">Your share (%)<input name="share" inputMode="numeric" defaultValue={b?.share ?? 100} className={input} /></label>
      <label className="text-[12px] font-semibold">Your taxable value (₹)<input name="taxable" inputMode="decimal" defaultValue={rs(b?.taxable)} className={input} /></label>
      <label className="text-[12px] font-semibold">Your GST (₹)<input name="gst" inputMode="decimal" defaultValue={rs(b?.gst)} className={input} /></label>
      <label className="flex items-center gap-2 self-end pb-2 text-[12.5px] font-semibold"><input type="checkbox" name="pending" defaultChecked={b?.pending ?? false} /> Bill not received yet</label>
    </div>
  );
}
function BillLine({ b }: { b: Bill }) {
  if (!b.invoiceNo && !b.supplier && !b.pending) return null;
  return (
    <p className={`mt-0.5 rounded-md px-2 py-1 text-[12px] ${b.pending ? "bg-[#fffaeb] text-[#93370d]" : "bg-[#f0f9ff] text-[#065986]"}`}>
      {b.pending ? "Bill pending · " : "Bill · "}{[b.supplier, b.gstin && `GSTIN ${b.gstin}`, b.invoiceNo && `Inv ${b.invoiceNo}`, b.invoiceDate && dayLabel(b.invoiceDate)].filter(Boolean).join(" · ")}
      {b.taxable != null && <> · taxable {inr(b.taxable)}</>}{b.gst != null && <> · GST {inr(b.gst)}</>}
      {b.total != null && <> · full bill {inr(b.total)}{b.share < 100 ? ` (your share ${b.share}%)` : ""}</>}
    </p>
  );
}

function Packing({ d }: { d: D }) {
  const busy = useNavigation().state !== "idle";
  const P = d.pack;
  return (
    <div className="space-y-4">
      {P.ledger.length > 0 && (
        <div className="panel p-4">
          <h2 className="text-[15px] font-bold">Packing cost per order</h2>
          <p className="text-[12.5px] text-ink-soft">Each lot of packing (with its share of transport) is charged order by order: its cost ÷ the orders it covers. The oldest lot is used first; when it runs out the next one takes over.</p>
          <div className="mt-2 overflow-x-auto">
            <table className="w-full min-w-[560px] text-[13px]">
              <thead><tr className="text-left text-[11.5px] uppercase tracking-wide text-ink-faint"><th className="py-1.5">Material</th><th className="py-1.5">Came on</th><th className="py-1.5 text-right">Cost</th><th className="py-1.5 text-right">Covers</th><th className="py-1.5 text-right">Used</th><th className="py-1.5 text-right">Left</th><th className="py-1.5 text-right">Per order</th></tr></thead>
              <tbody className="divide-y divide-rule">
                {P.ledger.map((q) => {
                  const low = q.left <= Math.max(30, q.covers * 0.15);
                  return (
                    <tr key={q.id}>
                      <td className="py-1.5 font-semibold">{q.label}</td>
                      <td className="py-1.5 text-ink-soft">{dayLabel(q.on)}</td>
                      <td className="py-1.5 text-right">{inr(q.spend)}</td>
                      <td className="py-1.5 text-right">{q.covers.toLocaleString("en-IN")}</td>
                      <td className="py-1.5 text-right">{q.used.toLocaleString("en-IN")}</td>
                      <td className={`py-1.5 text-right font-semibold ${q.left <= 0 ? "text-[#b42318]" : low ? "text-[#b54708]" : ""}`}>{q.left <= 0 ? "Finished" : q.left.toLocaleString("en-IN")}</td>
                      <td className="py-1.5 text-right font-semibold">{inr(q.perOrder)}</td>
                    </tr>
                  );
                })}
              </tbody>
              <tfoot><tr className="border-t border-rule"><td colSpan={6} className="py-1.5 text-right text-[12px] text-ink-soft">Per order now (all running lots)</td>
                <td className="py-1.5 text-right font-bold">{inr([...new Map([...P.ledger].reverse().filter((q) => q.left > 0).map((q) => [q.key, q.perOrder])).values()].reduce((a, b) => a + b, 0))}</td></tr></tfoot>
            </table>
          </div>
        </div>
      )}
      {P.runway.length > 0 && (
        <div className="panel p-4">
          <h2 className="text-[15px] font-bold">Packing material left</h2>
          <p className="text-[12.5px] text-ink-soft">Worked out from the parcels shipped since it was bought (nobody counts). Use per day = last 14 days. When you buy more, add it in New stock.</p>
          <table className="mt-2 w-full text-[13px]">
            <thead><tr className="text-left text-[11.5px] uppercase tracking-wide text-ink-faint"><th className="py-1.5">Material</th><th className="py-1.5 text-right">Bought</th><th className="py-1.5 text-right">Used</th><th className="py-1.5 text-right">Left</th><th className="py-1.5 text-right">Lasts</th></tr></thead>
            <tbody className="divide-y divide-rule">
              {P.runway.map((m) => (
                <tr key={m.key}>
                  <td className="py-1.5 font-semibold">{m.label}<span className="block text-[11px] font-normal text-ink-faint">since {dayLabel(m.since)} · {m.perDay}/day</span></td>
                  <td className="py-1.5 text-right">{m.bought.toLocaleString("en-IN")}</td>
                  <td className="py-1.5 text-right">{m.used.toLocaleString("en-IN")}</td>
                  <td className={`py-1.5 text-right font-semibold ${m.left <= 0 ? "text-[#b42318]" : ""}`}>{m.left.toLocaleString("en-IN")}</td>
                  <td className={`py-1.5 text-right ${m.daysLeft != null && m.daysLeft <= 7 ? "font-semibold text-[#b54708]" : ""}`}>{m.left <= 0 ? "Finished" : m.daysLeft == null ? "—" : `~${m.daysLeft} days`}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="panel p-4">
        <h2 className="text-[15px] font-bold">How new pieces are packed</h2>
        <p className="mt-1 text-[13px]">Now: <b>{STYLE_LABEL[P.style as PackStyle]}</b> · new piece costs <b>{inr(P.newCost[P.style as PackStyle])}</b></p>
        <p className="text-[12px] text-ink-soft">Box new {inr(P.newCost.box)} · Panni new {inr(P.newCost.panni)}</p>
        <Form method="post" className="mt-3 flex flex-wrap items-end gap-2">
          <input type="hidden" name="intent" value="style" />
          <label className="text-[12.5px] font-semibold">Style<select name="style" defaultValue={P.style} className="mt-1 h-10 rounded-lg border border-rule px-2 text-[14px]"><option value="box">Box</option><option value="panni">Panni</option></select></label>
          <label className="text-[12.5px] font-semibold">From<input type="date" name="from" defaultValue={d.today} className="mt-1 h-10 rounded-lg border border-rule px-2 text-[14px]" /></label>
          <button disabled={busy} className="btn-primary h-10 px-4">Save</button>
        </Form>
        {P.styles.length > 0 && <p className="mt-2 text-[12px] text-ink-faint">{P.styles.map((s) => `${s.style === "box" ? "Box" : "Panni"} from ${dayLabel(s.from)}`).join(" · ")}</p>}
      </div>
      <div className="panel p-4">
        <h2 className="text-[15px] font-bold">Packing material rates</h2>
        <p className="text-[12.5px] text-ink-soft">A new rate applies from its date; older pieces keep the rate of their day.</p>
        <ul className="mt-2 divide-y divide-rule">
          {P.rates.map((r) => (
            <li key={r.key} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
              <div>
                <p className="text-[13.5px] font-semibold">{r.label} · {inr(r.now)}</p>
                {r.history.length > 1 && <p className="text-[11.5px] text-ink-faint">{r.history.slice(0, 4).map((h) => `${inr(h.paise)} from ${dayLabel(h.from)}`).join(" · ")}</p>}
              </div>
              <Form method="post" className="flex items-center gap-1.5">
                <input type="hidden" name="intent" value="rate" /><input type="hidden" name="key" value={r.key} />
                <input name="rate" inputMode="decimal" placeholder="₹" className="h-9 w-20 rounded-lg border border-rule px-2 text-[13px]" required />
                <input type="date" name="from" defaultValue={d.today} className="h-9 rounded-lg border border-rule px-2 text-[13px]" />
                <button disabled={busy} className="btn-secondary h-9 px-3 text-[12.5px]">Set</button>
              </Form>
            </li>
          ))}
        </ul>
      </div>
      <div className="panel p-4 text-[13px]">
        <h2 className="text-[15px] font-bold">RTO piece sent again</h2>
        <ul className="mt-1 space-y-0.5">
          <li>Box, good: label only · <b>{inr(P.repack.box_ok)}</b></li>
          <li>Box, outer box damaged: outer box + label · <b>{inr(P.repack.box_outer)}</b></li>
          <li>Panni, good: courier panni + label · <b>{inr(P.repack.panni_ok)}</b></li>
          <li>Panni, inner box damaged: goes in an outer box + label · <b>{inr(P.repack.panni_inner)}</b> (it is a box piece after that)</li>
        </ul>
      </div>
    </div>
  );
}

function Setup({ d }: { d: D }) {
  const busy = useNavigation().state !== "idle";
  const [q, setQ] = useState<Record<number, string>>({});
  const [del, setDel] = useState<number | null>(null);
  return (
    <div className="space-y-4">
      <Form method="post" className="panel space-y-3 p-4">
        <input type="hidden" name="intent" value="item" />
        <h2 className="text-[15px] font-bold">Add a product</h2>
        <p className="text-[12.5px] text-ink-soft">Your own name for it, and the manufacturer's models that can be inside (you can add more models later).</p>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="text-[12.5px] font-semibold">Name<input name="name" placeholder="CiberModa Watch" className="mt-1 h-10 w-full rounded-lg border border-rule px-2 text-[14px]" required /></label>
          <label className="text-[12.5px] font-semibold">Models (comma separated)<input name="models" placeholder="T500, S8 Pro" className="mt-1 h-10 w-full rounded-lg border border-rule px-2 text-[14px]" /></label>
        </div>
        <button disabled={busy} className="btn-primary h-10 px-5">Add product</button>
      </Form>
      {d.items.map((it) => {
        const linked = new Set(it.links.map((l) => `${l.storeId}:${l.catalogItemId}`));
        const text = (q[it.id] ?? it.name.split(" ")[0]).toLowerCase();
        const list = d.products.filter((p) => linked.has(`${p.storeId}:${p.id}`) || (text && p.title.toLowerCase().includes(text)));
        return (
          <div key={it.id} className="panel space-y-3 p-4">
            <div className="flex flex-wrap items-end justify-between gap-2">
              <Form method="post" className="flex flex-wrap items-end gap-2">
                <input type="hidden" name="intent" value="rename" /><input type="hidden" name="itemId" value={it.id} />
                <label className="text-[12.5px] font-semibold">Product<input name="name" defaultValue={it.name} className="mt-1 h-10 rounded-lg border border-rule px-2 text-[14px] font-bold" /></label>
                <button disabled={busy} className="btn-secondary h-10 px-3 text-[12.5px]">Rename</button>
              </Form>
              <Form method="post">
                <input type="hidden" name="intent" value="delete-item" /><input type="hidden" name="itemId" value={it.id} />
                {del === it.id
                  ? <span className="inline-flex items-center gap-1.5"><span className="text-[12.5px]">Delete {it.name}?</span><button disabled={busy} className="h-9 rounded-lg bg-[#b42318] px-3 text-[12.5px] font-semibold text-white">Yes, delete</button><button type="button" onClick={() => setDel(null)} className="btn-secondary h-9 px-3 text-[12.5px]">No</button></span>
                  : <button type="button" onClick={() => setDel(it.id)} className="h-9 rounded-lg px-3 text-[12.5px] font-semibold text-[#b42318] ring-1 ring-[#fda29b] hover:bg-[#fef3f2]">Delete product</button>}
              </Form>
            </div>
            <div>
              <p className="text-[12.5px] font-semibold">Models</p>
              <div className="mt-1 flex flex-wrap gap-1.5">
                {it.models.map((m) => (
                  <Form key={m.id} method="post" className="inline-flex items-center gap-1 rounded-full bg-paper py-1 pl-3 pr-1 text-[12.5px] font-semibold ring-1 ring-rule">
                    <input type="hidden" name="intent" value="delete-model" /><input type="hidden" name="modelId" value={m.id} />
                    {m.name}
                    <button disabled={busy || m.bought > 0} title={m.bought > 0 ? "Has stock, can't delete" : `Delete ${m.name}`} className="grid h-5 w-5 place-items-center rounded-full text-ink-faint hover:bg-[#fef3f2] hover:text-[#b42318] disabled:opacity-30">×</button>
                  </Form>
                ))}
                {!it.models.length && <span className="text-[12.5px] text-[#b42318]">No model yet: add one below.</span>}
              </div>
              <Form method="post" className="mt-1 flex gap-2">
                <input type="hidden" name="intent" value="model" /><input type="hidden" name="itemId" value={it.id} />
                <input name="name" placeholder="New model, e.g. S9 Ultra" className="h-9 rounded-lg border border-rule px-2 text-[13px]" required />
                <button disabled={busy} className="btn-secondary h-9 px-3 text-[12.5px]">Add model</button>
              </Form>
            </div>
            <Form method="post">
              <input type="hidden" name="intent" value="links" /><input type="hidden" name="itemId" value={it.id} />
              <p className="text-[12.5px] font-semibold">Store products that are this product ({it.links.length} linked)</p>
              <p className="text-[12px] text-ink-soft">Every shipped order of a ticked product takes one piece per quantity, from any of your stores.</p>
              <input value={q[it.id] ?? it.name.split(" ")[0]} onChange={(e) => setQ((x) => ({ ...x, [it.id]: e.target.value }))} placeholder="Search products" className="mt-2 h-9 w-full rounded-lg border border-rule px-2 text-[13px]" />
              <ul className="mt-2 max-h-72 divide-y divide-rule overflow-y-auto rounded-lg ring-1 ring-rule">
                {list.slice(0, 200).map((p) => (
                  <li key={`${p.storeId}:${p.id}`}>
                    <label className="flex items-center gap-2 px-3 py-2 text-[13px]">
                      <input type="checkbox" name="link" value={`${p.storeId}:${p.id}`} defaultChecked={linked.has(`${p.storeId}:${p.id}`)} />
                      <span className="min-w-0 flex-1 truncate">{p.title}</span>
                      <span className="shrink-0 text-[11.5px] text-ink-faint">{p.store}{p.status !== "active" ? ` · ${p.status}` : ""}</span>
                    </label>
                  </li>
                ))}
                {!list.length && <li className="px-3 py-2 text-[12.5px] text-ink-faint">No product matches.</li>}
              </ul>
              <button disabled={busy} className="btn-primary mt-2 h-10 px-5">Save links</button>
            </Form>
          </div>
        );
      })}
    </div>
  );
}
