// A store's own domain: www.brand.com/track — order tracking for shoppers, no login.
import type { LoaderFunctionArgs, MetaFunction } from "@remix-run/node";
import { TrackPage, type TrackData } from "~/components/TrackPage";
import { domainContext } from "~/lib/storefront-pages.server";
import { trackLoader } from "~/lib/track-route.server";

export const meta: MetaFunction<typeof loader> = ({ data }) => [{ title: `Track your order · ${(data as TrackData | undefined)?.store.name ?? ""}` }, { name: "robots", content: "noindex" }];
export async function loader({ request }: LoaderFunctionArgs) {
  const ctx = await domainContext(request);
  if (!ctx) throw new Response("Not found", { status: 404 });
  return trackLoader(ctx, request);
}
export default TrackPage;
