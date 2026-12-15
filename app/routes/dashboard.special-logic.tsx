// Super admin → Special logic. Stores never see this page, its menu item, or anything it decides.
import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/node";
import { json } from "@remix-run/node";
import { Form, useActionData, useLoaderData } from "@remix-run/react";
import { asc } from "drizzle-orm";
import { useEffect, useMemo, useState } from "react";
import { Notice, PageHeader, SubmitButton } from "~/components/ui";
import { db, platformSettings, stores, type StoreConnectGroup } from "~/db.server";
import { clearInboxRulesCache, inboxRules } from "~/lib/inbox-rules.server";
import { requireSuperAdmin } from "~/lib/auth.server";
import { normalizePhone } from "~/lib/cod.server";
import { DEFAULT_BLOCK_ON, MAX_GROUPS, MAX_STORES, MIN_STORES, newGroupId, PLACED_WINDOW_DAYS, resolveGroups, STATE_LABEL, type LinkedHit } from "~/lib/store-connect";
import { connectGroups, linkedOrders, saveConnectGroups } from "~/lib/store-connect.server";
import { getRoutes, MAX_ROUTES, routeProducts, saveRoutes, sendMissedRoutedEvents, type ResolvedRoute } from "~/lib/order-route.server";
import { OUTSOURCE_TAG, ROUTE_MAX, ROUTE_MIN } from "~/lib/order-route";
const MAX_ROUTES_UI = 10;
import { copyWebsite } from "~/lib/store-copy.server";
import { cleanLinks, clearServeCache, prefixClientOrders, type ServeLink } from "~/lib/served.server";
import { eq } from "drizzle-orm";

const TABS = [{ id: "store-connect", label: "Store data connect" }] as const;

export async function loader({ request }: LoaderFunctionArgs) {
  await requireSuperAdmin(request);
  const [all, groups, route] = await Promise.all([
    db.select({ id: stores.id, name: stores.name, logoUrl: stores.logoUrl, siteBot: stores.siteBot, mailEnabled: stores.mailEnabled, ordersTo: stores.ordersTo, ordersToTag: stores.ordersToTag, ordersToProducts: stores.ordersToProducts }).from(stores).orderBy(asc(stores.name)),
    connectGroups(true),
    getRoutes(),
  ]);
  const [ps] = await db.select({ s: platformSettings.specialLogic }).from(platformSettings).where(eq(platformSettings.id, 1)).limit(1);
  const prefixes = await db.select({ id: stores.id, prefix: stores.orderPrefix }).from(stores);
  return json({ stores: all, groups, routes: route, inbox: await inboxRules(), served: cleanLinks(ps?.s?.served), prefixes: Object.fromEntries(prefixes.map((p) => [p.id, p.prefix])) });
}

type TestResult = { phone: string; store: string; group: string | null; blocked: boolean; hits: (LinkedHit & { storeName: string })[] };

export async function action({ request }: ActionFunctionArgs) {
  await requireSuperAdmin(request);
  const fd = await request.formData();
  const intent = String(fd.get("intent") ?? "");
  const all = await db.select({ id: stores.id, name: stores.name }).from(stores);
  const names = new Map(all.map((s) => [s.id, s.name]));

  if (intent === "save") {
    let raw: unknown;
    try { raw = JSON.parse(String(fd.get("groups") ?? "[]")); } catch { return json({ error: "Couldn't read the groups. Reload and try again.", saved: false, test: null }, { status: 400 }); }
    const groups = resolveGroups(raw, new Set(names.keys()));
    const short = groups.find((g) => (raw as StoreConnectGroup[]).find((r) => r.id === g.id)?.enabled && g.storeIds.length < MIN_STORES);
    await saveConnectGroups(groups);
    return json({ error: short ? `"${short.name}" needs at least ${MIN_STORES} stores before it can be turned on. It was saved as off.` : null, saved: true, test: null });
  }

  if (intent === "copy-site") {
    const from = Number(fd.get("from")), to = Number(fd.get("to"));
    if (!names.has(from) || !names.has(to) || from === to) return json({ error: "Pick two different stores to copy the website.", saved: false, test: null }, { status: 400 });
    try {
      const r = await copyWebsite(from, to, { productsOnly: fd.get("productsOnly") === "on" });
      return json({ error: null, saved: false, test: null, copied: `Copied ${names.get(from)} → ${names.get(to)}: ${r.products} products${r.skippedProducts ? ` (${r.skippedProducts} already there, left as they are)` : ""}, ${r.categories} categories, ${r.reviews} reviews, ${r.pages} pages, ${r.menus} menus${r.design ? ", design" : ""}, checkout and payment settings.` });
    } catch (e) { return json({ error: e instanceof Error ? e.message : "Couldn't copy", saved: false, test: null }, { status: 400 }); }
  }
  if (intent === "send-all") {
    const from = Number(fd.get("from")), to = Number(fd.get("to")) || null;
    if (!names.has(from) || (to && (!names.has(to) || to === from))) return json({ error: "Pick the old store and a different store to send its orders to.", saved: false, test: null }, { status: 400 });
    const tag = String(fd.get("tag") ?? "").trim().slice(0, 40) || "Old Store";
    const products = to ? routeProducts(String(fd.get("products") ?? "")) : [];
    await db.update(stores).set({ ordersTo: to, ordersToTag: to ? tag : null, ordersToProducts: products }).where(eq(stores.id, from));
    return json({ error: null, saved: true, test: null });
  }
  if (intent === "route-events") {
    const r = await sendMissedRoutedEvents();
    return json({ error: null, saved: false, test: null, events: r });
  }
  if (intent === "inbox-rules") {
    const ids = (k: string) => [...new Set(fd.getAll(k).map(Number).filter((n) => names.has(n)))];
    const next = { hideDelivered: ids("hideDelivered"), stopWaiDelivered: ids("stopWaiDelivered") };
    await db.transaction(async (tx) => {
      const [row] = await tx.select({ s: platformSettings.specialLogic }).from(platformSettings).where(eq(platformSettings.id, 1)).for("update");
      await tx.update(platformSettings).set({ specialLogic: { ...(row?.s ?? {}), inboxRules: next }, updatedAt: new Date() }).where(eq(platformSettings.id, 1));
    });
    clearInboxRulesCache();
    return json({ error: null, saved: true, test: null });
  }
  if (intent === "site-bot") {
    const on = new Set(fd.getAll("storeIds").map(Number).filter((n) => names.has(n)));
    for (const id of names.keys()) await db.update(stores).set({ siteBot: on.has(id) }).where(eq(stores.id, id));
    return json({ error: null, saved: true, test: null });
  }
  if (intent === "served") {
    const rows = fd.getAll("client").map((c, i) => ({
      on: fd.getAll("on").map(String).includes(String(i)), client: Number(c), host: Number(fd.getAll("host")[i]),
      tag: String(fd.getAll("tag")[i] ?? ""), shipFeePaise: Math.round(Number(fd.getAll("fee")[i] ?? 2) * 100),
    })).filter((r) => names.has(r.client) && names.has(r.host));
    const next = cleanLinks(rows);
    await db.transaction(async (tx) => {
      const [row] = await tx.select({ s: platformSettings.specialLogic }).from(platformSettings).where(eq(platformSettings.id, 1)).for("update");
      await tx.update(platformSettings).set({ specialLogic: { ...(row?.s ?? {}), served: next }, updatedAt: new Date() }).where(eq(platformSettings.id, 1));
    });
    clearServeCache();
    // Order-number prefix for each client (new orders), and the existing orders renamed when asked
    let renamed = 0;
    for (const [i, c] of fd.getAll("client").entries()) {
      const prefix = String(fd.getAll("prefix")[i] ?? "").trim();
      if (!prefix || !names.has(Number(c))) continue;
      if (fd.getAll("rename").map(String).includes(String(i))) renamed += await prefixClientOrders(Number(c), prefix);
      else await db.update(stores).set({ orderPrefix: prefix.toUpperCase().replace(/[^A-Z0-9-]/g, "").slice(0, 6) }).where(eq(stores.id, Number(c)));
    }
    return json({ error: null, saved: true, test: null, renamed });
  }
  if (intent === "mail-on") {
    const on = new Set(fd.getAll("storeIds").map(Number).filter((n) => names.has(n)));
    for (const id of names.keys()) await db.update(stores).set({ mailEnabled: on.has(id) }).where(eq(stores.id, id));
    return json({ error: null, saved: true, test: null });
  }
  if (intent === "wai-rules") {
    const next = { text: String(fd.get("text") ?? "").slice(0, 6000), storeIds: [...new Set(fd.getAll("storeIds").map(Number).filter((n) => names.has(n)))] };
    await db.transaction(async (tx) => {
      const [row] = await tx.select({ s: platformSettings.specialLogic }).from(platformSettings).where(eq(platformSettings.id, 1)).for("update");
      const cur = row?.s ?? {};
      await tx.update(platformSettings).set({ specialLogic: { ...cur, inboxRules: { ...(cur.inboxRules ?? {}), waiRules: next } }, updatedAt: new Date() }).where(eq(platformSettings.id, 1));
    });
    clearInboxRulesCache();
    return json({ error: null, saved: true, test: null });
  }
  if (intent === "routes") {
    let raw: RouteDraft[];
    try { raw = JSON.parse(String(fd.get("routes") ?? "[]")); } catch { return json({ error: "Couldn't read the routing rules. Reload and try again.", saved: false, test: null }, { status: 400 }); }
    if (!Array.isArray(raw) || raw.length > MAX_ROUTES) return json({ error: `Up to ${MAX_ROUTES} routing rules.`, saved: false, test: null }, { status: 400 });
    const seen = new Set<number>();
    for (const r of raw) {
      if (!r.on) continue;
      const from = Number(r.from), to = Number(r.to), every = Number(r.every);
      if (!names.has(from) || !names.has(to) || from === to) return json({ error: "Each rule that is on needs two different stores.", saved: false, test: null }, { status: 400 });
      if (!(every >= ROUTE_MIN && every <= ROUTE_MAX)) return json({ error: `"Every" must be between ${ROUTE_MIN} and ${ROUTE_MAX}.`, saved: false, test: null }, { status: 400 });
      if (seen.has(from)) return json({ error: `${names.get(from)} is in two rules that are on. A store can send its orders by one rule only.`, saved: false, test: null }, { status: 400 });
      seen.add(from);
    }
    await saveRoutes(raw.map((r) => ({
      id: String(r.id || ""), on: Boolean(r.on), from: Number(r.from) || 0, to: Number(r.to) || 0, every: Number(r.every) || 3,
      onlyMeta: Boolean(r.onlyMeta), products: routeProducts(r.products), pixel: Boolean(r.pixel), reset: Boolean(r.reset),
    })));
    return json({ error: null, saved: true, test: null });
  }

  if (intent === "test") {
    const phone = normalizePhone(String(fd.get("phone") ?? ""));
    const storeId = Number(fd.get("storeId"));
    if (!/^\d{10}$/.test(phone) || !names.has(storeId)) return json({ error: "Enter a 10-digit mobile number and pick a store.", saved: false, test: null }, { status: 400 });
    const g = (await connectGroups(true)).find((x) => x.enabled && x.storeIds.includes(storeId)) ?? null;
    const hits = g ? await linkedOrders(storeId, phone, g, 10) : [];
    const test: TestResult = { phone, store: names.get(storeId) ?? "", group: g?.name ?? null, blocked: hits.length > 0, hits: hits.map((h) => ({ ...h, storeName: names.get(h.storeId) ?? `Store ${h.storeId}` })) };
    return json({ error: null, saved: false, test });
  }
  return json({ error: "Unknown action", saved: false, test: null }, { status: 400 });
}

export default function SpecialLogic() {
  const d = useLoaderData<typeof loader>();
  const a = useActionData<typeof action>();
  const ev = (a as { events?: { found: number; sent: number; skipped: string[] } } | undefined)?.events;
  const [groups, setGroups] = useState<StoreConnectGroup[]>(d.groups);
  useEffect(() => setGroups(d.groups), [d.groups]);
  const dirty = JSON.stringify(groups) !== JSON.stringify(d.groups);
  const byId = useMemo(() => new Map(d.stores.map((s) => [s.id, s])), [d.stores]);
  const owner = (storeId: number, except: string) => groups.find((g) => g.id !== except && g.storeIds.includes(storeId));

  const patch = (id: string, p: Partial<StoreConnectGroup>) => setGroups((gs) => gs.map((g) => (g.id === id ? { ...g, ...p } : g)));
  const add = () => setGroups((gs) => [...gs, { id: newGroupId(), name: `Connected stores ${gs.length + 1}`, enabled: false, storeIds: [], blockOn: { ...DEFAULT_BLOCK_ON }, sameStore: false }]);
  const toggleStore = (g: StoreConnectGroup, sid: number) => {
    const has = g.storeIds.includes(sid);
    if (!has && g.storeIds.length >= MAX_STORES) return;
    const storeIds = has ? g.storeIds.filter((x) => x !== sid) : [...g.storeIds, sid];
    patch(g.id, { storeIds, enabled: storeIds.length >= MIN_STORES ? g.enabled : false });
  };

  return (
    <div className="max-w-4xl space-y-5">
      <PageHeader title="Special logic" description="Rules that run behind the scenes. Only you can see this page. Stores never see these settings, and customers only see the normal “pay online” message." icon="shield" />

      <div className="flex gap-1 border-b border-line">
        {TABS.map((t) => (
          <span key={t.id} className="-mb-px border-b-2 border-ink px-3 py-2 text-[13.5px] font-semibold">{t.label}</span>
        ))}
      </div>

      <section className="panel space-y-2 p-5 text-[13.5px] leading-relaxed">
        <h2 className="text-[15px] font-semibold">Store data connect</h2>
        <p className="text-ink-soft">
          Connect {MIN_STORES} to {MAX_STORES} stores that sell to the same customers. When a customer has a live order on one of them,
          Cash on Delivery is turned off for that mobile number on the others. Prepaid always stays open. Once the order is cancelled,
          returned or comes back (RTO), COD opens again.
        </p>
        <p className="text-[12.5px] text-ink-faint">A placed order that is never shipped stops counting after {PLACED_WINDOW_DAYS} days. A store can be in one group only.</p>
      </section>

      {a?.error && <Notice tone="warning">{a.error}</Notice>}
      {a?.saved && !a.error && <Notice tone="success">Saved. Checkouts use the new rules within 30 seconds.</Notice>}

      <Form method="post" className="space-y-4">
        <input type="hidden" name="intent" value="save" />
        <input type="hidden" name="groups" value={JSON.stringify(groups)} />
        {!groups.length && <div className="panel p-6 text-center text-[13.5px] text-ink-soft">No connected stores yet.</div>}
        {groups.map((g) => (
          <div key={g.id} className={`panel space-y-4 p-5 ${g.enabled ? "ring-1 ring-[#2dd496]" : ""}`}>
            <div className="flex flex-wrap items-center gap-3">
              <input value={g.name} onChange={(e) => patch(g.id, { name: e.target.value.slice(0, 60) })} className="input h-9 min-w-[220px] flex-1 font-medium" aria-label="Group name" />
              <label className={`inline-flex items-center gap-2 text-[13.5px] font-medium ${g.storeIds.length < MIN_STORES ? "opacity-50" : ""}`}>
                <input type="checkbox" checked={g.enabled} disabled={g.storeIds.length < MIN_STORES} onChange={(e) => patch(g.id, { enabled: e.target.checked })} className="h-4 w-4" />
                {g.enabled ? "On" : "Off"}
              </label>
              <button type="button" onClick={() => setGroups((gs) => gs.filter((x) => x.id !== g.id))} className="btn-secondary h-8 text-[12.5px] text-[#8e1f0b]">Remove</button>
            </div>

            <div>
              <p className="label mb-1.5">Stores <span className="font-normal text-ink-faint">({g.storeIds.length}/{MAX_STORES}, at least {MIN_STORES})</span></p>
              <div className="flex flex-wrap gap-1.5">
                {d.stores.map((s) => {
                  const on = g.storeIds.includes(s.id);
                  const other = owner(s.id, g.id);
                  const full = !on && g.storeIds.length >= MAX_STORES;
                  return (
                    <button key={s.id} type="button" disabled={Boolean(other) || full} onClick={() => toggleStore(g, s.id)}
                      title={other ? `Already in "${other.name}"` : full ? `Up to ${MAX_STORES} stores` : undefined}
                      className={`inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-[12.5px] transition ${on ? "border-ink bg-ink text-white" : "border-line bg-white hover:border-ink-soft"} disabled:cursor-not-allowed disabled:opacity-40`}>
                      {s.logoUrl ? <img src={s.logoUrl} alt="" className="h-4 w-4 rounded object-contain" /> : null}
                      {s.name}{on ? " ✓" : ""}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <p className="label mb-1.5">Block COD while the customer has an order that is</p>
                {(["placed", "inTransit", "delivered"] as const).map((k) => (
                  <label key={k} className="flex items-center gap-2 py-0.5 text-[13.5px]">
                    <input type="checkbox" checked={g.blockOn[k]} onChange={(e) => patch(g.id, { blockOn: { ...g.blockOn, [k]: e.target.checked } })} className="h-4 w-4" />
                    {k === "placed" ? "Placed or manifested (not shipped yet)" : k === "inTransit" ? "Shipped / in transit" : "Delivered"}
                  </label>
                ))}
                <p className="mt-1 text-[12px] text-ink-faint">Cancelled, failed, RTO and returned orders never block.</p>
              </div>
              <div>
                <p className="label mb-1.5">Which orders count</p>
                <label className="flex items-start gap-2 text-[13.5px]">
                  <input type="checkbox" checked={g.sameStore} onChange={(e) => patch(g.id, { sameStore: e.target.checked })} className="mt-0.5 h-4 w-4" />
                  <span>Also the customer's orders on the same store<span className="block text-[12px] text-ink-faint">Off: only orders on the other connected stores count.</span></span>
                </label>
              </div>
            </div>

            {g.storeIds.length > 0 && (
              <p className="text-[12.5px] text-ink-soft">
                {g.enabled ? "Live: " : "When on: "}a customer with a live order on {g.storeIds.map((id) => byId.get(id)?.name ?? id).join(" or ")} can only pay online on the {g.sameStore ? "connected stores" : "other connected stores"}.
              </p>
            )}
          </div>
        ))}
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" onClick={add} disabled={groups.length >= MAX_GROUPS} className="btn-secondary">Add connected stores</button>
          <SubmitButton className="btn-primary" busyText="Saving" disabled={!dirty}>Save</SubmitButton>
          {dirty && <span className="text-[12.5px] text-ink-faint">Unsaved changes</span>}
        </div>
      </Form>

      <section className="panel space-y-3 p-5">
        <h2 className="text-[15px] font-semibold">Order routing</h2>
        <p className="text-[13px] text-ink-soft">
          Every Nth order on one store is placed on another store, as a COD order. Prepaid orders always stay on their own store: if the Nth order is prepaid,
          the next COD order goes instead. The customer sees the normal checkout and thank-you page of the store they bought from. Routed orders get the tag
          “{OUTSOURCE_TAG}” on the receiving store and never name the other store. With “Purchase to original store's pixel” on, the Purchase goes only to the
          original store's Meta pixel and Conversions API (its ads keep learning); off, no Meta event is sent for the routed order. The receiving store and Google never get it.
        </p>
        <RouteRules routes={d.routes} stores={d.stores} />
        <Form method="post" className="flex flex-wrap items-center gap-3 border-t border-rule pt-3">
          <input type="hidden" name="intent" value="route-events" />
          <SubmitButton className="btn-secondary h-9" busyText="Sending">Send missed Purchase events</SubmitButton>
          <span className="text-[12.5px] text-ink-soft">Routed orders from the last 7 days whose Purchase hasn't reached the original store's Meta pixel yet.</span>
          {ev && (
            <p className="w-full text-[13px]">
              {ev.found === 0 ? "Nothing missed." : `${ev.sent} of ${ev.found} sent to Meta.`}
              {ev.skipped.length > 0 && <span className="block text-[12.5px] text-ink-soft">Not sent (cancelled, or COD Purchase is off for that store): {ev.skipped.join(", ")}</span>}
            </p>
          )}
        </Form>
      </section>

      <InboxRulesForm stores={d.stores} rules={d.inbox} />
      <SiteBotForm stores={d.stores} />
      <ServeForm stores={d.stores} links={d.served} prefixes={d.prefixes} renamed={(a as { renamed?: number } | undefined)?.renamed} />
      <MailForm stores={d.stores} />
      <WaiRulesForm stores={d.stores} rules={d.inbox.waiRules} />

      <section className="panel space-y-4 p-5">
        <div>
          <h2 className="text-[15px] font-semibold">Old website → another store</h2>
          <p className="mt-1 text-[13px] text-ink-soft">Make an old website look exactly like another store, and have every Cash on Delivery order placed on it created on that store with a tag (only the products you set, if any). The customer sees only the old website; the thank-you page, pixel and Purchase event stay the old store's.</p>
        </div>
        {(a as { copied?: string } | undefined)?.copied && <Notice tone="success">{(a as { copied?: string }).copied}</Notice>}
        <Form method="post" className="flex flex-wrap items-end gap-2" onSubmit={(e) => { if (!confirm("Copy the website? Products, categories, pages and menus the old store already has (same handle) are left as they are. Its design and checkout settings are replaced.")) e.preventDefault(); }}>
          <input type="hidden" name="intent" value="copy-site" />
          <label className="block"><span className="label">Copy website of</span>
            <select name="from" className="input h-9 w-52"><option value="">Choose store</option>{d.stores.map((s) => <option key={s.id} value={s.id}>{s.name} (#{s.id})</option>)}</select>
          </label>
          <label className="block"><span className="label">onto (old store)</span>
            <select name="to" className="input h-9 w-52"><option value="">Choose store</option>{d.stores.map((s) => <option key={s.id} value={s.id}>{s.name} (#{s.id})</option>)}</select>
          </label>
          <label className="flex h-9 items-center gap-2 text-[13px]"><input type="checkbox" name="productsOnly" /> Products only</label>
          <SubmitButton className="btn-secondary h-9" busyText="Copying">Copy website</SubmitButton>
        </Form>
        <Form method="post" className="flex flex-wrap items-end gap-2 border-t border-rule pt-3">
          <input type="hidden" name="intent" value="send-all" />
          <label className="block"><span className="label">COD orders of (old store)</span>
            <select name="from" className="input h-9 w-52"><option value="">Choose store</option>{d.stores.map((s) => <option key={s.id} value={s.id}>{s.name} (#{s.id})</option>)}</select>
          </label>
          <label className="block"><span className="label">are created on</span>
            <select name="to" className="input h-9 w-52"><option value="">Off (keep them)</option>{d.stores.map((s) => <option key={s.id} value={s.id}>{s.name} (#{s.id})</option>)}</select>
          </label>
          <label className="block"><span className="label">with tag</span><input name="tag" defaultValue="Old Store" className="input h-9 w-36" /></label>
          <label className="block"><span className="label">only these products (blank = all)</span><input name="products" placeholder="CiberModa Smartwatch" className="input h-9 w-56" /></label>
          <SubmitButton className="btn-primary h-9" busyText="Saving">Save</SubmitButton>
        </Form>
        {d.stores.some((s) => s.ordersTo) && (
          <ul className="space-y-0.5 text-[13px] text-ink-soft">
            {d.stores.filter((s) => s.ordersTo).map((s) => <li key={s.id}>On: COD orders of <b className="text-ink">{s.name}</b> go to <b className="text-ink">{d.stores.find((x) => x.id === s.ordersTo)?.name ?? `#${s.ordersTo}`}</b>, tagged “{s.ordersToTag || "Old Store"}”{s.ordersToProducts?.length ? <> · only {s.ordersToProducts.join(", ")}</> : null}. Its older and prepaid orders that haven't shipped move there too.</li>)}
          </ul>
        )}
      </section>

      <section className="panel space-y-3 p-5">
        <h2 className="text-[15px] font-semibold">Check a customer</h2>
        <p className="text-[13px] text-ink-soft">See what a customer would get at checkout on a store, using the saved rules.</p>
        <Form method="post" className="flex flex-wrap items-end gap-2">
          <input type="hidden" name="intent" value="test" />
          <label className="block"><span className="label">Mobile number</span><input name="phone" inputMode="numeric" placeholder="98xxxxxxxx" className="input h-9 w-44" /></label>
          <label className="block"><span className="label">Buying on</span>
            <select name="storeId" className="input h-9 w-56">{d.stores.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select>
          </label>
          <SubmitButton className="btn-secondary h-9" busyText="Checking">Check</SubmitButton>
        </Form>
        {a?.test && (
          <div className="rounded-lg bg-paper-sunk p-3 text-[13px]">
            <p className="font-medium">{a.test.blocked ? "COD blocked, prepaid open" : "COD open"} for {a.test.phone} on {a.test.store}</p>
            {!a.test.group && <p className="text-ink-soft">This store isn't in a connected group that is on.</p>}
            {a.test.hits.length > 0 && (
              <ul className="mt-1.5 space-y-0.5 text-ink-soft">
                {a.test.hits.map((h) => <li key={h.orderId}>{h.storeName} · order {h.orderId.slice(0, 12)} · {STATE_LABEL[h.state]} · {new Date(h.createdAt).toLocaleDateString("en-IN")}</li>)}
              </ul>
            )}
          </div>
        )}
      </section>
    </div>
  );
}

type RouteDraft = { id: string; on: boolean; from: number | ""; to: number | ""; every: number; onlyMeta: boolean; products: string; pixel: boolean; reset?: boolean };

function RouteRules({ routes, stores: all }: { routes: ResolvedRoute[]; stores: { id: number; name: string }[] }) {
  const init = (): RouteDraft[] => routes.map((r) => ({ id: r.id, on: r.on, from: r.from || "", to: r.to || "", every: r.every, onlyMeta: r.onlyMeta, products: r.products.join(", "), pixel: r.pixel }));
  const [list, setList] = useState<RouteDraft[]>(init);
  useEffect(() => setList(init()), [JSON.stringify(routes)]); // eslint-disable-line react-hooks/exhaustive-deps
  const set = (i: number, patch: Partial<RouteDraft>) => setList((l) => l.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const add = () => setList((l) => [...l, { id: `r${Date.now().toString(36)}`, on: true, from: "", to: "", every: 2, onlyMeta: true, products: "", pixel: false }]);
  const opts = all.map((s) => <option key={s.id} value={s.id}>{s.name} (#{s.id})</option>);
  return (
    <Form method="post" className="space-y-3">
      <input type="hidden" name="intent" value="routes" />
      <input type="hidden" name="routes" value={JSON.stringify(list)} />
      {list.length === 0 && <p className="text-[13px] text-ink-soft">No routing rules yet.</p>}
      {list.map((r, i) => {
        const live = routes.find((x) => x.id === r.id);
        return (
          <div key={r.id} className="space-y-2.5 rounded-xl border border-rule p-3.5">
            <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
              <label className="flex items-center gap-2 text-[13.5px] font-medium"><input type="checkbox" checked={r.on} onChange={(e) => set(i, { on: e.target.checked })} /> On</label>
              <label className="flex items-center gap-2 text-[13px]"><input type="checkbox" checked={r.onlyMeta} onChange={(e) => set(i, { onlyMeta: e.target.checked })} /> Only orders from Meta ads</label>
              <label className="flex items-center gap-2 text-[13px]"><input type="checkbox" checked={r.pixel} onChange={(e) => set(i, { pixel: e.target.checked })} /> Purchase to original store's pixel</label>
              <button type="button" onClick={() => setList((l) => l.filter((_, j) => j !== i))} className="ml-auto text-[12.5px] font-medium text-[#b42318] hover:underline">Remove rule</button>
            </div>
            <div className="flex flex-wrap items-end gap-2">
              <label className="block"><span className="label">Orders from</span>
                <select value={r.from} onChange={(e) => set(i, { from: Number(e.target.value) || "" })} className="input h-9 w-52"><option value="">Choose store</option>{opts}</select>
              </label>
              <label className="block"><span className="label">Every</span>
                <input type="number" min={ROUTE_MIN} max={ROUTE_MAX} value={r.every} onChange={(e) => set(i, { every: Number(e.target.value) })} className="input h-9 w-20" />
              </label>
              <label className="block"><span className="label">th order goes to</span>
                <select value={r.to} onChange={(e) => set(i, { to: Number(e.target.value) || "" })} className="input h-9 w-52"><option value="">Choose store</option>{opts}</select>
              </label>
            </div>
            <label className="block"><span className="label">Only these products (blank = every product)</span>
              <input value={r.products} onChange={(e) => set(i, { products: e.target.value })} placeholder="e.g. CiberModa Smartwatch" className="input h-9 w-full max-w-md" />
              <span className="mt-1 block text-[12px] text-ink-faint">Words from the product name, separate products with commas. Orders without them are never routed and don't count.</span>
            </label>
            <div className="flex flex-wrap items-center gap-4 text-[12.5px] text-ink-faint">
              {live && <span>Counted since the last routed order: {live.count} of {live.every - 1}{live.count >= live.every - 1 ? " · the next matching COD order is routed" : ""} · Routed so far: {live.routed}</span>}
              {live && <label className="flex items-center gap-2 text-ink-soft"><input type="checkbox" checked={Boolean(r.reset)} onChange={(e) => set(i, { reset: e.target.checked })} /> Start counting again from 0</label>}
            </div>
          </div>
        );
      })}
      <div className="flex flex-wrap gap-2">
        {list.length < MAX_ROUTES_UI && <button type="button" onClick={add} className="btn-secondary h-9">Add routing rule</button>}
        <SubmitButton className="btn-primary h-9" busyText="Saving">Save routing</SubmitButton>
      </div>
    </Form>
  );
}

/** Website assistant: which stores get the chat on their website. */
function SiteBotForm({ stores: all }: { stores: { id: number; name: string; siteBot: boolean }[] }) {
  return (
    <section className="panel space-y-4 p-5">
      <div>
        <h2 className="text-[15px] font-semibold">Website assistant</h2>
        <p className="mt-1 text-[13px] text-ink-soft">A chat bubble on the store's website. It answers about products, prices, delivery time to a pincode, COD, warranty and returns (from the store's pages and Wai's info and rules), checks an order's status, and can place a Cash-on-Delivery order after taking the name, mobile number and full address. Its orders get the tag “Ordered via website chat” and go to the callers as usual.</p>
      </div>
      <Form method="post" className="space-y-3" key={all.map((s) => `${s.id}${s.siteBot}`).join()}>
        <input type="hidden" name="intent" value="site-bot" />
        <div className="flex flex-wrap gap-1.5">
          {all.map((s) => (
            <label key={s.id} className="flex cursor-pointer items-center gap-1.5 rounded-lg border border-rule px-2.5 py-1 text-[12.5px] has-[:checked]:border-[rgb(var(--brand))] has-[:checked]:bg-[rgb(var(--brand)/0.08)]">
              <input type="checkbox" name="storeIds" value={s.id} defaultChecked={s.siteBot} className="h-3.5 w-3.5" />#{s.id} {s.name}
            </label>
          ))}
        </div>
        <SubmitButton className="btn-primary h-9" busyText="Saving">Save</SubmitButton>
      </Form>
    </section>
  );
}

/** Mail inbox: which stores get Mail (they then connect their own mailbox). */
function MailForm({ stores: all }: { stores: { id: number; name: string; mailEnabled: boolean }[] }) {
  return (
    <section className="panel space-y-4 p-5">
      <div>
        <h2 className="text-[15px] font-semibold">Mail inbox</h2>
        <p className="mt-1 text-[13px] text-ink-soft">The store connects its own mailbox (Zoho, Gmail, Outlook…) and reads, replies and writes mail in Growpefy. The delivery manager can also mail the courier's NDR team from a delivery alert. Only for the stores ticked here.</p>
      </div>
      <Form method="post" className="space-y-3" key={all.map((s) => `${s.id}${s.mailEnabled}`).join()}>
        <input type="hidden" name="intent" value="mail-on" />
        <div className="flex flex-wrap gap-1.5">
          {all.map((s) => (
            <label key={s.id} className="flex cursor-pointer items-center gap-1.5 rounded-lg border border-rule px-2.5 py-1 text-[12.5px] has-[:checked]:border-[rgb(var(--brand))] has-[:checked]:bg-[rgb(var(--brand)/0.08)]">
              <input type="checkbox" name="storeIds" value={s.id} defaultChecked={s.mailEnabled} className="h-3.5 w-3.5" />#{s.id} {s.name}
            </label>
          ))}
        </div>
        <SubmitButton className="btn-primary h-9" busyText="Saving">Save</SubmitButton>
      </Form>
    </section>
  );
}

function WaiRulesForm({ stores: all, rules }: { stores: { id: number; name: string }[]; rules: { text: string; storeIds: number[] } }) {
  return (
    <section className="panel space-y-4 p-5">
      <div>
        <h2 className="text-[15px] font-semibold">Wai: your rules</h2>
        <p className="mt-1 text-[13px] text-ink-soft">What Wai must say on these stores (open box, returns, which apps work…). Wai follows these before the store's own info. Stores never see this.</p>
      </div>
      <Form method="post" className="space-y-3" key={JSON.stringify(rules)}>
        <input type="hidden" name="intent" value="wai-rules" />
        <textarea name="text" defaultValue={rules.text} rows={12} maxLength={6000} className="input text-[13px] leading-relaxed" placeholder="Open box: …" />
        <div className="flex flex-wrap gap-1.5">
          {all.map((s) => (
            <label key={s.id} className="flex cursor-pointer items-center gap-1.5 rounded-lg border border-rule px-2.5 py-1 text-[12.5px] has-[:checked]:border-[rgb(var(--brand))] has-[:checked]:bg-[rgb(var(--brand)/0.08)]">
              <input type="checkbox" name="storeIds" value={s.id} defaultChecked={rules.storeIds.includes(s.id)} className="h-3.5 w-3.5" />#{s.id} {s.name}
            </label>
          ))}
        </div>
        <SubmitButton className="btn-primary h-9" busyText="Saving">Save Wai rules</SubmitButton>
      </Form>
    </section>
  );
}

function InboxRulesForm({ stores: all, rules }: { stores: { id: number; name: string }[]; rules: { hideDelivered: number[]; stopWaiDelivered: number[] } }) {
  const Pick = ({ name, picked }: { name: string; picked: number[] }) => (
    <div className="flex flex-wrap gap-1.5">
      {all.map((s) => (
        <label key={s.id} className="flex cursor-pointer items-center gap-1.5 rounded-lg border border-rule px-2.5 py-1 text-[12.5px] has-[:checked]:border-[rgb(var(--brand))] has-[:checked]:bg-[rgb(var(--brand)/0.08)]">
          <input type="checkbox" name={name} value={s.id} defaultChecked={picked.includes(s.id)} className="h-3.5 w-3.5" />#{s.id} {s.name}
        </label>
      ))}
    </div>
  );
  return (
    <section className="panel space-y-4 p-5">
      <div>
        <h2 className="text-[15px] font-semibold">Inbox and Wai rules</h2>
        <p className="mt-1 text-[13px] text-ink-soft">
          On every store, Wai stops replying to a customer once one of their orders is cancelled on a confirmation call, until someone in the team turns Wai back on in that chat.
        </p>
      </div>
      <Form method="post" className="space-y-4" key={JSON.stringify(rules)}>
        <input type="hidden" name="intent" value="inbox-rules" />
        <div className="space-y-1.5">
          <p className="text-[13.5px] font-medium">Hide delivered customers</p>
          <p className="text-[12.5px] text-ink-faint">A customer with even one delivered order on the store never shows in its inbox, and Wai never replies to them.</p>
          <Pick name="hideDelivered" picked={rules.hideDelivered} />
        </div>
        <div className="space-y-1.5">
          <p className="text-[13.5px] font-medium">Stop Wai after delivery</p>
          <p className="text-[12.5px] text-ink-faint">As soon as an order is delivered, Wai stops replying to that customer. The chat stays in the inbox and the team can turn Wai back on.</p>
          <Pick name="stopWaiDelivered" picked={rules.stopWaiDelivered} />
        </div>
        <SubmitButton className="btn-primary h-9" busyText="Saving">Save inbox rules</SubmitButton>
      </Form>
    </section>
  );
}

function ServeForm({ stores: all, links, prefixes, renamed }: { stores: { id: number; name: string }[]; links: ServeLink[]; prefixes: Record<string, string>; renamed?: number }) {
  const rows: ServeLink[] = [...links, { on: false, client: 0, host: 0, tag: "A1", shipFeePaise: 200 }];
  return (
    <section className="panel space-y-4 p-5">
      <div>
        <h2 className="text-[15px] font-semibold">Serve a store with another store's team</h2>
        <p className="mt-1 text-[13px] text-ink-soft">The client store (no team, no courier of its own) is worked by the host store's team: its orders show in the host's Calls and Out for delivery with a badge, and ship on the host's courier. They stay on the client store, never in the host's Orders or P&L. The client's P&L carries shipping at the courier's rate + the fee below (on every shipment and again on an RTO), and the host team's pay per shipped order (this month so far: host team salaries ÷ all shipped orders). Stores never see this.</p>
      </div>
      {renamed != null && renamed > 0 && <Notice tone="success">{renamed} existing orders got the new prefix.</Notice>}
      <Form method="post" className="space-y-3" key={JSON.stringify(links) + JSON.stringify(prefixes)}>
        <input type="hidden" name="intent" value="served" />
        {rows.map((l, i) => (
          <div key={i} className="grid gap-2 rounded-xl border border-rule p-3 sm:grid-cols-[auto_1fr_1fr_70px_80px_90px]">
            <label className="flex items-center gap-1.5 text-[12.5px]"><input type="checkbox" name="on" value={i} defaultChecked={l.on} className="h-3.5 w-3.5" />On</label>
            <label className="text-[12px] text-ink-soft">Client store (served)
              <select name="client" defaultValue={l.client || ""} className="input mt-1 h-9 text-[13px]"><option value="">—</option>{all.map((s) => <option key={s.id} value={s.id}>#{s.id} {s.name}</option>)}</select>
            </label>
            <label className="text-[12px] text-ink-soft">Host store (team + courier)
              <select name="host" defaultValue={l.host || ""} className="input mt-1 h-9 text-[13px]"><option value="">—</option>{all.map((s) => <option key={s.id} value={s.id}>#{s.id} {s.name}</option>)}</select>
            </label>
            <label className="text-[12px] text-ink-soft">Badge<input name="tag" defaultValue={l.tag} maxLength={6} className="input mt-1 h-9 text-[13px]" /></label>
            <label className="text-[12px] text-ink-soft">Fee ₹ / shipment<input name="fee" type="number" min={0} step="0.5" defaultValue={l.shipFeePaise / 100} className="input mt-1 h-9 text-[13px]" /></label>
            <label className="text-[12px] text-ink-soft">Order prefix<input name="prefix" defaultValue={l.client ? prefixes[String(l.client)] ?? "" : ""} maxLength={6} placeholder="AM" className="input mt-1 h-9 text-[13px]" /></label>
            <label className="flex items-center gap-1.5 text-[12px] text-ink-soft sm:col-span-6"><input type="checkbox" name="rename" value={i} className="h-3.5 w-3.5" />Also put the prefix on the client's existing orders (#1023 → #AM1023)</label>
          </div>
        ))}
        <SubmitButton className="btn-primary h-9" busyText="Saving">Save</SubmitButton>
      </Form>
    </section>
  );
}
