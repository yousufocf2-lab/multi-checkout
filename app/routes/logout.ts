import type { ActionFunctionArgs } from "@remix-run/node";
import { redirect } from "@remix-run/node";
import { endSession } from "~/lib/auth.server";
import { dropPushToken } from "~/lib/push.server";

export const loader = () => redirect("/dashboard");
export async function action({ request }: ActionFunctionArgs) {
  const fd = await request.formData().catch(() => null);
  const pushToken = String(fd?.get("pushToken") ?? "");
  if (pushToken) await dropPushToken(pushToken).catch(() => {}); // the phone app stops getting this account's alerts
  return endSession(request, String(fd?.get("reason") ?? ""));
}
