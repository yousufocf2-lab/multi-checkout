// A product photo as JPEG for WhatsApp image headers (WhatsApp takes only JPG / PNG; store photos are often WebP).
// /wa-img?u=<photo url>: only our own media and Shopify's CDN. Cached by browsers and Meta for a day.
import type { LoaderFunctionArgs } from "@remix-run/node";
import sharp from "sharp";

const ok = (u: URL, self: string) => u.protocol === "https:" && (u.host === self || u.host === "cdn.shopify.com" || u.host.endsWith(".myshopify.com"));

export async function loader({ request }: LoaderFunctionArgs) {
  const here = new URL(request.url);
  const self = new URL(process.env.APP_URL ?? here.origin).host;
  let src: URL;
  try { src = new URL(here.searchParams.get("u") ?? "", `https://${self}`); } catch { return new Response("Bad url", { status: 400 }); }
  if (!ok(src, self)) return new Response("Not allowed", { status: 400 });
  try {
    const r = await fetch(src, { signal: AbortSignal.timeout(15_000) });
    if (!r.ok) return new Response("Not found", { status: 404 });
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > 15 * 1024 * 1024) return new Response("Too big", { status: 413 });
    const jpg = await sharp(buf).rotate().resize(1000, 1000, { fit: "inside", withoutEnlargement: true }).flatten({ background: "#ffffff" }).jpeg({ quality: 85 }).toBuffer();
    return new Response(new Uint8Array(jpg), { headers: { "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=86400" } });
  } catch {
    return new Response("Couldn't read the photo", { status: 422 });
  }
}

