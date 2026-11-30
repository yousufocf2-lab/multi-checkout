// Wai chat endpoint: JSON in, JSON out. A resource route, so an error never replaces the page with an error screen.
import type { ActionFunctionArgs } from "@remix-run/node";
import { json } from "@remix-run/node";
import { askStoreAI, aiEnabledFor, type ChatTurn } from "~/lib/ai.server";
import { can, requireStore, requireViewer } from "~/lib/auth.server";

export const loader = () => new Response("Not found", { status: 404 });

export async function action({ request, params }: ActionFunctionArgs) {
  const viewer = await requireViewer(request);
  const store = await requireStore(viewer, params.id);
  if (!can(viewer, "analytics")) return json({ ok: false as const, error: "You don't have access to store reports." }, { status: 403 });
  if (!aiEnabledFor(store.id)) return json({ ok: false as const, error: "Wai isn't turned on for this store yet." }, { status: 400 });
  const body = (await request.json().catch(() => ({}))) as { question?: string; history?: ChatTurn[] };
  const question = String(body.question ?? "").trim();
  if (!question) return json({ ok: false as const, error: "Type a question" }, { status: 400 });
  const history = (Array.isArray(body.history) ? body.history : [])
    .filter((t) => (t.role === "user" || t.role === "assistant") && typeof t.text === "string")
    .map((t) => ({ role: t.role, text: t.text }));
  try {
    const design = can(viewer, "online_store") && store.platform === "growpefy";
    const nav: { path?: string; label?: string } = {};
    const own = store.platform === "growpefy";
    const by = viewer.role === "admin" ? (viewer.staff?.name ?? "Growpefy admin") : (viewer.member?.name ?? viewer.name ?? "Owner");
    const r = await askStoreAI(store, history, question, {
      design, nav, by, products: own && can(viewer, "products"), offers: can(viewer, "offers"),
      orders: can(viewer, "orders"), ndr: can(viewer, "rto") || can(viewer, "orders"), settings: can(viewer, "settings"),
    });
    return json({ ok: true as const, text: r.text, designChanged: r.tools.includes("update_website_draft"), created: r.tools.some((t) => t === "create_product" || t === "create_coupon"), navigate: nav.path ?? null, navigateLabel: nav.label ?? null });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`[ai] store ${store.id}:`, msg);
    const limit = /quota|rate|exhausted|429|high demand|busy|overloaded/i.test(msg);
    return json({ ok: false as const, error: limit ? "Wai is busy right now (too many requests on the free AI). Please try again in a minute." : "The AI couldn't answer right now. Please try again in a minute." }, { status: 502 });
  }
}

