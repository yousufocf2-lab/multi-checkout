// Super admin: which stores send you notifications (new orders, delivered, Wai alerts, parcel flips).
import type { ActionFunctionArgs, LoaderFunctionArgs, MetaFunction } from "@remix-run/node";
import { json } from "@remix-run/node";
import { Form, useActionData, useLoaderData, useNavigation } from "@remix-run/react";
import { useState } from "react";
import { asc } from "drizzle-orm";
import { db, stores } from "~/db.server";
import { requireViewer } from "~/lib/auth.server";
import { adminAlertStores, isSuperAdmin, setAdminAlertStores } from "~/lib/admin-alerts.server";

export const meta: MetaFunction = () => [{ title: "Notifications · Growpefy" }];

async function guard(request: Request) {
  const v = await requireViewer(request);
  if (!isSuperAdmin(v)) throw new Response("Not found", { status: 404 });
  return v;
}

export async function loader({ request }: LoaderFunctionArgs) {
  await guard(request);
  const [on, list] = await Promise.all([
    adminAlertStores(),
    db.select({ id: stores.id, name: stores.name, active: stores.active, domain: stores.checkoutDomain }).from(stores).orderBy(asc(stores.id)),
  ]);
  return json({ on, stores: list });
}

export async function action({ request }: ActionFunctionArgs) {
  await guard(request);
  const fd = await request.formData();
  await setAdminAlertStores(fd.getAll("store").map(Number));
  return json({ ok: true });
}

export default function NotifyStores() {
  const d = useLoaderData<typeof loader>();
  const saved = useActionData<typeof action>();
  const busy = useNavigation().state !== "idle";
  const [q, setQ] = useState("");
  const on = new Set(d.on);
  const list = d.stores.filter((s) => on.has(s.id) || !q || `${s.id} ${s.name} ${s.domain ?? ""}`.toLowerCase().includes(q.toLowerCase()));
  return (
    <div className="mx-auto max-w-2xl space-y-4">
      <div>
        <h1 className="text-[22px] font-bold">Notifications</h1>
        <p className="text-[13px] text-ink-soft">You get new order and delivered notifications (with the celebration) and Wai / parcel alerts only for the stores ticked here. You can still open every store as before.</p>
      </div>
      {saved?.ok && <p className="rounded-lg bg-[#ecfdf3] px-3 py-2 text-[13px] text-[#067647]">Saved.</p>}
      <Form method="post" className="panel p-4">
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search stores" className="h-10 w-full rounded-lg border border-rule px-3 text-[14px]" />
        <ul className="mt-3 max-h-[60vh] divide-y divide-rule overflow-y-auto rounded-lg ring-1 ring-rule">
          {list.map((s) => (
            <li key={s.id}>
              <label className="flex items-center gap-3 px-3 py-2.5 text-[13.5px]">
                <input type="checkbox" name="store" value={s.id} defaultChecked={on.has(s.id)} className="h-4 w-4" />
                <span className="min-w-0 flex-1 truncate"><b>#{s.id}</b> {s.name}</span>
                <span className="shrink-0 text-[11.5px] text-ink-faint">{s.domain ?? ""}{s.active ? "" : " · inactive"}</span>
              </label>
            </li>
          ))}
        </ul>
        <button disabled={busy} className="btn-primary mt-3 h-10 px-5">{busy ? "Saving…" : "Save"}</button>
      </Form>
    </div>
  );
}
