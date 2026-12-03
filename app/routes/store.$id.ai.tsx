import type { LoaderFunctionArgs } from "@remix-run/node";
import { json } from "@remix-run/node";
import { Link, useLoaderData } from "@remix-run/react";
import { WaiChat, WaiLogo } from "~/components/Wai";
import { storeCode, storePath } from "~/lib/store-code";
import { aiEnabledFor } from "~/lib/ai.server";
import { can, requireStore, requireViewer } from "~/lib/auth.server";
import { avatarOf, openCount } from "~/lib/wai-avatar.server";

export async function loader({ request, params }: LoaderFunctionArgs) {
  const viewer = await requireViewer(request);
  const store = await requireStore(viewer, params.id);
  const firstName = (viewer.role === "admin" ? viewer.staff?.name ?? viewer.name : viewer.member?.name ?? viewer.name ?? "").split(" ")[0] ?? "";
  // The store owner themself manages the avatar; a team member chats with it
  const owner = viewer.role === "owner" && !viewer.member && store.ownerId === viewer.userId;
  const av = avatarOf(store);
  return json({
    storeId: store.id, storeName: store.name, on: aiEnabledFor(store), allowed: can(viewer, "analytics"), firstName,
    design: can(viewer, "online_store") && store.platform === "growpefy",
    owner, asks: owner ? await openCount([store.id]).catch(() => 0) : 0,
    avatar: viewer.role === "owner" && viewer.member && av ? av.name || viewer.name : null,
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
      {d.owner && (
        <div className="mb-2 flex shrink-0 justify-end">
          <Link to={`${storePath(d.storeId)}/wai-avatar`} className="inline-flex items-center gap-1.5 rounded-lg border border-rule bg-surface px-3 py-1.5 text-[12.5px] font-semibold text-[#05524a] hover:bg-[#05524a]/5">
            Your digital avatar
            {d.asks > 0 && <span className="num rounded-full bg-[#05524a] px-1.5 text-[10.5px] text-white">{d.asks}</span>}
          </Link>
        </div>
      )}
      <div className="min-h-0 flex-1">
        <WaiChat storeId={d.storeId} action={`/api/wai/${storeCode(d.storeId)}`} storeName={d.storeName} firstName={d.firstName} avatar={d.avatar ?? undefined} editor={d.design ? `${storePath(d.storeId)}/editor` : undefined} />
      </div>
    </div>
  );
}
