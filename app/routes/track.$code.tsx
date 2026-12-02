// /track/<store code>: tracking page for stores that don't run their website on Growpefy (shared from WhatsApp links).
import type { LoaderFunctionArgs, MetaFunction } from "@remix-run/node";
import { eq } from "drizzle-orm";
import { TrackPage, type TrackData } from "~/components/TrackPage";
import { db, stores } from "~/db.server";
import { storeIdFromCode } from "~/lib/store-code";
import { themeLook } from "~/lib/storefront.server";
import { trackLoader } from "~/lib/track-route.server";

export const meta: MetaFunction<typeof loader> = ({ data }) => [{ title: `Track your order · ${(data as TrackData | undefined)?.store.name ?? ""}` }, { name: "robots", content: "noindex" }];
export async function loader({ request, params }: LoaderFunctionArgs) {
  const id = storeIdFromCode(params.code);
  const [store] = id ? await db.select().from(stores).where(eq(stores.id, id)).limit(1) : [];
  if (!store || !store.active) throw new Response("Not found", { status: 404 });
  if (store.storefrontDomain) {
    const u = new URL(request.url);
    return new Response(null, { status: 302, headers: { Location: `https://${store.storefrontDomain}/track${u.search}` } });
  }
  return trackLoader({ store, root: "", preview: false, look: await themeLook(store.id) }, request);
}
export default TrackPage;
