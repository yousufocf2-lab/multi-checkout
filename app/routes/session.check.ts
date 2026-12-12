// Is this browser logged in for the app's own requests? (the login page uses it after a reload, see login.tsx)
import type { LoaderFunctionArgs } from "@remix-run/node";
import { getViewer } from "~/lib/auth.server";

export async function loader({ request }: LoaderFunctionArgs) {
  const v = await getViewer(request).catch(() => null);
  return new Response(null, { status: v ? 204 : 401, headers: { "Cache-Control": "no-store" } });
}
