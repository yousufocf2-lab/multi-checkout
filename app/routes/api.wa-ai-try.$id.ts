// WhatsApp settings → "Try Wai": what Wai would reply to a customer message (nothing is sent on WhatsApp).
import type { ActionFunctionArgs } from "@remix-run/node";
import { json } from "@remix-run/node";
import { can, requireStore, requireViewer } from "~/lib/auth.server";
import { previewWaAi } from "~/lib/wa-ai.server";

export async function action({ request, params }: ActionFunctionArgs) {
  const viewer = await requireViewer(request);
  const store = await requireStore(viewer, params.id);
  if (!can(viewer, "settings")) return json({ error: "No access" }, { status: 403 });
  const body = (await request.json().catch(() => ({}))) as { history?: { role?: string; text?: string }[]; phone?: string };
  const history = (body.history ?? []).slice(-12).map((t) => ({ role: t.role === "assistant" ? "assistant" as const : "user" as const, text: String(t.text ?? "").slice(0, 1500) }));
  const phone = String(body.phone ?? "").replace(/\D/g, "").slice(-10);
  try {
    return json(await previewWaAi(store, history, phone.length === 10 ? phone : ""));
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : "Couldn't get an answer" }, { status: 500 });
  }
}
