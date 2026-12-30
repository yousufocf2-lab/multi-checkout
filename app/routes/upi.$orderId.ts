// Waiting page behind the UPI app: the checkout opened PhonePe / Paytm / a UPI app directly, and the customer comes back here.
// Checks the payment every few seconds, then opens the order page. Also reopens the app, or offers card / other ways to pay.
import type { LoaderFunctionArgs } from "@remix-run/node";
import { json, redirect } from "@remix-run/node";
import { getOrderWithStore } from "~/lib/orders.server";
import { htmlResponse, orderPageUrl, payUrlFor, syncOrderPayment, upiWaitPage } from "~/lib/gateways/index.server";
import { ensureStoreHost } from "~/lib/urls.server";
import { isUpiApp } from "~/lib/upi-apps";

/** The gateway is asked at most every 4 seconds per order, however many tabs are open. */
const asked = new Map<string, number>();

export async function loader({ request, params }: LoaderFunctionArgs) {
  const row = await getOrderWithStore(params.orderId!);
  if (!row) throw new Response("Order not found", { status: 404 });
  const { store } = row;
  let { order } = row;
  const url = new URL(request.url);
  if (url.searchParams.get("check") === "1") {
    const now = Date.now();
    if (order.status === "pending_payment" && now - (asked.get(order.id) ?? 0) > 4000) {
      asked.set(order.id, now);
      if (asked.size > 2000) for (const [k, t] of asked) if (now - t > 60_000) asked.delete(k);
      try { order = await syncOrderPayment(store, order, "upi-wait"); } catch (e) { console.error("[upi] check", e instanceof Error ? e.message : e); }
    }
    return json({ done: order.status !== "pending_payment", to: orderPageUrl(store, order) }, { headers: { "Cache-Control": "no-store" } });
  }
  ensureStoreHost(request, store);
  const link = [...order.payAttempts].reverse().find((a) => a.link)?.link;
  if (order.status !== "pending_payment") return redirect(orderPageUrl(store, order));
  if (!link) return redirect(await payUrlFor(store, order.id));
  const app = url.searchParams.get("app");
  return htmlResponse(upiWaitPage(store, order, { link, app: isUpiApp(app) ? app : "any", ua: request.headers.get("user-agent") ?? "", other: await payUrlFor(store, order.id), self: `${url.pathname}?app=any` }));
}
