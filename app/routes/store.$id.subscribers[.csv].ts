// Website newsletter signups (Online Store → Email signups) as Excel, PDF or CSV.
import type { LoaderFunctionArgs } from "@remix-run/node";
import { desc, eq } from "drizzle-orm";
import { db, storeSubscribers } from "~/db.server";
import { requireStore, requireViewer } from "~/lib/auth.server";
import { catalogAllowed } from "~/lib/catalog.server";
import { exportResponse, formatOf } from "~/lib/export.server";

export async function loader({ request, params }: LoaderFunctionArgs) {
  const viewer = await requireViewer(request);
  const store = await requireStore(viewer, params.id);
  if (!catalogAllowed(viewer, store)) throw new Response("Not found", { status: 404 });
  const rows = await db.select().from(storeSubscribers).where(eq(storeSubscribers.storeId, store.id)).orderBy(desc(storeSubscribers.createdAt));
  return exportResponse(formatOf(new URL(request.url)), {
    file: `email-signups-${store.slug}`, title: `Email signups · ${store.name}`, summary: [["Signups", rows.length]],
    sheets: [{ name: "Signups", columns: [{ key: "email", label: "Email", width: 30 }, { key: "at", label: "Signed up (IST)", width: 20 }, { key: "page", label: "Page", width: 30 }],
      rows: rows.map((r) => ({ email: r.email, at: r.createdAt.toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }), page: r.source ?? "" })) }],
  });
}
