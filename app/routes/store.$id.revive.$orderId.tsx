// A customer whose order was cancelled on a call wants it after all (Wai sent it back). The caller sees only this
// customer's chat, can reply, and can bring the order back or close the alert.
import type { ActionFunctionArgs, LoaderFunctionArgs, MetaFunction } from "@remix-run/node";
import { json, redirect } from "@remix-run/node";
import { Form, Link, useActionData, useLoaderData, useNavigation, useRevalidator } from "@remix-run/react";
import { and, desc, eq } from "drizzle-orm";
import { useEffect, useRef } from "react";
import { Icon } from "~/components/Icons";
import { Notice, SubmitButton } from "~/components/ui";
import { db, orders, waConversations, waMessages } from "~/db.server";
import { requireStore, requireViewer } from "~/lib/auth.server";
import { sendReply, windowOpen } from "~/lib/inbox.server";
import { closeRevive, mayRevive, restoreOrder } from "~/lib/revive.server";
import { storePath } from "~/lib/store-code";

export const meta: MetaFunction = () => [{ title: "Wants the order back · Growpefy" }];

async function load(request: Request, params: { id?: string; orderId?: string }) {
  const viewer = await requireViewer(request);
  const store = await requireStore(viewer, params.id);
  const [o] = await db.select().from(orders).where(and(eq(orders.id, String(params.orderId)), eq(orders.storeId, store.id))).limit(1);
  if (!o || !o.revive || !mayRevive(viewer, o)) throw new Response("Not found", { status: 404 });
  const by = viewer.role === "admin" ? (viewer.staff?.name ?? "Growpefy") : (viewer.member?.name ?? viewer.name);
  return { viewer, store, o, by };
}

export async function loader({ request, params }: LoaderFunctionArgs) {
  const { store, o } = await load(request, params);
  const [conv] = await db.select().from(waConversations).where(and(eq(waConversations.id, o.revive!.convId), eq(waConversations.storeId, store.id))).limit(1);
  const msgs = conv ? await db.select({ id: waMessages.id, dir: waMessages.direction, body: waMessages.body, kind: waMessages.kind, by: waMessages.sentBy, at: waMessages.createdAt })
    .from(waMessages).where(eq(waMessages.conversationId, conv.id)).orderBy(desc(waMessages.id)).limit(60) : [];
  const c = o.customer;
  return json({
    back: `${storePath(store.id)}/calls`,
    order: {
      name: o.shopifyOrderName ?? `#${o.id.slice(-6).toUpperCase()}`, status: o.status, total: o.total, cancelReason: o.cancelReason,
      items: o.items.map((l) => `${l.title.split("|")[0].trim()}${l.variantTitle ? ` (${l.variantTitle})` : ""} × ${l.quantity}`),
      customer: [c.firstName, c.lastName].filter(Boolean).join(" ") || "Customer", phone: c.phone, city: c.city ?? "",
      address: [c.address1, c.address2, c.city, c.state, c.pincode].filter(Boolean).join(", "),
    },
    revive: o.revive!,
    open: Boolean(conv && windowOpen(conv.lastInboundAt)),
    messages: msgs.reverse().map((m) => ({ ...m, at: m.at.toISOString() })),
  });
}

export async function action({ request, params }: ActionFunctionArgs) {
  const { store, o, by } = await load(request, params);
  const fd = await request.formData();
  const intent = fd.get("intent");
  if (intent === "reply") {
    const r = await sendReply(store, o.revive!.convId, String(fd.get("text") ?? ""), by);
    return json(r.ok ? { ok: "Sent", error: null } : { ok: null, error: r.error ?? "Couldn't send" }, { status: r.ok ? 200 : 400 });
  }
  if (intent === "restore") {
    const r = await restoreOrder(store, o, by);
    if ("error" in r) return json({ ok: null, error: r.error }, { status: 400 });
    return json({ ok: `Order ${o.shopifyOrderName ?? ""} is back as a confirmed Cash on Delivery order.${r.note ? ` ${r.note}` : ""}`, error: null });
  }
  if (intent === "close") {
    await closeRevive(o, by);
    return redirect(`${storePath(store.id)}/calls`);
  }
  return json({ ok: null, error: "Unknown action" }, { status: 400 });
}

const inr = (p: number) => "₹" + Math.round(p / 100).toLocaleString("en-IN");
const time = (iso: string) => new Date(iso).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });

export default function Revive() {
  const d = useLoaderData<typeof loader>();
  const a = useActionData<typeof action>();
  const nav = useNavigation();
  const rv = useRevalidator();
  const end = useRef<HTMLDivElement>(null);
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => { end.current?.scrollIntoView({ block: "end" }); }, [d.messages.length]);
  useEffect(() => { const t = setInterval(() => rv.state === "idle" && rv.revalidate(), 15_000); return () => clearInterval(t); }, [rv]);
  useEffect(() => { if (a?.ok === "Sent") form.current?.reset(); }, [a]);
  const open = d.revive.status === "open";
  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <Link to={d.back} className="inline-flex items-center gap-1 text-[13px] text-ink-soft hover:text-ink"><Icon name="chevron" className="h-4 w-4 rotate-90" />Order confirmation</Link>
      <div className="panel overflow-hidden">
        <div className={`px-5 py-4 ${open ? "bg-[#fef3f2]" : "bg-paper"}`}>
          <p className="text-[12px] font-bold uppercase tracking-wide text-[#b42318]">{open ? "Wants the order back" : d.revive.status === "restored" ? "Order brought back" : "Closed"}</p>
          <h1 className="mt-1 text-[20px] font-bold">{d.order.customer}</h1>
          <p className="text-[13px] text-ink-soft">{d.order.name} · {inr(d.order.total)} COD{d.order.city ? ` · ${d.order.city}` : ""} · <a href={`tel:+91${d.order.phone.slice(-10)}`} className="num font-medium text-ink underline-offset-2 hover:underline">{d.order.phone}</a></p>
          <p className="mt-1 text-[13px]">{d.order.items.join(", ")}</p>
          {d.order.address && <p className="mt-0.5 text-[12.5px] text-ink-faint">{d.order.address}</p>}
          {d.order.cancelReason && <p className="mt-1 text-[12.5px] text-ink-soft">Cancelled on the call: {d.order.cancelReason}</p>}
        </div>
        {a?.ok && a.ok !== "Sent" && <div className="px-5 pt-3"><Notice tone="success">{a.ok}</Notice></div>}
        {a?.error && <div className="px-5 pt-3"><Notice tone="error">{a.error}</Notice></div>}
        {open && (
          <div className="flex flex-wrap gap-2 border-b border-rule px-5 py-3">
            <Form method="post" onSubmit={(e) => { if (!confirm("Bring this order back as a confirmed Cash on Delivery order?")) e.preventDefault(); }}>
              <input type="hidden" name="intent" value="restore" />
              <SubmitButton className="btn-primary h-9" busyText="Bringing back">Bring the order back</SubmitButton>
            </Form>
            <Form method="post" onSubmit={(e) => { if (!confirm("Close this? The order stays cancelled.")) e.preventDefault(); }}>
              <input type="hidden" name="intent" value="close" />
              <button type="submit" className="btn-secondary h-9">Doesn't want it</button>
            </Form>
          </div>
        )}
        <div className="max-h-[52vh] space-y-2 overflow-y-auto bg-[#efeae2] px-4 py-4">
          {d.messages.map((m) => (
            <div key={m.id} className={`flex ${m.dir === "in" ? "justify-start" : "justify-end"}`}>
              <div className={`max-w-[80%] whitespace-pre-wrap rounded-xl px-3 py-2 text-[13.5px] shadow-sm ${m.dir === "in" ? "bg-white" : "bg-[#d9fdd3]"}`}>
                {m.body}
                <span className="mt-1 block text-right text-[10.5px] text-ink-faint">{m.dir === "out" && m.by ? `${m.by} · ` : ""}{time(m.at)}</span>
              </div>
            </div>
          ))}
          <div ref={end} />
        </div>
        <Form method="post" ref={form} className="flex items-end gap-2 border-t border-rule p-3">
          <input type="hidden" name="intent" value="reply" />
          <textarea name="text" rows={2} required disabled={!d.open} placeholder={d.open ? "Type a message" : "More than 24 hours since the customer's last message. Call them instead."}
            className="input min-h-[44px] flex-1 resize-none py-2 text-[13.5px]" />
          <button type="submit" disabled={!d.open || nav.state !== "idle"} className="btn-primary h-11 px-4">Send</button>
        </Form>
      </div>
    </div>
  );
}
