// The team bar on every page for a team member: live pay, break and leave.
import { json, type ActionFunctionArgs, type LoaderFunctionArgs } from "@remix-run/node";
import { requireViewer } from "~/lib/auth.server";
import { payOverview } from "~/lib/payroll.server";
import { cancelLeave, currentBreak, endBreak, leaveDays, markSeen, myLeaves, requestLeave, startBreak } from "~/lib/team-time.server";

const payCache = new Map<number, { at: number; v: Awaited<ReturnType<typeof payOverview>> }>();

async function me(request: Request) {
  const v = await requireViewer(request);
  if (v.role !== "owner" || !v.member) throw json({ error: "Only for team members" }, { status: 403 });
  return { id: v.member.id, ownerId: v.userId, name: v.member.name };
}

export async function loader({ request }: LoaderFunctionArgs) {
  const m = await me(request);
  let pay = payCache.get(m.id);
  if (!pay || Date.now() - pay.at > 90_000) {
    pay = { at: Date.now(), v: await payOverview(m.id).catch((e) => { console.error("[team-me] pay", e instanceof Error ? e.message : e); return null; }) };
    payCache.set(m.id, pay);
  }
  const [b, leaves, seen] = await Promise.all([currentBreak(m.id), myLeaves(m.id), markSeen(m.id).catch(() => null)]);
  const p = pay.v;
  return json({
    pay: p ? { month: p.thisMonth.label, total: p.thisMonth.total, salary: p.thisMonth.salary, incentive: p.thisMonth.incentive, upcoming: p.upcoming,
      current: p.current, lastSalary: p.lastSalary, nextIncentive: p.incentive, delivered: p.batches[0].counts.delivered + p.batches[1].counts.delivered } : null,
    late: seen,
    onBreak: b ? { kind: b.kind, since: b.startedAt.toISOString() } : null,
    leaves: leaves.map((l) => ({ id: l.id, from: l.fromDate, to: l.toDate, kind: l.kind, reason: l.reason, status: l.status, decidedBy: l.decidedBy, days: leaveDays(l.fromDate, l.toDate), paidDays: l.paidDays })),
  }, { headers: { "Cache-Control": "no-store" } });
}

export async function action({ request }: ActionFunctionArgs) {
  const m = await me(request);
  const fd = await request.formData();
  const intent = String(fd.get("intent") ?? "");
  if (intent === "break-start") { await startBreak(m, String(fd.get("kind") ?? "break")); return json({ ok: true }); }
  if (intent === "break-end") { await endBreak(m.id); return json({ ok: true }); }
  if (intent === "leave") {
    const r = await requestLeave(m, { from: String(fd.get("from") ?? ""), to: String(fd.get("to") ?? fd.get("from") ?? ""), kind: String(fd.get("kind") ?? "full"), reason: String(fd.get("reason") ?? "") });
    return json("error" in r ? { ok: false, error: r.error } : { ok: true }, { status: "error" in r ? 400 : 200 });
  }
  if (intent === "leave-cancel") { await cancelLeave(m.id, Number(fd.get("id"))); return json({ ok: true }); }
  return json({ ok: false, error: "Unknown action" }, { status: 400 });
}
