import type { LoaderFunctionArgs } from "@remix-run/node";
import { requireStore } from "~/lib/auth.server";
import { json, redirect } from "@remix-run/node";
import { Link, useLoaderData } from "@remix-run/react";
import { useEffect, useState } from "react";
import { Icon } from "~/components/Icons";
import { RangePicker } from "~/components/Overview";
import { HomeView } from "~/components/HomeView";
import { homeTasks, setupGuide } from "~/lib/home.server";
import { StoreFilter } from "~/components/StoreFilter";
import { EmptyState } from "~/components/ui";
import { can, requireViewer, viewerStores, type Viewer } from "~/lib/auth.server";
import { AdminOverview, type AdminData } from "~/components/AdminOverview";
import { platformOrders } from "~/lib/admin.server";
import { funnel, listClients } from "~/lib/clients.server";
import { listLeads, syncMetaLeads, upcomingDemos } from "~/lib/leads.server";
import { earliestLead, marketingReport } from "~/lib/marketing.server";
import { selectedStore } from "~/lib/selection.server";
import { lastSnapshot, listRecharges } from "~/lib/recharges.server";
import { selectedStoreIds } from "~/components/StoreFilter";
import type { Store } from "~/db.server";
import type { Range } from "~/lib/dates";
import { resolveRange } from "~/lib/dates";
import { dashboardScope } from "~/lib/selection.server";
import { earliestDate, loadLeaderboard, loadOverview, orderCounts } from "~/lib/stats.server";
import { onlyOrderCount } from "~/lib/team";
import { storePath } from "~/lib/store-code";

const greet = () => {
  const hour = Number(new Intl.DateTimeFormat("en-IN", { hour: "numeric", hourCycle: "h23", timeZone: "Asia/Kolkata" }).format(new Date()));
  return hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon" : "Good evening";
};

/** Admin home: Growpefy's own ads, leads, orders across stores and onboarding. Each part needs its permission. */
async function adminHome(request: Request, viewer: Viewer & { role: "admin" }, all: Store[]): Promise<AdminData> {
  const params = new URL(request.url).searchParams;
  const range: Range = resolveRange(params, await earliestLead());
  const picked = selectedStoreIds(params).filter((id) => all.some((s) => s.id === id));
  const scope = picked.length ? all.filter((s) => picked.includes(s.id)) : all;
  const since = new Date(`${range.since}T00:00:00+05:30`).getTime();
  const todayIst = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());

  const [ads, leads, orders, clients] = await Promise.all([
    can(viewer, "marketing") ? marketingReport(range).then((r) => {
      const card = (p: typeof r.meta, live: string) => ({
        connected: p.connected, error: p.error, spend: p.spend, leads: p.leads, cpl: p.cpl, clicks: p.clicks,
        campaigns: p.campaigns.length, active: p.campaigns.filter((c) => c.status === live).length,
      });
      const top = [...r.meta.campaigns.map((c) => ({ ...c, p: "meta" as const })), ...r.google.campaigns.map((c) => ({ ...c, p: "google" as const }))]
        .sort((x, y) => y.leads - x.leads || y.spend - x.spend).slice(0, 4)
        .map((c) => ({ id: `${c.p}-${c.id}`, p: c.p, name: c.name, status: c.status, spend: c.spend, leads: c.leads, cpl: c.cpl }));
      return {
        meta: card(r.meta, "Active"), google: card(r.google, "Enabled"), spend: r.totals.spend, leads: r.totals.platformLeads, cpl: r.totals.cpl,
        top, daily: r.series.slice(-14).map((x) => ({ label: x.longLabel, spend: x.meta + x.google, leads: x.adLeads })),
      };
    }).then(async (ads) => {
      if (!ads) return ads;
      // Growpefy's Meta balance (last reading) and what we recharged this month
      const monthStart = new Date(`${todayIst.slice(0, 8)}01T00:00:00+05:30`);
      const [snap, month] = await Promise.all([lastSnapshot(null), listRecharges(null, monthStart)]);
      return { ...ads, balance: snap ? snap.availablePaise / 100 : null, monthRecharged: month.reduce((a, x) => a + x.amountPaise, 0) / 100, monthRecharges: month.length };
    }).catch(() => null) : null,
    can(viewer, "leads") ? (async () => {
      await syncMetaLeads();
      const [list, upcoming] = await Promise.all([listLeads(), upcomingDemos(3)]);
      const day = (iso: string) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date(iso));
      return {
        inRange: list.filter((l) => new Date(l.createdAt).getTime() >= since).length,
        today: list.filter((l) => day(l.createdAt) === todayIst).length,
        toCall: list.filter((l) => l.status === "new").length,
        demos: list.filter((l) => l.status === "demo_scheduled").length,
        customers: list.filter((l) => l.status === "customer").length,
        recent: list.slice(0, 7).map((l) => ({ key: l.key, kind: l.kind, name: l.name, phone: l.phone, source: l.source, status: l.status, detail: l.detail, createdAt: l.createdAt })),
        upcoming: upcoming.map((u) => ({ key: u.key, name: u.name, demoAt: u.demoAt })),
      };
    })() : null,
    can(viewer, "stores") ? platformOrders(scope, range).then((o) => ({ ...o, allStores: all.map((s) => ({ id: s.id, name: s.name })), picked })) : null,
    can(viewer, "clients") ? listClients().then((list) => ({
      funnel: funnel(list),
      recent: list.slice(0, 6).map((c) => ({ id: c.id, name: c.name, next: c.next?.label ?? null, reached: c.reached, createdAt: c.createdAt, urgency: c.signup?.urgency ?? null })),
    })) : null,
  ]);
  return { greeting: greet(), who: viewer.staff?.name.split(" ")[0] ?? "Yusuf", range, ads, leads, orders, clients };
}

export async function loader({ request }: LoaderFunctionArgs) {
  const viewer = await requireViewer(request);
  const all = await viewerStores(viewer);
  // Admin's own panel unless a client's store is open (then the store's overview, as the owner sees it)
  const openStore = viewer.role === "admin" ? await selectedStore(request) : null;
  if (viewer.role === "admin" && !openStore) {
    return json({ admin: await adminHome(request, viewer, all) } as const);
  }
  if (openStore) await requireStore(viewer, openStore); // a store with a super admin PIN asks for it first
  // "Order count only": just the numbers, nothing else is even sent to the browser
  if (viewer.role === "owner" && viewer.member && onlyOrderCount(viewer.member.perms)) {
    return json({ admin: null, counts: await orderCounts(all.map((s) => s.id)), greeting: greet(), viewerName: viewer.member.name.split(" ")[0] } as const);
  }
  // A store employee without access to orders starts on the first page they can use
  if (viewer.role === "owner" && viewer.member && !can(viewer, "orders")) {
    const first = ([["inbox", "/dashboard/stores?next=inbox"], ["ads", "/dashboard/ads"], ["offers", "/dashboard/stores?next=promotions"], ["rto", "/dashboard/stores?next=shipping"], ["finance", "/dashboard/stores?next=remittance"],
      ["billing", "/dashboard/stores?next=wallet"], ["settings", "/dashboard/stores?next=settings"], ["team", "/dashboard/team"]] as const).find(([p]) => can(viewer, p));
    const to = first?.[1] ?? "/dashboard/support";
    const sec = to.match(/^\/dashboard\/stores\?next=(.+)$/)?.[1];
    // Only one store: straight into it, no store list in between
    throw redirect(sec && all.length === 1 ? `${storePath(all[0].id)}/${sec}` : to);
  }
  const { scope, picked, locked } = await dashboardScope(request, all);
  const range = resolveRange(new URL(request.url).searchParams, await earliestDate(scope));
  const one = scope.length === 1 ? scope[0] : null;
  const [overview, leaders, tasks, setup] = await Promise.all([
    loadOverview(scope, range), loadLeaderboard(scope, range), homeTasks(scope),
    one ? setupGuide(one, storePath(one.id)).catch(() => null) : Promise.resolve(null),
  ]);
  const hour = Number(new Intl.DateTimeFormat("en-IN", { hour: "numeric", hourCycle: "h23", timeZone: "Asia/Kolkata" }).format(new Date()));
  return json({
    admin: null,
    overview, leaders, picked, locked, tasks, setup,
    stores: all.map((s) => ({ id: s.id, name: s.name })),
    single: one ? {
      id: one.id, name: one.name, base: storePath(one.id), storefront: one.storefrontEnabled,
      liveUrl: one.storefrontEnabled ? (one.storefrontDomain ? `https://${one.storefrontDomain}` : `/s/${one.slug}`) : null,
    } : null,
    greeting: hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon" : "Good evening",
    viewerName: viewer.role === "admin" ? (viewer.staff?.name ?? "Admin").split(" ")[0] : (viewer.member?.name ?? viewer.name).split(" ")[0],
    isAdmin: viewer.role === "admin",
  });
}

export default function DashboardHome() {
  const data = useLoaderData<typeof loader>();
  if (data.admin) return <AdminOverview d={data.admin as AdminData} />;
  if ("counts" in data && data.counts) return <CountHome counts={data.counts} greeting={data.greeting} name={data.viewerName} />;
  return <StoreHome />;
}

/** Home of an "Order count only" login. */
function CountHome({ counts, greeting, name }: { counts: { today: number; yesterday: number; week: number; month: number }; greeting: string; name: string }) {
  const rest = [["Yesterday", counts.yesterday], ["Last 7 days", counts.week], ["This month", counts.month]] as const;
  return (
    <div className="max-w-[720px] space-y-3">
      <div>
        <p className="text-xs font-medium text-ink-soft">{greeting}, {name}</p>
        <h1 className="mt-0.5 text-2xl font-semibold tracking-tight">Orders received</h1>
      </div>
      <section className="panel p-5">
        <p className="text-[13px] font-medium text-ink-soft">Today</p>
        <p className="num mt-1 text-[44px] font-semibold leading-none tracking-tight">{counts.today.toLocaleString("en-IN")}</p>
      </section>
      <div className="grid grid-cols-3 gap-3">
        {rest.map(([label, n]) => (
          <section key={label} className="panel p-4">
            <p className="text-[12.5px] font-medium text-ink-soft">{label}</p>
            <p className="num mt-1 text-[24px] font-semibold">{n.toLocaleString("en-IN")}</p>
          </section>
        ))}
      </div>
    </div>
  );
}

type HomeAlert = { text: string; tone: string; kind?: "whatsapp"; url?: string };
/** A pop-up when a store's WhatsApp messages stop, or packing material or stock is running out (once a day for the same alerts; the ticker keeps them). */
function StockPopup() {
  const [alerts, setAlerts] = useState<HomeAlert[]>([]);
  useEffect(() => {
    let off = false;
    fetch("/api/pack-alerts").then((r) => r.json()).then((j: { alerts: HomeAlert[] }) => {
      if (off || !j.alerts?.length) return;
      const key = `gp-stock-pop:${new Date().toISOString().slice(0, 10)}:${j.alerts.map((a) => a.text).join("|")}`;
      try { if (localStorage.getItem(key)) return; } catch { /* no storage */ }
      setAlerts(j.alerts);
      try { localStorage.setItem(key, "1"); } catch { /* no storage */ }
    }).catch(() => undefined);
    return () => { off = true; };
  }, []);
  if (!alerts.length) return null;
  const wa = alerts.find((a) => a.kind === "whatsapp");
  const low = alerts.some((a) => a.kind !== "whatsapp");
  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/40 p-4" onClick={() => setAlerts([])}>
      <div className="w-full max-w-md rounded-2xl bg-white p-5 shadow-2xl" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-2.5">
          <span className="flex h-9 w-9 items-center justify-center rounded-full bg-[#fef3f2] text-[18px]" aria-hidden>{wa ? "🚨" : "📦"}</span>
          <h2 className="text-[16px] font-bold">{wa ? "WhatsApp messages have stopped" : "Running low"}</h2>
        </div>
        <ul className="mt-3 space-y-2">
          {alerts.map((a) => (
            <li key={a.text} className={`rounded-lg px-3 py-2 text-[13px] ${a.tone === "bad" ? "bg-[#fef3f2] text-[#912018]" : "bg-[#fffaeb] text-[#93370d]"}`}>{a.text}</li>
          ))}
        </ul>
        <div className="mt-4 flex justify-end gap-2">
          {low && <Link to="/dashboard/stock?tab=packing" onClick={() => setAlerts([])} className="btn h-9">Open stock</Link>}
          {wa?.url && <a href={wa.url} target="_blank" rel="noreferrer" className="btn h-9">Open Meta billing</a>}
          <button type="button" onClick={() => setAlerts([])} className="btn-primary btn h-9">OK</button>
        </div>
      </div>
    </div>
  );
}

function StoreHome() {
  const { overview, leaders, stores, picked, locked, single, greeting, viewerName, tasks, setup } = useLoaderData<typeof loader>() as Extract<ReturnType<typeof useLoaderData<typeof loader>>, { overview: unknown }>;

  if (stores.length === 0) {
    return (
      <>
        <h1 className="mb-6 text-2xl font-semibold tracking-tight">Welcome, {viewerName}</h1>
        <EmptyState title="Let's set up your store" action={<Link to="/dashboard/stores/create" className="btn-primary">Create your store</Link>}>
          Your website, checkout, COD and payments in one place. It takes 2 minutes. Need help? <Link to="/dashboard/support" className="font-semibold text-pine underline">Talk to our team</Link>.
        </EmptyState>
      </>
    );
  }

  const scopeName = single ? single.name
    : picked.length ? picked.map((id) => stores.find((s) => s.id === id)?.name).filter(Boolean).join(", ")
    : `All ${stores.length} stores`;

  return (
    <>
      <StockPopup />
      <div className="mb-3 flex min-h-[32px] flex-wrap items-center gap-2">
        <div className="mr-auto min-w-[180px]">
          <p className="text-xs font-medium text-ink-soft">{greeting}, {viewerName}</p>
          <h1 className="mt-0.5 text-2xl font-semibold tracking-tight">Store overview</h1>
        </div>
        <RangePicker current={overview.range} />
        {stores.length > 1 && !locked && <StoreFilter stores={stores} selected={picked} />}
        {!single && <span className="hidden h-7 items-center gap-1 rounded-lg px-2 text-[12.5px] text-ink-soft sm:inline-flex"><Icon name="stores" className="h-3.5 w-3.5" />{scopeName}</span>}
        {single ? <LiveChip base={single.base} /> : tasks.liveCheckouts > 0 && (
          <span className="inline-flex h-7 items-center gap-1.5 rounded-lg bg-white px-2.5 text-[12.5px] font-medium shadow-[0_0_0_1px_rgba(0,0,0,.08)]" title="Checkouts active in the last 5 minutes">
            <span className="relative flex h-2 w-2"><span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-[#29845a] opacity-60" /><span className="relative inline-flex h-2 w-2 rounded-full bg-[#29845a]" /></span>
            {tasks.liveCheckouts} in checkout now
          </span>
        )}
        {single?.liveUrl && <a href={single.liveUrl} target="_blank" rel="noreferrer" className="btn-secondary btn"><Icon name="eye" className="h-3.5 w-3.5" />View store</a>}
      </div>
      <HomeView data={overview} tasks={tasks} setup={setup} leaders={leaders} single={single} showStoreColumn={!single} />
    </>
  );
}

/** "12 live now" chip on a store's overview: polls the Live view numbers and opens the Live view. */
function LiveChip({ base }: { base: string }) {
  const [n, setN] = useState<number | null>(null);
  useEffect(() => {
    let alive = true;
    const pull = async () => {
      if (document.visibilityState !== "visible") return;
      try { const r = await fetch(`${base}/live/data`, { cache: "no-store" }); if (r.ok) { const d = (await r.json()) as { total: number }; if (alive) setN(d.total); } } catch { /* keep last */ }
    };
    void pull();
    const t = setInterval(pull, 5_000);
    return () => { alive = false; clearInterval(t); };
  }, [base]);
  if (n == null) return null;
  return (
    <Link to={`${base}/live`} className="inline-flex h-7 items-center gap-1.5 rounded-lg bg-white px-2.5 text-[12.5px] font-medium shadow-[0_0_0_1px_rgba(0,0,0,.08)] hover:bg-black/[.02]" title="Visitors on your website and checkout right now">
      <span className="relative flex h-2 w-2">{n > 0 && <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-[#29845a] opacity-60" />}<span className={`relative inline-flex h-2 w-2 rounded-full ${n > 0 ? "bg-[#29845a]" : "bg-black/20"}`} /></span>
      <span className="num">{n}</span> live now
    </Link>
  );
}
