// Superfone Outbound Webhook: one JSON object per call event → the store's call logs.
// The secret token in the URL picks the store. Always answers 200 quickly (failed deliveries aren't retried).
import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/node";
import { json } from "@remix-run/node";
import { handleCallEvent, storeForToken } from "~/lib/phone-calls.server";

async function receive(request: Request, token: string | undefined) {
  const store = await storeForToken(String(token ?? ""));
  if (!store) return json({ ok: false, error: "Unknown link" }, { status: 404 });
  const raw = await request.text();
  let body: unknown = null;
  try { body = JSON.parse(raw); } catch { /* not JSON */ }
  const list = Array.isArray(body) ? body : body && typeof body === "object" ? [body] : [];
  for (const p of list.slice(0, 50)) {
    try {
      const done = await handleCallEvent(store, p as Record<string, unknown>);
      console.log(`[call-logs] store ${store.id}: ${done}`);
    } catch (e) {
      console.error(`[call-logs] store ${store.id}:`, e instanceof Error ? e.message : e);
    }
  }
  return json({ ok: true });
}

export const action = ({ request, params }: ActionFunctionArgs) => receive(request, params.token);
// A GET (link check) just confirms the link works
export async function loader({ params }: LoaderFunctionArgs) {
  const store = await storeForToken(String(params.token ?? ""));
  return json({ ok: Boolean(store) }, { status: store ? 200 : 404 });
}
