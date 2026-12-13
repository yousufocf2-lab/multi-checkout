import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/node";
import { orderValueSql } from "~/lib/order-value.server";
import { json, redirect } from "@remix-run/node";
import { Form, Link, useActionData, useLoaderData, useNavigation, useSearchParams } from "@remix-run/react";
import { useMemo, useState } from "react";
import { Icon } from "~/components/Icons";
import { inArray, sql } from "drizzle-orm";
import { EmptyState, Notice, PageHeader, StatusBadge } from "~/components/ui";
import { courierAccounts, db, orders, platformSettings, stores as storesTable, users } from "~/db.server";
import { requireSuperAdmin, requireViewer, viewerStores } from "~/lib/auth.server";
import { eq } from "drizzle-orm";
import { storePath } from "~/lib/store-code";

export async function loader({ request }: LoaderFunctionArgs) {
  const viewer = await requireViewer(request);
  const list = await viewerStores(viewer);
  const ids = list.map((s) => s.id);
  const isAdmin = viewer.role === "admin";
  // One store and a page asked for: no point picking, open it straight away
  const next = new URL(request.url).searchParams.get("next") ?? "";
  if (!isAdmin && list.length === 1 && SECTIONS[next]) throw redirect(`${storePath(list[0].id)}/${next}`);
  const [stats, owners, couriers] = await Promise.all([
    ids.length
      ? db.select({
          storeId: orders.storeId,
          count: sql<number>`count(*)::int`,
          revenue: sql<string>`coalesce(sum(${orderValueSql} - ${orders.refunded}), 0)`,
        }).from(orders).where(sql`${inArray(orders.storeId, ids)} and ${orders.status} in ('paid','cod_placed')`).groupBy(orders.storeId)
      : [],
    isAdmin ? db.select({ id: users.id, name: users.name }).from(users) : [],
    isAdmin && ids.length ? db.select({ storeId: courierAccounts.storeId, n: sql<number>`count(*)::int` }).from(courierAccounts).where(inArray(courierAccounts.storeId, ids)).groupBy(courierAccounts.storeId) : [],
  ]);
  const courierBy = new Map(couriers.map((c) => [c.storeId, c.n]));
  const by = new Map(stats.map((s) => [s.storeId, s]));
  const ownerName = new Map(owners.map((o) => [o.id, o.name]));
  return json({
    isAdmin, superAdmin: isAdmin && !viewer.staff,
    stores: list.map((s) => ({
      id: s.id, name: s.name, domain: s.shopDomain, active: s.active, logoUrl: s.logoUrl,
      connect: s.platform === "shopify" && !s.adminToken ? s.connectStatus : null,
      shopifyReady: s.platform === "woocommerce" ? Boolean(s.wooSecret) : Boolean(s.adminToken), platform: s.platform === "woocommerce" ? "WooCommerce" : "Shopify", payuReady: Boolean(s.payuKey && s.payuSalt), adsReady: Boolean((s.metaAdAccountId && s.metaAccessToken) || (s.googleRefreshToken && s.googleAdsCustomerId)),
      orders: by.get(s.id)?.count ?? 0, revenue: Number(by.get(s.id)?.revenue ?? 0) / 100,
      owner: s.ownerId ? ownerName.get(s.ownerId) ?? null : null,
      // Super admin list: what is set up
      siteDomain: s.storefrontDomain ?? null, domainLive: Boolean(s.storefrontDomain && s.storefrontDomainStatus === "live"),
      logistics: (courierBy.get(s.id) ?? 0) > 0,
      gateway: (s.gateways ?? []).length > 0 || Boolean(s.payuKey && s.payuSalt) || Boolean(s.payViaStoreId),
      createdAt: s.createdAt.toISOString(),
    })),
  });
}

/** Super admin: delete several stores at once. Stores with orders, or used by special logic, are never deleted here. */
export async function action({ request }: ActionFunctionArgs) {
  await requireSuperAdmin(request);
  const fd = await request.formData();
  if (fd.get("intent") !== "bulk-delete") return json({ ok: null, error: "Unknown action" }, { status: 400 });
  const ids = [...new Set(fd.getAll("id").map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 200);
  if (!ids.length) return json({ ok: null, error: "Select at least one store." }, { status: 400 });
  if (String(fd.get("confirm") ?? "").trim().toUpperCase() !== `DELETE ${ids.length}`) return json({ ok: null, error: `Type DELETE ${ids.length} to confirm.` }, { status: 400 });
  const withOrders = new Set((await db.select({ id: orders.storeId }).from(orders).where(inArray(orders.storeId, ids)).groupBy(orders.storeId)).map((r) => r.id));
  const [ps] = await db.select({ s: platformSettings.specialLogic }).from(platformSettings).where(eq(platformSettings.id, 1)).limit(1);
  const special = new Set<number>([
    ...(ps?.s?.storeConnect?.groups ?? []).flatMap((g) => g.storeIds ?? []),
    ...(ps?.s?.orderRoutes ?? (ps?.s?.orderRoute ? [ps.s.orderRoute] : [])).flatMap((r) => [r.from, r.to]),
  ]);
  const allowed = ids.filter((id) => !withOrders.has(id) && !special.has(id));
  const done: number[] = [], failed: number[] = [];
  for (const id of allowed) {
    try { await db.delete(storesTable).where(eq(storesTable.id, id)); done.push(id); }
    catch (e) { failed.push(id); console.error(`[stores] delete #${id}:`, e instanceof Error ? e.message : e); }
  }
  const kept = ids.length - allowed.length;
  console.log(`[stores] bulk delete ${done.join(",")} (kept ${kept}, failed ${failed.join(",")})`);
  return json({
    ok: `Deleted ${done.length} store${done.length === 1 ? "" : "s"}.${kept ? ` ${kept} kept: they have orders or are used in Special logic.` : ""}${failed.length ? ` Couldn't delete #${failed.join(", #")}.` : ""}`,
    error: null,
  });
}

const SECTIONS: Record<string, string> = {
  promotions: "discounts", discounts: "product discounts", coupons: "coupons", offers: "bank offers", gifts: "free gifts", shipping: "shipping",
  settings: "store profile", locations: "locations", checkout: "checkout settings", "payment-rules": "payment offers", payments: "payments", design: "checkout design", install: "setup", wallet: "wallet", rto: "RTO Suite",
  logistics: "logistics", "rto-shield": "RTO Shield", funnel: "checkout funnel", profit: "sales and profit", drafts: "draft orders",
  catalog: "products", collections: "collections", inventory: "inventory", themes: "themes", pages: "pages", website: "domains", integrations: "integrations", "to-ship": "orders to ship",
  remittance: "P&L Analytics", inbox: "WhatsApp inbox", "message-usage": "message usage",
};

export default function StoresList() {
  const { stores, isAdmin, superAdmin } = useLoaderData<typeof loader>();
  const [params] = useSearchParams();
  const next = params.get("next") ?? "";
  const picking = Boolean(SECTIONS[next]);
  const open = (id: number) => (picking ? `${storePath(id)}/${next}` : `/dashboard/select?store=${id}&to=/dashboard`);
  return (
    <>
      <PageHeader title={picking ? "Choose a store" : "All stores"}
        description={picking ? `Pick the store whose ${SECTIONS[next]} you want to manage. You can switch any time from the store menu.` : "Every store on your Growpefy account."}
        actions={!picking && (isAdmin ? <Link to="/dashboard/stores/new" className="btn-primary"><Icon name="plus" className="h-4 w-4" />Connect a store</Link> : <Link to="/dashboard/stores/create" className="btn-primary"><Icon name="plus" className="h-4 w-4" />Add a store</Link>)} />
      {isAdmin && !picking && stores.length > 0 ? <AdminStoreTable stores={stores} superAdmin={superAdmin} /> : stores.length === 0 ? (
        <EmptyState title="No stores yet" action={isAdmin ? <Link to="/dashboard/stores/new" className="btn-primary">Connect a store</Link> : <Link to="/dashboard/stores/create" className="btn-primary">Create your store</Link>}>
          {isAdmin ? "Add the first store to start taking orders." : "Your website, checkout, COD and payments in one place."}
        </EmptyState>
      ) : (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {stores.map((s) => (
            <div key={s.id} className="panel flex flex-col p-4 transition hover:shadow-lift">
              <Link to={open(s.id)} className="flex items-center gap-3">
                <span className="flex h-11 w-11 shrink-0 items-center justify-center overflow-hidden rounded-xl border border-rule bg-surface text-base font-semibold">
                  {s.logoUrl ? <img src={s.logoUrl} alt="" className="h-full w-full object-contain p-1" /> : s.name.slice(0, 1)}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-semibold"><span className="mr-1 text-ink-faint">#{s.id}</span>{s.name}</span>
                  <span className="block truncate text-xs text-ink-faint">{s.domain}</span>
                </span>
                <StatusBadge status={s.active ? "live" : "off"} />
              </Link>
              {s.connect === "requested" && <p className="mt-3 rounded-lg bg-amber-50 px-2.5 py-1.5 text-xs text-amber-900">We're setting up your Shopify app. You'll get WhatsApp + email.</p>}
              {s.connect === "ready" && <Link to={`${storePath(s.id)}/install`} className="mt-3 block rounded-lg bg-emerald-50 px-2.5 py-1.5 text-xs font-semibold text-good">Your app is ready → Connect store</Link>}
              <div className="mt-3 flex flex-wrap gap-1.5 text-xs">
                <Check ok={s.shopifyReady} label={s.platform} /><Check ok={s.payuReady} label="PayU" /><Check ok={s.adsReady} label="Meta ads" />
              </div>
              <dl className="num mt-4 grid grid-cols-2 gap-3 border-t border-rule pt-3 text-sm">
                <div><dt className="text-xs text-ink-faint">Orders</dt><dd className="font-semibold">{s.orders.toLocaleString("en-IN")}</dd></div>
                <div><dt className="text-xs text-ink-faint">Revenue</dt><dd className="font-semibold">₹{Math.round(s.revenue).toLocaleString("en-IN")}</dd></div>
              </dl>
              {isAdmin && <p className="mt-2 text-xs text-ink-faint">Owner: {s.owner ?? "You"}</p>}
              <div className="mt-4 flex gap-2">
                <Link to={open(s.id)} className="btn-primary flex-1 py-2">{picking ? `Open ${SECTIONS[next]}` : "Open dashboard"}</Link>
                {!picking && <Link to={`${storePath(s.id)}/settings`} className="btn-secondary py-2">Settings</Link>}
              </div>
            </div>
          ))}
        </div>
      )}
    </>
  );
}

function Check({ ok, label }: { ok: boolean; label: string }) {
  return (
    <span className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 ${ok ? "bg-emerald-50 text-good" : "bg-paper-sunk text-ink-faint"}`}>
      <span aria-hidden>{ok ? "✓" : "–"}</span>{label}<span className="sr-only">{ok ? "connected" : "not connected"}</span>
    </span>
  );
}

type Row = ReturnType<typeof useLoaderData<typeof loader>>["stores"][number];
type Tri = "all" | "yes" | "no";

function AdminStoreTable({ stores, superAdmin }: { stores: Row[]; superAdmin: boolean }) {
  const a = useActionData<typeof action>();
  const busy = useNavigation().state !== "idle";
  const [q, setQ] = useState("");
  const [f, setF] = useState<{ domain: Tri; logistics: Tri; gateway: Tri; orders: Tri }>({ domain: "all", logistics: "all", gateway: "all", orders: "all" });
  const [sort, setSort] = useState<"id" | "name" | "orders" | "revenue" | "created">("id");
  const [desc, setDesc] = useState(false);
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const match = (t: Tri, v: boolean) => t === "all" || (t === "yes") === v;
  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const list = stores.filter((s) => (!needle || `#${s.id} ${s.name} ${s.domain} ${s.siteDomain ?? ""} ${s.owner ?? ""}`.toLowerCase().includes(needle))
      && match(f.domain, s.domainLive) && match(f.logistics, s.logistics) && match(f.gateway, s.gateway) && match(f.orders, s.orders > 0));
    const key = (s: Row) => (sort === "name" ? s.name.toLowerCase() : sort === "orders" ? s.orders : sort === "revenue" ? s.revenue : sort === "created" ? s.createdAt : s.id);
    list.sort((x, y) => { const a1 = key(x), b1 = key(y); const c = a1 < b1 ? -1 : a1 > b1 ? 1 : 0; return desc ? -c : c; });
    return list;
  }, [stores, q, f, sort, desc]); // eslint-disable-line react-hooks/exhaustive-deps
  const allPicked = rows.length > 0 && rows.every((r) => picked.has(r.id));
  const toggleAll = () => setPicked((p) => { const n = new Set(p); if (allPicked) rows.forEach((r) => n.delete(r.id)); else rows.forEach((r) => n.add(r.id)); return n; });
  const toggle = (id: number) => setPicked((p) => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const head = (k: typeof sort, label: string, cls = "") => (
    <th className={`px-3 py-2 font-medium ${cls}`}><button type="button" onClick={() => { if (sort === k) setDesc(!desc); else { setSort(k); setDesc(k !== "id" && k !== "name"); } }} className="hover:text-ink">{label}{sort === k ? (desc ? " ↓" : " ↑") : ""}</button></th>
  );
  const Filter = ({ k, label }: { k: keyof typeof f; label: string }) => (
    <label className="flex items-center gap-1.5 text-[12.5px] text-ink-soft">{label}
      <select value={f[k]} onChange={(e) => setF({ ...f, [k]: e.target.value as Tri })} className="input h-8 w-auto py-0 text-[12.5px]">
        <option value="all">All</option><option value="yes">{k === "orders" ? "Has orders" : "Connected"}</option><option value="no">{k === "orders" ? "No orders" : "Not connected"}</option>
      </select>
    </label>
  );
  const Dot = ({ ok, text }: { ok: boolean; text?: string | null }) => (
    <span className={`inline-flex items-center gap-1 text-[12.5px] ${ok ? "text-good" : "text-ink-faint"}`}>{ok ? "✓" : "–"}{text ? <span className="max-w-[160px] truncate">{text}</span> : null}</span>
  );
  const ids = [...picked].filter((id) => stores.some((s) => s.id === id));
  return (
    <div className="space-y-3">
      {a?.ok && <Notice tone="success">{a.ok}</Notice>}
      {a?.error && <Notice tone="error">{a.error}</Notice>}
      <div className="panel flex flex-wrap items-center gap-3 p-3">
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search number, name, domain or owner" className="input h-8 w-64 text-[13px]" />
        <Filter k="domain" label="Domain" /><Filter k="logistics" label="Logistics" /><Filter k="gateway" label="Payment gateway" /><Filter k="orders" label="Orders" />
        <span className="ml-auto text-[12.5px] text-ink-faint">{rows.length} of {stores.length} stores</span>
      </div>
      {superAdmin && ids.length > 0 && (
        <Form method="post" className="panel flex flex-wrap items-center gap-3 border-bad/40 p-3" onSubmit={(e) => { if (!confirm(`Delete ${ids.length} store${ids.length === 1 ? "" : "s"} for good? Their products, pages, settings and team access go too. Stores with orders or used in Special logic are skipped.`)) e.preventDefault(); }}>
          <input type="hidden" name="intent" value="bulk-delete" />
          {ids.map((id) => <input key={id} type="hidden" name="id" value={id} />)}
          <span className="text-[13px] font-medium">{ids.length} selected</span>
          <input name="confirm" placeholder={`Type DELETE ${ids.length}`} className="input h-8 w-40 text-[13px]" autoComplete="off" />
          <button type="submit" disabled={busy} className="btn h-8 bg-bad px-3 text-[13px] text-white disabled:opacity-60">{busy ? "Deleting…" : "Delete selected"}</button>
          <button type="button" onClick={() => setPicked(new Set())} className="text-[12.5px] text-ink-soft hover:underline">Clear</button>
        </Form>
      )}
      <div className="panel overflow-x-auto">
        <table className="w-full min-w-[980px] text-left text-[13px]">
          <thead className="border-b border-rule text-[12px] text-ink-faint">
            <tr>
              {superAdmin && <th className="w-9 px-3 py-2"><input type="checkbox" checked={allPicked} onChange={toggleAll} aria-label="Select all shown" /></th>}
              {head("id", "No.", "w-14")}{head("name", "Store")}
              <th className="px-3 py-2 font-medium">Domain</th><th className="px-3 py-2 font-medium">Logistics</th><th className="px-3 py-2 font-medium">Payment gateway</th>
              {head("orders", "Orders", "text-right")}{head("revenue", "Revenue", "text-right")}<th className="px-3 py-2 font-medium">Owner</th>{head("created", "Created")}<th className="px-3 py-2" />
            </tr>
          </thead>
          <tbody className="divide-y divide-rule">
            {rows.map((s) => (
              <tr key={s.id} className={picked.has(s.id) ? "bg-[rgb(var(--brand)/0.05)]" : "hover:bg-paper"}>
                {superAdmin && <td className="px-3 py-2"><input type="checkbox" checked={picked.has(s.id)} onChange={() => toggle(s.id)} aria-label={`Select ${s.name}`} /></td>}
                <td className="num px-3 py-2 font-semibold text-ink-soft">#{s.id}</td>
                <td className="px-3 py-2"><Link to={`/dashboard/select?store=${s.id}&to=/dashboard`} className="font-medium hover:underline">{s.name}</Link><span className="block max-w-[220px] truncate text-[11.5px] text-ink-faint">{s.domain}</span></td>
                <td className="px-3 py-2"><Dot ok={s.domainLive} text={s.siteDomain} /></td>
                <td className="px-3 py-2"><Dot ok={s.logistics} /></td>
                <td className="px-3 py-2"><Dot ok={s.gateway} /></td>
                <td className="num px-3 py-2 text-right">{s.orders.toLocaleString("en-IN")}</td>
                <td className="num px-3 py-2 text-right">₹{Math.round(s.revenue).toLocaleString("en-IN")}</td>
                <td className="max-w-[140px] truncate px-3 py-2 text-ink-soft">{s.owner ?? "—"}</td>
                <td className="num px-3 py-2 text-ink-soft">{new Date(s.createdAt).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "2-digit" })}</td>
                <td className="px-3 py-2 text-right"><Link to={`${storePath(s.id)}/settings`} className="text-[12.5px] text-ink-soft hover:underline">Settings</Link></td>
              </tr>
            ))}
            {rows.length === 0 && <tr><td colSpan={11} className="px-3 py-8 text-center text-ink-faint">No stores match these filters.</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}
