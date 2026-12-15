import { startPaymentRecheck } from "~/lib/gateways/index.server";
import { startAutoShip } from "~/lib/auto-ship.server";
import { startCatalogWatcher } from "~/lib/meta-catalog.server";
import { ensureFallback, syncWorker } from "~/lib/cloudflare.server";
import { logFunnelAudit } from "~/lib/diagnostics.server";
import { recoverIpBlocked, recoverOtpStuck, recoverOtpSystemErrors } from "~/lib/recover-otp.server";
import { logOtpBlockAudit } from "~/lib/otp-block-audit.server";
import { fixApexDomains } from "~/lib/domain-fix.server";
import { startSourceFill } from "~/lib/order-source.server";
import { startShipmentWatcher } from "~/lib/logistics.server";
import { startOrderAlerts } from "~/lib/wa-alerts.server";
import { startShipCosts } from "~/lib/ship-cost.server";
import { startMetaDelivered } from "~/lib/meta-delivered.server";
import { startPushWatcher } from "~/lib/push.server";

// Railway's health check (and the server itself) hits this right after every deploy: a good moment to start
// background jobs, so they run even when nobody opens the dashboard or a checkout.
export const loader = () => {
  startPaymentRecheck();
  startAutoShip();
  startCatalogWatcher();
  startSourceFill();
  startOrderAlerts(); // WhatsApp order alerts from stores' own numbers
  startMetaDelivered(); // "Delivered" events to Meta
  startPushWatcher(); // phone app: push for new orders and deliveries
  void import("~/lib/old-store-move.server").then((m) => m.startOldStoreMove());
  void import("~/lib/delivery-issues.server").then((m) => m.startIssueWatcher());
  void import("~/lib/mail.server").then((m) => m.startMailWatcher()); // mail inbox: new mail every minute
  setTimeout(() => void import("~/lib/inbox.server").then((m) => m.logWaHealth()).then(() => import("~/lib/wa-own.server")).then((m) => m.logOwnHealth()).catch((e) => console.error("[whatsapp] health:", e instanceof Error ? e.message : e)), 25_000); // WhatsApp number health in the logs
  void import("~/lib/meta.server").then((m) => m.startSpendSaver()); // Meta ad spend saved day by day
  void import("~/lib/wa-ai.server").then((m) => m.startIssueFollowups()); // product complaints: "3 working days" an hour after the photos were asked // delivery complaints: escalate after 30 working minutes // old website's orders → the store that handles them
  void import("~/lib/wai-calls.server").then((m) => m.startWaiCalls()); // Wai: follow-up reminders, no-reply returns, NDR / RTO messages, 4 pm check
  void import("~/lib/wa-gp-templates.server").then((m) => m.ensureGpTemplates()); // new WhatsApp templates go to Meta
  startShipCosts(); // shipping / RTO cost per order from the courier rate API
  startShipmentWatcher(); // shipment statuses (was only started when someone opened the dashboard)
  void ensureFallback().then(() => syncWorker()).catch((e) => console.error("[cloudflare] setup:", e instanceof Error ? e.message : e));
  setTimeout(() => void logFunnelAudit(), 45_000).unref?.();
  setTimeout(() => void recoverOtpStuck(), 60_000).unref?.();
  setTimeout(() => void logOtpBlockAudit(), 75_000).unref?.();
  setTimeout(() => void recoverIpBlocked(), 90_000).unref?.();
  setTimeout(() => void recoverOtpSystemErrors(), 75_000).unref?.();
  setTimeout(() => void fixApexDomains(), 30_000).unref?.();
  return new Response("ok");
};
