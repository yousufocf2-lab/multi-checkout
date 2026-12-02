// Delhivery scan push. Header: Authorization: Bearer <token> (super admin → Courier webhooks). Always answers fast;
// the AWBs are tracked again in the background.
import type { ActionFunctionArgs } from "@remix-run/node";
import { json } from "@remix-run/node";
import { awbsIn, handlePush, pushSettings, tokenMatches } from "~/lib/delhivery-push.server";

export const loader = () => json({ ok: true, service: "delhivery-push" });

export async function action({ request }: ActionFunctionArgs) {
  if (request.method !== "POST") return json({ ok: false }, { status: 405 });
  const cfg = await pushSettings();
  const auth = request.headers.get("authorization") ?? "";
  const given = auth.replace(/^(Bearer|Token)\s+/i, "").trim() || new URL(request.url).searchParams.get("token") || "";
  if (!cfg.token || !tokenMatches(given, cfg.token)) {
    console.log("[delhivery-push] rejected: bad or missing token");
    return json({ ok: false, error: "unauthorized" }, { status: 401 });
  }
  const body = await request.json().catch(() => null);
  const awbs = awbsIn(body);
  console.log(`[delhivery-push] ${awbs.length} AWB(s): ${awbs.slice(0, 5).join(", ")}${awbs.length > 5 ? "…" : ""}`);
  if (awbs.length) void handlePush(awbs).then((r) => console.log(`[delhivery-push] matched ${r.matched}, updated ${r.updated}`)).catch((e) => console.error("[delhivery-push]", e instanceof Error ? e.message : e));
  return json({ ok: true, received: awbs.length });
}
