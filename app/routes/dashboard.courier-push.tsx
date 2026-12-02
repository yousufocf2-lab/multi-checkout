// Super admin → Courier webhooks: what to send Delhivery to turn on scan push, and whether scans are coming in.
import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/node";
import { json } from "@remix-run/node";
import { Form, useLoaderData } from "@remix-run/react";
import { useState } from "react";
import { PageHeader } from "~/components/ui";
import { pushSettings, pushToken } from "~/lib/delhivery-push.server";
import { requireSuperAdmin } from "~/lib/auth.server";

export async function loader({ request }: LoaderFunctionArgs) {
  await requireSuperAdmin(request);
  const token = await pushToken();
  const s = await pushSettings();
  return json({ endpoint: "https://growpefy.com/webhooks/delhivery", token, lastAt: s.lastAt ?? null, count: s.count ?? 0, lastAwb: s.lastAwb ?? null });
}

export async function action({ request }: ActionFunctionArgs) {
  await requireSuperAdmin(request);
  const fd = await request.formData();
  if (fd.get("intent") === "new-token") await pushToken(true);
  return json({ ok: true });
}

function Copy({ label, value, secret }: { label: string; value: string; secret?: boolean }) {
  const [show, setShow] = useState(!secret);
  const [done, setDone] = useState(false);
  return (
    <div className="space-y-1">
      <p className="text-[12px] font-medium text-ink-soft">{label}</p>
      <div className="flex items-center gap-2 rounded-lg bg-paper-sunk px-3 py-2">
        <code className="min-w-0 flex-1 truncate text-[13px]">{show ? value : "•".repeat(24)}</code>
        {secret && <button type="button" onClick={() => setShow(!show)} className="text-[12px] font-medium text-ink-soft hover:text-ink">{show ? "Hide" : "Show"}</button>}
        <button type="button" onClick={() => { void navigator.clipboard?.writeText(value).then(() => { setDone(true); setTimeout(() => setDone(false), 1500); }); }}
          className="text-[12px] font-semibold text-[#005bd3] hover:underline">{done ? "Copied" : "Copy"}</button>
      </div>
    </div>
  );
}

export default function CourierPush() {
  const d = useLoaderData<typeof loader>();
  const at = d.lastAt ? new Date(d.lastAt).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }) : null;
  return (
    <div className="mx-auto max-w-3xl">
      <PageHeader title="Courier webhooks" description="Delhivery pushes every scan here, so Fusion Prime shipment statuses update within seconds. Other stores keep the regular check. Stores never see this page." />
      <section className="panel space-y-4 p-5">
        <div className="flex items-center gap-2">
          <h2 className="text-[15px] font-semibold">Delhivery scan push</h2>
          <span className={`rounded-full px-2 py-0.5 text-[11.5px] font-semibold ${d.lastAt ? "bg-[#ecfdf3] text-[#067647]" : "bg-[#fef0c7] text-[#93370d]"}`}>{d.lastAt ? "Receiving" : "Waiting for Delhivery"}</span>
        </div>
        <Copy label="Endpoint (POST, JSON)" value={d.endpoint} />
        <Copy label="Header to send" value={`Authorization: Bearer ${d.token}`} secret />
        <p className="text-[12.5px] text-ink-soft">
          {at ? <>Last scan {at} · {d.count.toLocaleString("en-IN")} AWB update{d.count === 1 ? "" : "s"} so far{d.lastAwb ? <> · last AWB <span className="font-mono">{d.lastAwb}</span></> : null}.</> : "No scans received yet. Email Delhivery (Lastmile-Integration@delhivery.com) the endpoint, the header and one live AWB for their test scan."}
        </p>
        <Form method="post" onSubmit={(e) => { if (!confirm("Make a new token? Delhivery must be sent the new header, or scans will stop.")) e.preventDefault(); }}>
          <button name="intent" value="new-token" className="text-[12.5px] font-medium text-bad hover:underline">Make a new token</button>
        </Form>
      </section>
    </div>
  );
}
