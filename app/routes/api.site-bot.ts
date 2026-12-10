// Website assistant API (called from the chat on the store's own website, any domain): GET = the store's chat look,
// POST = one reply. Only for stores the super admin switched on.
import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/node";
import { eq } from "drizzle-orm";
import { db, stores } from "~/db.server";
import { siteBotLook, siteBotReply } from "~/lib/site-bot.server";

const cors = (request: Request) => ({
  "Access-Control-Allow-Origin": request.headers.get("origin") || "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400",
  Vary: "Origin",
  "Cache-Control": "no-store",
});
const reply = (request: Request, body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...cors(request) } });

async function storeOf(raw: unknown) {
  const id = Math.floor(Number(raw));
  if (!(id > 0)) return null;
  const [s] = await db.select().from(stores).where(eq(stores.id, id)).limit(1);
  return s?.siteBot && s.active !== false ? s : null;
}

// A few messages a minute per visitor is plenty; this keeps bots and loops from running up the AI bill
const hits = new Map<string, number[]>();
function limited(key: string, max: number, ms: number) {
  const now = Date.now();
  const l = (hits.get(key) ?? []).filter((t) => now - t < ms);
  l.push(now);
  hits.set(key, l);
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.some((t) => now - t < ms)) hits.delete(k);
  return l.length > max;
}

export async function loader({ request }: LoaderFunctionArgs) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(request) });
  const s = await storeOf(new URL(request.url).searchParams.get("store"));
  return reply(request, s ? { on: true, ...siteBotLook(s) } : { on: false });
}

export async function action({ request }: ActionFunctionArgs) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(request) });
  let body: { store?: unknown; chat?: unknown; text?: unknown; page?: unknown } = {};
  try { body = await request.json(); } catch { return reply(request, { error: "Bad request" }, 400); }
  const s = await storeOf(body.store);
  if (!s) return reply(request, { error: "off" }, 404);
  const text = String(body.text ?? "").trim();
  if (!text) return reply(request, { error: "Type a message" }, 400);
  const ip = (request.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || "x";
  const chat = String(body.chat ?? "").slice(0, 40);
  if (limited(`ip:${ip}`, 20, 60_000) || limited(`c:${chat || ip}`, 80, 3600_000)) return reply(request, { reply: "Bahut saare messages ek saath aa gaye. Ek minute baad dobara likhiye 🙏" }, 429);
  try {
    const r = await siteBotReply(s, chat, text, String(body.page ?? "").slice(0, 300));
    if ("error" in r) return reply(request, { reply: r.error === "off" ? "" : r.error }, r.error === "off" ? 404 : 200);
    return reply(request, r);
  } catch (e) {
    console.error("[site-bot]", e instanceof Error ? e.message : e);
    return reply(request, { reply: "Maaf kijiye, kuch gadbad ho gayi. Thodi der mein dobara likhiye 🙏" });
  }
}
