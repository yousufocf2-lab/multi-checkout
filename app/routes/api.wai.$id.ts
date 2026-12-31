// Wai chat endpoint: JSON in, JSON out. A resource route, so an error never replaces the page with an error screen.
import type { ActionFunctionArgs } from "@remix-run/node";
import { json } from "@remix-run/node";
import { askStoreAI, aiEnabledFor, type ChatTurn } from "~/lib/ai.server";
import { readFiles } from "~/lib/ai-files.server";
import { aiLimitReached, recordAiUsage } from "~/lib/ai-usage.server";
import { describePage } from "~/lib/ai-nav.server";
import { can, requireStore, requireViewer } from "~/lib/auth.server";
import { activeAvatar } from "~/lib/wai-avatar.server";
import { onlyOrderCount } from "~/lib/team";
import { mailConnected } from "~/lib/mail.server";

const TEAM_PERMS = ["orders", "confirm", "ofd_calls", "rto", "inbox"];

export const loader = () => new Response("Not found", { status: 404 });

export async function action({ request, params }: ActionFunctionArgs) {
  const viewer = await requireViewer(request);
  const store = await requireStore(viewer, params.id);
  const reports = can(viewer, "analytics");
  const team = TEAM_PERMS.some((p) => can(viewer, p));
  if (!reports && !team) return json({ ok: false as const, error: "You don't have access to store reports." }, { status: 403 });
  if (!aiEnabledFor(store)) return json({ ok: false as const, error: "Wai isn't turned on for this store yet." }, { status: 400 });
  const limit = await aiLimitReached(store);
  if (limit) return json({ ok: false as const, error: limit }, { status: 429 });
  let body: { question?: string; history?: ChatTurn[]; page?: string } = {};
  let uploads: File[] = [];
  if ((request.headers.get("content-type") ?? "").includes("multipart/form-data")) {
    const fd = await request.formData();
    body = { question: String(fd.get("question") ?? ""), history: JSON.parse(String(fd.get("history") ?? "[]")) as ChatTurn[], page: String(fd.get("page") ?? "") };
    uploads = fd.getAll("files").filter((x): x is File => typeof x === "object" && x !== null && "arrayBuffer" in x);
  } else body = (await request.json().catch(() => ({}))) as typeof body;
  const question = String(body.question ?? "").trim();
  if (!question && !uploads.length) return json({ ok: false as const, error: "Type a question" }, { status: 400 });
  const history = (Array.isArray(body.history) ? body.history : [])
    .filter((t) => (t.role === "user" || t.role === "assistant") && typeof t.text === "string")
    .map((t) => ({ role: t.role, text: t.text }));
  try {
    const design = can(viewer, "online_store") && store.platform === "growpefy";
    const nav: { path?: string; label?: string } = {};
    const read = uploads.length ? await readFiles(store, uploads) : { parts: [], notes: [] as string[] };
    const own = store.platform === "growpefy";
    const by = viewer.role === "admin" ? (viewer.staff?.name ?? "Growpefy admin") : (viewer.member?.name ?? viewer.name ?? "Owner");
    // Everyone except the super admin himself talks to the founder's digital avatar (when it's on)
    const av = viewer.role === "admin" && !viewer.staff ? null : await activeAvatar();
    const avatar = av ? {
      name: av.name || "Yusuf Ameen", intro: av.intro, memberId: viewer.role === "owner" ? viewer.member?.id ?? null : null,
      asker: viewer.role === "admin" ? viewer.staff?.name ?? viewer.name : viewer.member?.name ?? viewer.name,
      who: viewer.role === "admin" ? "Growpefy team" : viewer.member ? `team member of the store "${store.name}"` : `owner of the store "${store.name}"`,
    } : undefined;
    const r = await askStoreAI(store, history, question, {
      avatar,
      here: await describePage(store.id, body.page), files: read.parts, design, nav, by, products: own && can(viewer, "products"), offers: can(viewer, "offers"),
      // Order details, chat summaries: anyone who works on orders (not the read-only CA). Courier mail: the delivery side.
      team, reports, noOrderSearch: viewer.role === "owner" && !!viewer.member && onlyOrderCount(viewer.member.perms),
      mail: mailConnected(store) && ["ofd_calls", "orders", "rto"].some((p) => can(viewer, p as Parameters<typeof can>[1])),
      orders: can(viewer, "orders"), ndr: can(viewer, "rto") || can(viewer, "orders"), settings: can(viewer, "settings"),
      // Profit and cost price: only the store's owner himself (or the super admin), never team members or staff
      owner: (viewer.role === "owner" && !viewer.member && viewer.userId === store.ownerId) || (viewer.role === "admin" && !viewer.staff),
    });
    await recordAiUsage(store.id, "usage" in r ? r.usage : undefined).catch((e) => console.error("[ai] usage:", e instanceof Error ? e.message : e));
    return json({ ok: true as const, text: read.notes.length ? `${r.text}\n\n(${read.notes.join(" · ")})` : r.text, designChanged: r.tools.includes("update_website_draft"), created: r.tools.some((t) => t === "create_product" || t === "create_coupon"), navigate: nav.path ?? null, navigateLabel: nav.label ?? null });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`[ai] store ${store.id}:`, msg);
    const busy = /quota|rate|exhausted|429|high demand|busy|overloaded/i.test(msg);
    return json({ ok: false as const, error: busy ? "Wai is busy right now (too many requests on the free AI). Please try again in a minute." : "The AI couldn't answer right now. Please try again in a minute." }, { status: 502 });
  }
}

