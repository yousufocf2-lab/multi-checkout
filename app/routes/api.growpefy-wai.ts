// Wai on growpefy.com (marketing site): POST { history: [{ role, text }] } → { reply }.
import type { ActionFunctionArgs } from "@remix-run/node";
import { json } from "@remix-run/node";
import { growpefyWaiReply } from "~/lib/growpefy-wai.server";

// A few messages a minute per visitor keeps bots and loops off the AI bill
const hits = new Map<string, number[]>();
function limited(key: string, max: number, ms: number) {
  const now = Date.now();
  const l = (hits.get(key) ?? []).filter((t) => now - t < ms);
  l.push(now);
  hits.set(key, l);
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.some((t) => now - t < ms)) hits.delete(k);
  return l.length > max;
}

export async function action({ request }: ActionFunctionArgs) {
  if (request.method !== "POST") return json({ error: "Method not allowed" }, { status: 405 });
  const ip = (request.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || "x";
  if (limited(`m:${ip}`, 8, 60_000) || limited(`d:${ip}`, 80, 86_400_000)) return json({ error: "Too many messages. Please wait a minute." }, { status: 429 });
  let body: { history?: unknown } = {};
  try { body = await request.json(); } catch { return json({ error: "Bad request" }, { status: 400 }); }
  const history = Array.isArray(body.history) ? (body.history as { role: "user" | "assistant"; text: string }[]) : [];
  try {
    const r = await growpefyWaiReply(history);
    return json(r, { status: "error" in r ? 400 : 200, headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    console.error("[growpefy-wai]", e instanceof Error ? e.message : e);
    return json({ error: "Sorry, I couldn't answer just now." }, { status: 500 });
  }
}
