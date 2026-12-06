// The phone app registers its push token here after login (and removes it on logout).
import { json, type ActionFunctionArgs } from "@remix-run/node";
import { requireViewer } from "~/lib/auth.server";
import { dropPushToken, savePushToken } from "~/lib/push.server";

export async function action({ request }: ActionFunctionArgs) {
  const body = (await request.json().catch(() => ({}))) as { token?: string; platform?: string };
  const token = String(body.token ?? "");
  if (request.method === "DELETE") { if (token) await dropPushToken(token); return json({ ok: true }); }
  const v = await requireViewer(request);
  if (v.role !== "owner") return json({ ok: false, error: "Only store owners and their team get app alerts" }, { status: 403 });
  const ok = await savePushToken(token, v.userId, v.member?.id ?? null, String(body.platform ?? "android"));
  return json({ ok }, { status: ok ? 200 : 400 });
}
