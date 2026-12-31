// Owner / manager: who is on a break right now, break time today, leave requests to approve, leave coming up.
import type { ActionFunctionArgs, LoaderFunctionArgs, MetaFunction } from "@remix-run/node";
import { json } from "@remix-run/node";
import { Form, Link, useLoaderData, useNavigation, useRevalidator } from "@remix-run/react";
import { useEffect } from "react";
import { requireViewer } from "~/lib/auth.server";
import { backAtWork, decideLeave, keepOnLeave, setPaidDays, teamTime } from "~/lib/team-time.server";

export const meta: MetaFunction = () => [{ title: "Team attendance · Growpefy" }];

async function owner(request: Request) {
  const v = await requireViewer(request);
  // Super admin: a store owner's team, from ?owner= (the store selected in the menu)
  if (v.role === "admin") {
    const id = Number(new URL(request.url).searchParams.get("owner"));
    if (!id) throw new Response("Not found", { status: 404 });
    return { ownerId: id, by: v.name, isOwner: true };
  }
  if (v.role !== "owner") throw new Response("Not found", { status: 404 });
  return { ownerId: v.userId, by: v.member?.name ?? v.name, isOwner: !v.member };
}

export async function loader({ request }: LoaderFunctionArgs) {
  const o = await owner(request);
  return json({ ...(await teamTime(o.ownerId)), isOwner: o.isOwner });
}

export async function action({ request }: ActionFunctionArgs) {
  const o = await owner(request);
  const fd = await request.formData();
  const id = Number(fd.get("id"));
  const paid = fd.get("paidDays") == null || fd.get("paidDays") === "" ? null : Number(fd.get("paidDays"));
  if (fd.get("intent") === "approve" || fd.get("intent") === "reject") await decideLeave(o.ownerId, id, fd.get("intent") === "approve", o.by, paid);
  if (fd.get("intent") === "paid-days" && paid != null) await setPaidDays(o.ownerId, id, paid);
  // The owner alone says when someone is away without an end date, and when they are back
  if (fd.get("intent") === "keep-leave" && o.isOwner) await keepOnLeave(o.ownerId, id);
  if (fd.get("intent") === "back" && o.isOwner) await backAtWork(o.ownerId, id, String(fd.get("from") ?? ""));
  return json({ ok: true });
}

const day = (d: string) => new Date(`${d}T12:00:00+05:30`).toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short" });
const KIND: Record<string, string> = { lunch: "Lunch", namaz: "Namaz", tea: "Tea", personal: "Personal", break: "Break" };

export default function Attendance() {
  const d = useLoaderData<typeof loader>();
  const busy = useNavigation().state !== "idle";
  const rv = useRevalidator();
  useEffect(() => { const t = setInterval(() => rv.state === "idle" && rv.revalidate(), 30_000); return () => clearInterval(t); }, [rv]);
  const pending = d.leaves.filter((l) => l.status === "pending");
  const upcoming = d.leaves.filter((l) => l.status === "approved");
  const hm = (iso: string) => new Date(iso).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" });
  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-[22px] font-bold">Team attendance</h1>
        <p className="text-[13px] text-ink-soft">Breaks don't stop orders coming to a caller in turn. On approved full-day leave a caller gets no new orders, and their open orders go to the others. When you approve leave, pick how many days are paid: unpaid days come off the salary only, never the incentive.</p>
      </div>

      <div className="grid items-start gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {d.members.map((m) => (
          <div key={m.id} className={`panel flex flex-wrap items-center gap-3 p-4 ${m.onBreak ? "ring-2 ring-[#ffc21a]" : ""}`}>
            <span className={`flex h-10 w-10 items-center justify-center rounded-full text-[14px] font-bold ${m.onLeave ? "bg-paper text-ink-faint" : m.onBreak ? "bg-[#fff6dc] text-[#8a6100]" : "bg-pine-tint text-pine"}`}>{m.name.slice(0, 1).toUpperCase()}</span>
            <div className="min-w-0 flex-1">
              <p className="truncate font-semibold">{m.name}</p>
              <p className="text-[12.5px] text-ink-soft">
                {m.onLeave ? (m.leaveOpen && m.leaveFrom ? `On leave since ${day(m.leaveFrom)}, until back` : `On leave today (${m.onLeave === "half" ? "half day" : "full day"})`) : m.onBreak ? `On ${KIND[m.onBreak.kind] ?? "a"} break since ${new Date(m.onBreak.since).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" })}` : "Working"}
                {" · "}{m.breakMins} min break today
              </p>
              <p className="text-[12px] text-ink-faint">
                {m.late.today ? <>In at {hm(m.late.today.at)}{m.late.today.late > 0 && <b className="ml-1 text-[#b45309]">· {m.late.today.late} min late</b>}</> : "Not in yet today"}
                {m.late.lateDays > 0 && ` · late ${m.late.lateDays} day${m.late.lateDays > 1 ? "s" : ""} this month`}
              </p>
            </div>
            {d.isOwner && <Link to={`/dashboard/my-pay?member=${m.id}`} className="text-[12.5px] font-medium text-pine hover:underline">Pay</Link>}
            {d.isOwner && m.onLeave === "full" && (
              <Form method="post" className="flex w-full flex-wrap items-center gap-2 border-t border-rule pt-3">
                <input type="hidden" name="id" value={m.id} /><input type="hidden" name="intent" value="back" />
                <label className="flex items-center gap-1.5 text-[12.5px] text-ink-soft">From <input type="date" name="from" defaultValue={d.today} min={m.leaveFrom ?? undefined} max={d.today} className="input h-9 w-[140px] px-2" /></label>
                <button disabled={busy} className="btn-primary h-9 flex-1 whitespace-nowrap">Back at work</button>
                <p className="w-full text-[12px] text-ink-faint">Orders and salary start again from this day.</p>
              </Form>
            )}
          </div>
        ))}
        {d.members.length === 0 && <p className="text-[13px] text-ink-soft">No team members yet.</p>}
      </div>

      <div className="panel p-5">
        <h2 className="text-[15px] font-semibold">Leave requests {pending.length > 0 && <span className="ml-1 rounded-full bg-[#ffc21a] px-2 py-0.5 text-[12px] text-[#2b1d00]">{pending.length}</span>}</h2>
        {pending.length === 0 ? <p className="mt-2 text-[13px] text-ink-soft">Nothing waiting.</p> : (
          <ul className="mt-3 divide-y divide-rule">
            {pending.map((l) => (
              <li key={l.id} className="flex flex-wrap items-center gap-3 py-3">
                <div className="min-w-[200px] flex-1">
                  <p className="font-semibold">{l.member}</p>
                  <p className="text-[13px]">{day(l.from)}{l.to !== l.from ? ` – ${day(l.to)}` : ""} · {l.kind === "half" ? "Half day" : "Full day"}</p>
                  {l.reason && <p className="text-[12.5px] text-ink-soft">{l.reason}</p>}
                </div>
                <Form method="post" className="flex flex-wrap items-center gap-2">
                  <input type="hidden" name="id" value={l.id} />
                  {l.kind === "full" && (
                    <label className="flex items-center gap-1.5 text-[12.5px] text-ink-soft">
                      Paid days
                      <input type="number" name="paidDays" min={0} max={l.days} defaultValue={l.days} className="input h-9 w-16 px-2" />
                      <span>of {l.days}</span>
                    </label>
                  )}
                  <button name="intent" value="approve" disabled={busy} className="btn-primary h-9">Approve</button>
                  <button name="intent" value="reject" disabled={busy} className="btn-secondary h-9">Reject</button>
                </Form>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="panel p-5">
        <h2 className="text-[15px] font-semibold">Approved leave</h2>
        {upcoming.length === 0 ? <p className="mt-2 text-[13px] text-ink-soft">No approved leave ahead.</p> : (
          <ul className="mt-3 divide-y divide-rule text-[13.5px]">
            {upcoming.map((l) => (
              <li key={l.id} className="flex flex-wrap items-center gap-3 py-2.5">
                <b className="w-32 truncate">{l.member}</b>
                <span className="min-w-[180px] flex-1">{day(l.from)}{l.open ? " – until back" : l.to !== l.from ? ` – ${day(l.to)}` : ""} · {l.kind === "half" ? "Half day" : "Full day"}</span>
                {d.isOwner && l.kind === "full" && !l.open && l.to >= d.yesterday && (
                  <Form method="post"><input type="hidden" name="id" value={l.id} /><button name="intent" value="keep-leave" disabled={busy} title="No end date: the leave runs until you press Back at work. The extra days are unpaid." className="btn-secondary h-8 px-2.5 text-[12px]">No return date yet</button></Form>
                )}
                {l.kind === "full" && d.isOwner ? (
                  <Form method="post" className="flex items-center gap-1.5 text-[12px] text-ink-soft">
                    <input type="hidden" name="id" value={l.id} /><input type="hidden" name="intent" value="paid-days" />
                    Paid <input type="number" name="paidDays" min={0} max={l.open ? 366 : l.days} defaultValue={l.paidDays} className="input h-8 w-14 px-2" /> of {l.days}{l.open ? " so far" : ""}
                    <button disabled={busy} className="btn-secondary h-8 px-2.5">Save</button>
                  </Form>
                ) : <span className="text-[12px] text-ink-faint">{l.kind === "full" ? `${l.paidDays} of ${l.days} days paid` : "Half day"}</span>}
                <span className="text-[12px] text-ink-faint">Approved by {l.decidedBy}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
