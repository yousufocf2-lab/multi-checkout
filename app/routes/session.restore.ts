// Puts a phone's login back from its remember token (see rememberToken in auth.server).
import type { ActionFunctionArgs } from "@remix-run/node";
import { loginFromToken, sessionCookie } from "~/lib/auth.server";

export const loader = () => new Response(null, { status: 405 });
export async function action({ request }: ActionFunctionArgs) {
  const fd = await request.formData().catch(() => null);
  const token = String(fd?.get("token") ?? "").slice(0, 400);
  const who = token ? await loginFromToken(token).catch(() => null) : null;
  if (!who) return new Response(null, { status: 401, headers: { "Cache-Control": "no-store" } });
  const { cookie } = await sessionCookie(request, who, "/dashboard");
  return new Response(null, { status: 204, headers: { "Set-Cookie": cookie, "Cache-Control": "no-store" } });
}
