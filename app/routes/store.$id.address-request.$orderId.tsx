// A customer asked Wai to change the delivery address. The manager / caller sees the chat, the suggested change
// (with Apply buttons that drop it into the field), and the whole order to edit: name, address, items and price.
import type { ActionFunctionArgs, LoaderFunctionArgs, MetaFunction } from "@remix-run/node";
import { json, redirect } from "@remix-run/node";
import { Form, Link, useActionData, useLoaderData, useNavigation, useRevalidator } from "@remix-run/react";
import { and, desc, eq } from "drizzle-orm";
import { useEffect, useRef, useState } from "react";
import { Icon } from "~/components/Icons";
import { ItemsEditor } from "~/components/ItemsEditor";
import { Notice } from "~/components/ui";
import { db, orders, waConversations, waMessages, type AddressChange } from "~/db.server";
import { finishAddressRequest, mayHandle } from "~/lib/address-request.server";
import { isPrincipal, requireStore, requireViewer } from "~/lib/auth.server";
import { searchDraftProducts } from "~/lib/drafts.server";
import { sendReply, windowOpen } from "~/lib/inbox.server";
import { readAddress, readItems, updateOrderAddress, updateOrderItems } from "~/lib/order-edit.server";
import { INDIAN_STATES, stateName } from "~/lib/states";
import { storePath } from "~/lib/store-code";

export const meta: MetaFunction = () => [{ title: "Address change · Growpefy" }];

async function load(request: Request, params: { id?: string; orderId?: string }) {
  const viewer = await requireViewer(request);
  const store = await requireStore(viewer, params.id);
  const [o] = await db.select().from(orders).where(and(eq(orders.id, String(params.orderId)), eq(orders.storeId, store.id))).limit(1);
  if (!o || !o.addrRequest || !mayHandle(viewer, o)) throw new Response("Not found", { status: 404 });
  const by = viewer.role === "admin" ? (viewer.staff?.name ?? "Growpefy") : (viewer.member?.name ?? viewer.name);
  return { viewer, store, o, by };
}

export async function loader({ request, params }: LoaderFunctionArgs) {
  const { store, o } = await load(request, params);
  const req = o.addrRequest!;
  const [conv] = req.convId ? await db.select().from(waConversations).where(and(eq(waConversations.id, req.convId), eq(waConversations.storeId, store.id))).limit(1) : [];
  const msgs = conv ? await db.select({ id: waMessages.id, dir: waMessages.direction, body: waMessages.body, by: waMessages.sentBy, at: waMessages.createdAt })
    .from(waMessages).where(eq(waMessages.conversationId, conv.id)).orderBy(desc(waMessages.id)).limit(30) : [];
  const shipped = Boolean(o.shipStatus && o.shipStatus !== "pickup_pending");
  return json({
    back: `${storePath(store.id)}/calls`,
    storeId: String(store.id),
    order: {
      id: o.id, name: (o.shopifyOrderName ?? `#${o.id.slice(-6).toUpperCase()}`).replace(/^#/, ""), status: o.status, method: o.paymentMethod,
      total: o.total, subtotal: o.subtotal, shipping: o.shipping, awb: o.awb, shipped,
      customer: o.customer,
      lines: o.items.map((l) => ({ variantId: l.variantId, productId: l.productId, title: l.title, variantTitle: l.variantTitle, image: l.image, quantity: l.quantity, pricePaise: l.pricePaise, comparePaise: l.comparePaise })),
    },
    req,
    open: Boolean(conv && windowOpen(conv.lastInboundAt)),
    messages: msgs.reverse().map((m) => ({ ...m, at: m.at.toISOString() })),
  });
}

export async function action({ request, params }: ActionFunctionArgs) {
  const { viewer, store, o, by } = await load(request, params);
  const fd = await request.formData();
  const intent = fd.get("intent");
  if (intent === "address") {
    const r = await updateOrderAddress(store, o, { ...readAddress(fd), phone: o.customer.phone, email: o.customer.email }, by);
    if ("error" in r) return json({ ok: null, error: r.error });
    await finishAddressRequest(o, by, "done");
    return json({ ok: `${r.ok} The alert is closed.`, error: null });
  }
  if (intent === "product-search") {
    try { return json({ ok: null, error: null, products: await searchDraftProducts(store, String(fd.get("q") ?? "").slice(0, 80)) }); }
    catch (e) { return json({ ok: null, error: e instanceof Error ? e.message : "Search failed", products: [] }); }
  }
  if (intent === "items") {
    const edit = readItems(fd);
    if (!edit) return json({ ok: null, error: "Couldn't read the items." });
    const r = await updateOrderItems(o, edit, by, isPrincipal(viewer) ? null : store);
    return json("error" in r ? { ok: null, error: r.error } : { ok: r.ok, error: null });
  }
  if (intent === "reply") {
    if (!o.addrRequest?.convId) return json({ ok: null, error: "No chat with this customer." });
    const r = await sendReply(store, o.addrRequest.convId, String(fd.get("text") ?? ""), by);
    return json(r.ok ? { ok: "Sent", error: null } : { ok: null, error: r.error ?? "Couldn't send" }, { status: r.ok ? 200 : 400 });
  }
  if (intent === "close") {
    await finishAddressRequest(o, by, "closed");
    return redirect(`${storePath(store.id)}/calls`);
  }
  return json({ ok: null, error: "Unknown action" }, { status: 400 });
}

const inr = (p: number) => "₹" + Math.round(p / 100).toLocaleString("en-IN");
const time = (iso: string) => new Date(iso).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
const FIELDS: { key: keyof AddressChange; label: string }[] = [
  { key: "address1", label: "House, street, area" }, { key: "address2", label: "Landmark" }, { key: "city", label: "City" }, { key: "pincode", label: "Pincode" }, { key: "state", label: "State" },
];

export default function AddressRequest() {
  const d = useLoaderData<typeof loader>();
  const a = useActionData<typeof action>() as { ok: string | null; error: string | null } | undefined;
  const nav = useNavigation();
  const rv = useRevalidator();
  const c = d.order.customer;
  const [form, setForm] = useState({ firstName: c.firstName, lastName: c.lastName, address1: c.address1, address2: c.address2, city: c.city, pincode: c.pincode, state: c.state });
  const [applied, setApplied] = useState<Record<string, boolean>>({});
  const end = useRef<HTMLDivElement>(null);
  const replyForm = useRef<HTMLFormElement>(null);
  useEffect(() => { end.current?.scrollIntoView({ block: "end" }); }, [d.messages.length]);
  useEffect(() => { if (a?.ok === "Sent") replyForm.current?.reset(); }, [a]);
  const open = d.req.status === "open";
  const busy = nav.state !== "idle";
  const stateCode = (v: string) => INDIAN_STATES.find((s) => s.code.toLowerCase() === v.toLowerCase() || s.name.toLowerCase() === v.toLowerCase())?.code ?? v;
  const apply = (k: keyof AddressChange, v: string) => {
    setForm((f) => {
      if (k === "address2" && f.address2 && !f.address2.toLowerCase().includes(v.toLowerCase())) return { ...f, address2: `${f.address2}, ${v}` };
      if (k === "state") return { ...f, state: stateCode(v) };
      return { ...f, [k]: v };
    });
    setApplied((x) => ({ ...x, [k]: true }));
  };
  const change = Object.entries(d.req.change ?? {}).filter(([, v]) => v) as [keyof AddressChange, string][];

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <Link to={d.back} className="inline-flex items-center gap-1 text-[13px] text-ink-soft hover:text-ink"><Icon name="chevron" className="h-4 w-4 rotate-180" />Order confirmation</Link>
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h1 className="text-[20px] font-bold">{d.order.name} · {[c.firstName, c.lastName].filter(Boolean).join(" ")}</h1>
          <p className="text-[13px] text-ink-soft">{inr(d.order.total)} · {d.order.method === "cod" ? "COD" : "Prepaid"} · {c.phone}{d.order.awb ? ` · AWB ${d.order.awb}` : ""}</p>
        </div>
        {open ? (
          <Form method="post"><input type="hidden" name="intent" value="close" /><button className="btn-secondary h-9 px-3 text-[13px]" disabled={busy}>Close without changing</button></Form>
        ) : <span className="rounded-md bg-[#ecfdf3] px-2 py-1 text-[12px] font-medium text-[#067647]">{d.req.status === "done" ? "Updated" : "Closed"}{d.req.doneBy ? ` by ${d.req.doneBy}` : ""}</span>}
      </div>
      {a?.error && <Notice tone="error">{a.error}</Notice>}
      {a?.ok && a.ok !== "Sent" && <Notice tone="success">{a.ok}</Notice>}
      {d.order.shipped && <Notice tone="warning">This order is already on the way with the courier, so the address can't be changed now.</Notice>}

      <section className="panel space-y-3 p-4">
        <h2 className="text-[15px] font-semibold">What the customer asked</h2>
        <p className="rounded-lg bg-[#fff6ed] px-3 py-2 text-[13.5px] text-[#93370d]">“{d.req.text}”</p>
        {d.req.byWai && <p className="rounded-lg bg-[#ecfdf3] px-3 py-2 text-[13px] text-[#067647]">Wai changed the address itself from the customer's location pin (the order has the tag “Address changed by Wai”). Check it below and fix anything if needed.</p>}
        {d.req.map && <a href={d.req.map} target="_blank" rel="noreferrer" className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-[#e8f0fe] px-3 text-[13px] font-semibold text-[#1a56db]"><Icon name="route" className="h-4 w-4" />Customer's location · open in Google Maps</a>}
        {change.length > 0 && (
          <div className="space-y-1.5">
            <p className="text-[12px] font-medium text-ink-soft">Suggested change</p>
            {change.map(([k, v]) => (
              <div key={k} className="flex items-center gap-2 rounded-lg border border-rule px-3 py-2 text-[13px]">
                <span className="w-28 shrink-0 text-ink-faint">{FIELDS.find((f) => f.key === k)?.label ?? k}</span>
                <b className="min-w-0 flex-1">{k === "state" ? stateName(stateCode(v)) || v : v}</b>
                <button type="button" onClick={() => apply(k, v)} disabled={!open || d.order.shipped} className={`h-8 rounded-lg px-3 text-[12.5px] font-semibold ${applied[k] ? "bg-[#ecfdf3] text-[#067647]" : "bg-pine text-white"}`}>{applied[k] ? "Applied ✓" : "Apply"}</button>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="panel p-4">
        <h2 className="text-[15px] font-semibold">Name and address</h2>
        <Form method="post" className="mt-3 grid grid-cols-2 gap-2">
          <input type="hidden" name="intent" value="address" />
          {([["firstName", "First name", 1], ["lastName", "Last name", 1], ["address1", "House, street, area", 2], ["address2", "Landmark", 2], ["city", "City", 1], ["pincode", "Pincode", 1]] as const).map(([k, l, span]) => (
            <label key={k} className={span === 2 ? "col-span-2" : ""}>
              <span className="label">{l}</span>
              <input name={k} value={form[k] ?? ""} onChange={(e) => setForm((f) => ({ ...f, [k]: e.target.value }))} className={`input mt-1 h-9 text-[13px] ${applied[k] ? "ring-2 ring-[#2dd496]" : ""}`} />
            </label>
          ))}
          <label className="col-span-2"><span className="label">State</span>
            <select name="state" value={form.state} onChange={(e) => setForm((f) => ({ ...f, state: e.target.value }))} className="input mt-1 h-9 text-[13px]">{INDIAN_STATES.map((s) => <option key={s.code} value={s.code}>{s.name}</option>)}</select>
          </label>
          <div className="col-span-2 flex justify-end"><button className="btn-primary h-9 px-4 text-[13px]" disabled={busy || d.order.shipped}>{busy ? "Saving…" : "Save address"}</button></div>
        </Form>
      </section>

      <section className="panel p-4">
        <h2 className="mb-2 text-[15px] font-semibold">Items and price</h2>
        <ItemsEditor lines={d.order.lines} total={d.order.total} subtotal={d.order.subtotal} shipping={d.order.shipping} hidden={{ orderId: d.order.id, storeId: d.storeId }}
          blocked={d.order.method !== "cod" ? "Only cash on delivery orders can be changed." : d.order.shipped ? "Already with the courier." : null}
          onSaved={() => rv.revalidate()} />
      </section>

      <section className="panel p-4">
        <h2 className="text-[15px] font-semibold">Chat</h2>
        <div className="mt-2 max-h-[420px] space-y-1.5 overflow-y-auto rounded-xl bg-[#efeae2] p-3">
          {d.messages.length ? d.messages.map((m) => (
            <div key={m.id} className={`max-w-[85%] rounded-lg px-2.5 py-1.5 text-[13px] shadow-sm ${m.dir === "in" ? "bg-white" : "ml-auto bg-[#d9fdd3]"}`}>
              <p className="whitespace-pre-wrap break-words">{m.body.split(/(https?:\/\/\S+)/g).map((part, i) => /^https?:\/\//.test(part)
                ? <a key={i} href={part} target="_blank" rel="noreferrer" className="font-medium text-[#1a56db] underline">{/maps\.google/.test(part) ? "📍 Open in Google Maps" : part}</a> : part)}</p>
              <p className="mt-0.5 text-right text-[10.5px] text-ink-faint">{m.dir === "out" && m.by ? `${m.by} · ` : ""}{time(m.at)}</p>
            </div>
          )) : <p className="text-[13px] text-ink-faint">No chat messages.</p>}
          <div ref={end} />
        </div>
        {d.open ? (
          <Form method="post" ref={replyForm} className="mt-2 flex gap-2">
            <input type="hidden" name="intent" value="reply" />
            <input name="text" placeholder="Reply to the customer" className="input h-10 flex-1 text-[13px]" required />
            <button className="btn-primary h-10 px-4" disabled={busy}><Icon name="send" className="h-4 w-4" /></button>
          </Form>
        ) : <p className="mt-2 text-[12px] text-ink-faint">The 24-hour reply window is closed: call the customer instead.</p>}
      </section>
    </div>
  );
}
