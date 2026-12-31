// Team breaks and leave. A break doesn't stop a caller getting orders in turn; approved full-day leave does.
import { and, desc, eq, gt, gte, inArray, isNull, lte, sql } from "drizzle-orm";
import { db, teamBreaks, teamDays, teamLeaves, teamMembers } from "~/db.server";
import { addDays } from "./dates";
import { istDay } from "./costs.server";

export const BREAK_KINDS = { lunch: "Lunch", namaz: "Namaz", tea: "Tea", personal: "Personal", break: "Break" } as const;
export type BreakKind = keyof typeof BREAK_KINDS;
export const LEAVE_KINDS = { full: "Full day", half: "Half day" } as const;

export async function currentBreak(memberId: number) {
  const [b] = await db.select().from(teamBreaks).where(and(eq(teamBreaks.memberId, memberId), isNull(teamBreaks.endedAt))).orderBy(desc(teamBreaks.startedAt)).limit(1);
  // A break left open past midnight is closed at the end of that day
  if (b && istDay(b.startedAt) !== istDay(new Date())) {
    await db.update(teamBreaks).set({ endedAt: new Date(`${istDay(b.startedAt)}T23:59:59+05:30`) }).where(eq(teamBreaks.id, b.id));
    return null;
  }
  return b ?? null;
}

export async function startBreak(member: { id: number; ownerId: number }, kind: string) {
  if (await currentBreak(member.id)) return;
  await db.insert(teamBreaks).values({ memberId: member.id, ownerId: member.ownerId, kind: kind in BREAK_KINDS ? kind : "break" });
}

export async function endBreak(memberId: number) {
  await db.update(teamBreaks).set({ endedAt: new Date() }).where(and(eq(teamBreaks.memberId, memberId), isNull(teamBreaks.endedAt)));
}

/** Minutes of break today (finished + running). */
export async function breakMinutesToday(memberIds: number[]) {
  if (!memberIds.length) return new Map<number, number>();
  const from = new Date(`${istDay(new Date())}T00:00:00+05:30`);
  const rows = await db.select({ id: teamBreaks.memberId, mins: sql<number>`coalesce(sum(extract(epoch from (coalesce(${teamBreaks.endedAt}, now()) - ${teamBreaks.startedAt})) / 60), 0)::int` })
    .from(teamBreaks).where(and(inArray(teamBreaks.memberId, memberIds), gte(teamBreaks.startedAt, from))).groupBy(teamBreaks.memberId);
  return new Map(rows.map((r) => [r.id, r.mins]));
}

export async function requestLeave(member: { id: number; ownerId: number }, input: { from: string; to: string; kind: string; reason: string }) {
  const ok = (d: string) => /^\d{4}-\d{2}-\d{2}$/.test(d);
  if (!ok(input.from) || !ok(input.to)) return { error: "Pick the dates." };
  if (input.to < input.from) return { error: "The last day can't be before the first day." };
  if (input.from < istDay(new Date())) return { error: "Leave can't start in the past." };
  const kind = input.kind === "half" ? "half" : "full";
  if (kind === "half" && input.to !== input.from) return { error: "A half day is one day." };
  const reason = input.reason.trim().slice(0, 300);
  if (!reason) return { error: "Write the reason." };
  await db.insert(teamLeaves).values({ memberId: member.id, ownerId: member.ownerId, fromDate: input.from, toDate: input.to, kind, reason });
  return { ok: true as const };
}

export async function cancelLeave(memberId: number, id: number) {
  await db.update(teamLeaves).set({ status: "cancelled" }).where(and(eq(teamLeaves.id, id), eq(teamLeaves.memberId, memberId), inArray(teamLeaves.status, ["pending", "approved"]), gte(teamLeaves.fromDate, istDay(new Date()))));
}

/** Days in a leave (both ends included). */
export const leaveDays = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400_000) + 1;

/** The end date kept for leave without one ("until they're back"). */
const OPEN_END = "2099-12-31";

/** Days of a leave so far, for leave without an end date; all its days otherwise. */
export const daysOf = (l: { fromDate: string; toDate: string; openEnded: boolean }) => {
  const today = istDay(new Date());
  return l.openEnded ? Math.max(1, leaveDays(l.fromDate, today)) : leaveDays(l.fromDate, l.toDate);
};

/** Nobody knows when they'll be back: the leave runs until the owner presses "Back at work". Days not marked paid stay unpaid. */
export async function keepOnLeave(ownerId: number, id: number) {
  const [l] = await db.select().from(teamLeaves).where(and(eq(teamLeaves.id, id), eq(teamLeaves.ownerId, ownerId), eq(teamLeaves.status, "approved"), eq(teamLeaves.kind, "full"))).limit(1);
  if (!l || l.openEnded || l.toDate < addDays(istDay(new Date()), -1)) return;
  // The paid days stay what they were: the extra days are unpaid
  await db.update(teamLeaves).set({ openEnded: true, toDate: OPEN_END, paidDays: l.paidDays ?? leaveDays(l.fromDate, l.toDate) }).where(eq(teamLeaves.id, l.id));
}

/** Back at work from a day (today or earlier): the leave ends the day before; orders and salary start again from that day. */
export async function backAtWork(ownerId: number, memberId: number, from: string) {
  const today = istDay(new Date());
  const day = /^\d{4}-\d{2}-\d{2}$/.test(from) && from <= today ? from : today;
  const rows = await db.select().from(teamLeaves).where(and(eq(teamLeaves.ownerId, ownerId), eq(teamLeaves.memberId, memberId), eq(teamLeaves.status, "approved"),
    eq(teamLeaves.kind, "full"), lte(teamLeaves.fromDate, today), gte(teamLeaves.toDate, today)));
  for (const l of rows) {
    if (l.fromDate >= day) await db.update(teamLeaves).set({ status: "cancelled", openEnded: false, toDate: l.openEnded ? today : l.toDate }).where(eq(teamLeaves.id, l.id));
    else await db.update(teamLeaves).set({ openEnded: false, toDate: addDays(day, -1) }).where(eq(teamLeaves.id, l.id));
  }
}

/** Approve (with how many of the days are paid; the rest come off the salary, never the incentive) or reject. */
export async function decideLeave(ownerId: number, id: number, approve: boolean, by: string, paidDays?: number | null) {
  const [l] = await db.select().from(teamLeaves).where(and(eq(teamLeaves.id, id), eq(teamLeaves.ownerId, ownerId))).limit(1);
  if (!l || l.status !== "pending") return;
  const total = leaveDays(l.fromDate, l.toDate);
  const paid = paidDays == null || !Number.isFinite(paidDays) ? total : Math.max(0, Math.min(total, Math.round(paidDays)));
  await db.update(teamLeaves).set({ status: approve ? "approved" : "rejected", decidedBy: by.slice(0, 80), decidedAt: new Date(), paidDays: approve ? paid : null })
    .where(and(eq(teamLeaves.id, id), eq(teamLeaves.ownerId, ownerId), eq(teamLeaves.status, "pending")));
}

/** Change how many days of an approved leave are paid. */
export async function setPaidDays(ownerId: number, id: number, paidDays: number) {
  const [l] = await db.select().from(teamLeaves).where(and(eq(teamLeaves.id, id), eq(teamLeaves.ownerId, ownerId), eq(teamLeaves.status, "approved"))).limit(1);
  if (!l) return;
  const total = l.openEnded ? 366 : leaveDays(l.fromDate, l.toDate);
  await db.update(teamLeaves).set({ paidDays: Math.max(0, Math.min(total, Math.round(paidDays))) }).where(eq(teamLeaves.id, l.id));
}

/** Members on approved full-day leave on a day (they get no new orders). */
export async function onLeave(memberIds: number[], day = istDay(new Date())) {
  if (!memberIds.length) return new Set<number>();
  const rows = await db.select({ id: teamLeaves.memberId }).from(teamLeaves).where(and(inArray(teamLeaves.memberId, memberIds), eq(teamLeaves.status, "approved"),
    eq(teamLeaves.kind, "full"), lte(teamLeaves.fromDate, day), gte(teamLeaves.toDate, day)));
  return new Set(rows.map((r) => r.id));
}

export async function myLeaves(memberId: number) {
  return db.select().from(teamLeaves).where(and(eq(teamLeaves.memberId, memberId), gte(teamLeaves.toDate, istDay(new Date(Date.now() - 60 * 86400_000)))))
    .orderBy(desc(teamLeaves.fromDate)).limit(20);
}

/** The owner's view: requests waiting, leave coming up, and who is on a break now. */
export async function teamTime(ownerId: number) {
  const today = istDay(new Date());
  const members = await db.select({ id: teamMembers.id, name: teamMembers.name }).from(teamMembers)
    .where(and(eq(teamMembers.scope, "owner"), eq(teamMembers.ownerId, ownerId), eq(teamMembers.active, true), eq(teamMembers.kind, "staff")));
  const ids = members.map((m) => m.id);
  const nameOf = new Map(members.map((m) => [m.id, m.name]));
  const [leaves, open, mins, late] = await Promise.all([
    ids.length ? db.select().from(teamLeaves).where(and(eq(teamLeaves.ownerId, ownerId), inArray(teamLeaves.memberId, ids), gte(teamLeaves.toDate, istDay(new Date(Date.now() - 31 * 86400_000))), inArray(teamLeaves.status, ["pending", "approved"])))
      .orderBy(teamLeaves.fromDate) : [],
    ids.length ? db.select().from(teamBreaks).where(and(inArray(teamBreaks.memberId, ids), isNull(teamBreaks.endedAt), gte(teamBreaks.startedAt, new Date(`${today}T00:00:00+05:30`)))) : [],
    breakMinutesToday(ids),
    lateBook(ids),
  ]);
  return {
    today, yesterday: addDays(today, -1),
    members: members.map((m) => {
      const b = open.find((x) => x.memberId === m.id);
      const away = leaves.find((l) => l.memberId === m.id && l.status === "approved" && l.fromDate <= today && l.toDate >= today);
      return { id: m.id, name: m.name, breakMins: mins.get(m.id) ?? 0, late: late.get(m.id) ?? { today: null, lateDays: 0 }, onBreak: b ? { kind: b.kind, since: b.startedAt.toISOString() } : null, onLeave: away ? away.kind : null, leaveFrom: away?.fromDate ?? null, leaveOpen: away?.openEnded ?? false };
    }),
    leaves: leaves.map((l) => ({ id: l.id, member: nameOf.get(l.memberId) ?? "Member", memberId: l.memberId, from: l.fromDate, to: l.toDate, kind: l.kind, reason: l.reason, status: l.status, decidedBy: l.decidedBy,
      open: l.openEnded, days: daysOf(l), paidDays: l.openEnded ? (l.paidDays ?? 0) : Math.min(l.paidDays ?? Infinity, leaveDays(l.fromDate, l.toDate)) })),
  };
}

/** First visit of the day: kept once per day, with how late it was against the member's shift start (IST).
 *  Only a warning: pay is never cut for coming late. */
export async function markSeen(memberId: number) {
  const day = istDay(new Date());
  const [m] = await db.select({ shift: teamMembers.shiftStart }).from(teamMembers).where(eq(teamMembers.id, memberId)).limit(1);
  let late = 0;
  if (m?.shift) {
    const [h, mi] = m.shift.split(":").map(Number);
    const start = new Date(`${day}T${String(h).padStart(2, "0")}:${String(mi).padStart(2, "0")}:00+05:30`).getTime();
    late = Math.max(0, Math.floor((Date.now() - start) / 60_000));
    if (late <= 10) late = 0; // 10 minutes of grace
  }
  await db.insert(teamDays).values({ memberId, day, lateMins: late }).onConflictDoNothing();
  const [row] = await db.select().from(teamDays).where(and(eq(teamDays.memberId, memberId), eq(teamDays.day, day))).limit(1);
  const monthStart = day.slice(0, 8) + "01";
  const lateDays = await db.select({ n: sql<number>`count(*)::int` }).from(teamDays).where(and(eq(teamDays.memberId, memberId), gte(teamDays.day, monthStart), gt(teamDays.lateMins, 0)));
  return { shift: m?.shift ?? null, lateMins: row?.lateMins ?? 0, firstSeen: row?.firstSeen.toISOString() ?? null, lateDaysThisMonth: lateDays[0]?.n ?? 0 };
}

/** Late days this month and today's first visit, per member (owner's attendance page). */
export async function lateBook(memberIds: number[]) {
  const out = new Map<number, { today: { at: string; late: number } | null; lateDays: number }>();
  if (!memberIds.length) return out;
  const day = istDay(new Date());
  const rows = await db.select().from(teamDays).where(and(inArray(teamDays.memberId, memberIds), gte(teamDays.day, day.slice(0, 8) + "01")));
  for (const id of memberIds) {
    const mine = rows.filter((r) => r.memberId === id);
    const t = mine.find((r) => r.day === day);
    out.set(id, { today: t ? { at: t.firstSeen.toISOString(), late: t.lateMins } : null, lateDays: mine.filter((r) => r.lateMins > 0).length });
  }
  return out;
}
