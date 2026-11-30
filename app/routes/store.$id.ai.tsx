import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/node";
import { json } from "@remix-run/node";
import { useLoaderData } from "@remix-run/react";
import { WaiChat, WaiLogo } from "~/components/Wai";
import { storePath } from "~/lib/store-code";
import { askStoreAI, aiEnabledFor, type ChatTurn } from "~/lib/ai.server";
import { can, requireStore, requireViewer } from "~/lib/auth.server";

export async function loader({ request, params }: LoaderFunctionArgs) {
  const viewer = await requireViewer(request);
  const store = await requireStore(viewer, params.id);
  const firstName = (viewer.role === "admin" ? viewer.staff?.name ?? viewer.name : viewer.member?.name ?? viewer.name ?? "").split(" ")[0] ?? "";
  return json({ storeId: store.id, storeName: store.name, on: aiEnabledFor(store.id), allowed: can(viewer, "analytics"), firstName });
}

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
    const r = await askStoreAI(store, history, question);
    return json({ ok: true as const, text: r.text });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`[ai] store ${store.id}:`, msg);
    const limit = /quota|rate|exhausted|429|high demand|busy|overloaded/i.test(msg);
    return json({ ok: false as const, error: limit ? "Wai is busy right now (too many requests on the free AI). Please try again in a minute." : "The AI couldn't answer right now. Please try again in a minute." }, { status: 502 });
  }
}

export default function WaiPage() {
  const d = useLoaderData<typeof loader>();
  if (!d.on || !d.allowed) {
    return (
      <div className="panel mx-auto max-w-xl p-8 text-center">
        <WaiLogo className="mx-auto mb-3 h-12 w-12" />
        <p className="font-semibold">{d.allowed ? "Wai isn't turned on for this store yet" : "You don't have access to store reports"}</p>
        <p className="mt-1 text-sm text-ink-soft">{d.allowed ? "Contact Growpefy support to turn it on." : "Ask the store owner to give you the Reports permission."}</p>
      </div>
    );
  }
  return (
    <div className="mx-auto h-[calc(100dvh-150px)] min-h-[520px] max-w-3xl">
      <WaiChat storeId={d.storeId} action={`${storePath(d.storeId)}/ai`} storeName={d.storeName} firstName={d.firstName} />
    </div>
  );
}
