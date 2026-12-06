// Crashes on dashboard / store admin pages (the "Something went wrong" screen), written to the server log.
import { json, type ActionFunctionArgs } from "@remix-run/node";

export async function action({ request }: ActionFunctionArgs) {
  const b = (await request.json().catch(() => ({}))) as { m?: string; stack?: string; path?: string; ua?: string };
  console.error(`[client-error] ${String(b.path ?? "").slice(0, 200)} :: ${String(b.m ?? "").slice(0, 300)} :: ${String(b.stack ?? "").replace(/\s+/g, " ").slice(0, 900)} :: ${String(b.ua ?? "").slice(0, 160)}`);
  return json({ ok: true });
}
