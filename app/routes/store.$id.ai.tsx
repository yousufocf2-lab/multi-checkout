import type { LoaderFunctionArgs } from "@remix-run/node";
import { json } from "@remix-run/node";
import { useLoaderData } from "@remix-run/react";
import { WaiChat, WaiLogo } from "~/components/Wai";
import { storeCode, storePath } from "~/lib/store-code";
import { aiEnabledFor } from "~/lib/ai.server";
import { can, requireStore, requireViewer } from "~/lib/auth.server";
import { activeAvatar } from "~/lib/wai-avatar.server";

export async function loader({ request, params }: LoaderFunctionArgs) {
  const viewer = await requireViewer(request);
  const store = await requireStore(viewer, params.id);
  const firstName = (viewer.role === "admin" ? viewer.staff?.name ?? viewer.name : viewer.member?.name ?? viewer.name ?? "").split(" ")[0] ?? "";
  // Everyone but the super admin himself chats with the founder's digital avatar
  const av = viewer.role === "admin" && !viewer.staff ? null : await activeAvatar();
  return json({
    storeId: store.id, storeName: store.name, on: aiEnabledFor(store), allowed: ["analytics", "orders", "confirm", "ofd_calls", "rto", "inbox"].some((x) => can(viewer, x)), firstName,
    design: can(viewer, "online_store") && store.platform === "growpefy",
    avatar: av ? av.name || "Yusuf Ameen" : null,
  });
}

export default function WaiPage() {
  const d = useLoaderData<typeof loader>();
  if (!d.on || !d.allowed) {
    return (
      <div className="panel mx-auto max-w-xl p-8 text-center">
        <WaiLogo className="mx-auto mb-3 h-12 w-12" />
        <p className="font-semibold">{d.allowed ? "Wai isn't turned on for this store yet" : "You don't have access to store reports"}</p>
        <p className="mt-1 text-sm text-ink-soft">{d.allowed ? "Contact Growpefy support to turn it on." : "Ask the store owner to give you the Reports permission."}</p>
      </div>
    );
  }
  return (
    <div className="mx-auto flex h-[calc(100dvh-150px)] min-h-[520px] max-w-3xl flex-col">
      <div className="min-h-0 flex-1">
        <WaiChat storeId={d.storeId} action={`/api/wai/${storeCode(d.storeId)}`} storeName={d.storeName} firstName={d.firstName} avatar={d.avatar ?? undefined} editor={d.design ? `${storePath(d.storeId)}/editor` : undefined} />
      </div>
    </div>
  );
}
