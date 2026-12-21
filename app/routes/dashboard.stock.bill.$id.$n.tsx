// A purchase's supplier bill (PDF / photo), downloaded by the owner, the stock manager, the CA or the super admin.
import type { LoaderFunctionArgs } from "@remix-run/node";
import { requireViewer } from "~/lib/auth.server";
import { billFileOf } from "~/lib/stock.server";
import { streamPrivate } from "~/lib/media.server";

export async function loader({ request, params }: LoaderFunctionArgs) {
  const v = await requireViewer(request); // team logins: only with Stock or Accounts view (see team.ts)
  const f = await billFileOf(Number(params.id), Number(params.n));
  if (!f) throw new Response("Not found", { status: 404 });
  if (v.role === "admin") { if (v.staff) throw new Response("Not found", { status: 404 }); }
  else if (v.role !== "owner" || v.userId !== f.ownerId) throw new Response("Not found", { status: 404 });
  return streamPrivate(f.key, f.name);
}
