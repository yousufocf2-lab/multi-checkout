import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/node";
import { DownloadMenu } from "~/components/DownloadMenu";
import { json } from "@remix-run/node";
import { useActionData, useLoaderData, useLocation } from "@remix-run/react";
import { OrdersView } from "~/components/OrdersViews";
import { DownloadLink } from "~/components/DownloadLink";
import { StoreFilter } from "~/components/StoreFilter";
import { Notice, PageHeader } from "~/components/ui";
import { useOrdersScope } from "./dashboard.orders";
import { requireViewer, viewerStores } from "~/lib/auth.server";
import { handleOrderAction, loadOrders } from "~/lib/orders-list.server";
import { dashboardScope } from "~/lib/selection.server";

export async function loader({ request }: LoaderFunctionArgs) {
  const all = await viewerStores(await requireViewer(request));
  const { scope } = await dashboardScope(request, all);
  return json({ ...(await loadOrders(scope, new URL(request.url).searchParams)), showStore: all.length > 1 && scope.length !== 1, availableStores: all.map((s) => ({ id: s.id, name: s.name })) });
}

export async function action({ request }: ActionFunctionArgs) {
  return handleOrderAction(await requireViewer(request), await request.formData());
}

export default function AllOrders() {
  const d = useLoaderData<typeof loader>();
  const res = useActionData<typeof action>();
  const { search } = useLocation();
  const scope = useOrdersScope();
  return (
    <div className="space-y-3">
      <PageHeader icon="bag" title="Orders" actions={<>
        {scope && scope.stores.length > 1 && !scope.locked && <StoreFilter stores={scope.stores} selected={scope.picked} />}
        <DownloadMenu href={`/dashboard/orders/export.csv${search}`} label="Export" />
      </>} />
      {res?.ok && <Notice tone="success">{res.ok}</Notice>}
      {res?.error && <Notice tone="error">{res.error}</Notice>}
      <OrdersView orders={d.orders} hasMore={d.hasMore} page={d.page} showStore={d.showStore}
        filters={d.filters} summary={d.summary} products={d.products} tagOptions={d.tagOptions} deliveryOptions={d.deliveryOptions} couriers={d.couriers} cancelReasons={d.cancelReasons} exportHref={`/dashboard/orders/export.csv${search}`} />
    </div>
  );
}
