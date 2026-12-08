// The phone app registers its push token here after login (and removes it on logout).
// The App settings page reads / saves this install's notification choices and sends a test notification.
import { json, type ActionFunctionArgs, type LoaderFunctionArgs } from "@remix-run/node";
import { requireViewer } from "~/lib/auth.server";
import { prefsWithDefaults, type SoundKind } from "~/lib/notify-prefs";
import { dropPushToken, pushKind, pushReady, savePushToken, saveTokenPrefs, tokenPrefs } from "~/lib/push.server";

async function who(request: Request) {
  const v = await requireViewer(request);
  if (v.role !== "owner") throw json({ ok: false, error: "Only store owners and their team get app alerts" }, { status: 403 });
  return { userId: v.userId, memberId: v.member?.id ?? null };
}

export async function loader({ request }: LoaderFunctionArgs) {
  const w = await who(request);
  const token = new URL(request.url).searchParams.get("token") ?? "";
  const t = token ? await tokenPrefs(token, w.userId, w.memberId) : null;
  return json({ found: !!t, member: w.memberId != null, ready: pushReady(), prefs: prefsWithDefaults(t?.prefs, w.memberId != null) }, { headers: { "Cache-Control": "no-store" } });
}

export async function action({ request }: ActionFunctionArgs) {
  const body = (await request.json().catch(() => ({}))) as { token?: string; platform?: string; intent?: string; prefs?: unknown; kind?: SoundKind };
  const token = String(body.token ?? "");
  if (request.method === "DELETE") { if (token) await dropPushToken(token); return json({ ok: true }); }
  const w = await who(request);
  if (body.intent === "prefs") {
    const p = await saveTokenPrefs(token, w.userId, w.memberId, body.prefs);
    return json(p ? { ok: true, prefs: p } : { ok: false, error: "This phone isn't registered yet. Open the app and allow notifications." }, { status: p ? 200 : 400 });
  }
  if (body.intent === "test") {
    const t = await tokenPrefs(token, w.userId, w.memberId);
    if (!t) return json({ ok: false, error: "This phone isn't registered yet. Open the app and allow notifications." }, { status: 400 });
    const kind: SoundKind = body.kind === "delivered" || body.kind === "alert" ? body.kind : "order";
    const text = { order: ["🛒 Test: new order", "This is how a new order sounds."], delivered: ["🎉 Test: delivered", "This is how a delivery sounds."], alert: ["🚨 Test: alert", "This is how an urgent alert sounds."] }[kind];
    // Sent after 10 seconds: with the app closed or the phone locked, Android shows the full look (colour + picture);
    // while the app is open it shows a plain one
    const sample = {
      order: { title: "🛒 34872 · Rahul Kumar · ₹1,899", body: "Lucknow, Uttar Pradesh · COD · Test order" },
      delivered: { title: "🎉 34872 · Delivered ✅ · ₹1,899", body: "Rahul Kumar · House 12, Katiya Tola, Lucknow, Uttar Pradesh" },
      alert: { title: text[0], body: text[1] },
    }[kind];
    setTimeout(() => void pushKind([{ token, memberId: t.memberId, prefs: t.prefs }], kind, { ...sample, link: "/dashboard/app-settings", tag: `test-${kind}` }).catch(() => 0), 10_000);
    return json({ ok: true });
  }
  const ok = await savePushToken(token, w.userId, w.memberId, String(body.platform ?? "android"));
  return json({ ok }, { status: ok ? 200 : 400 });
}
