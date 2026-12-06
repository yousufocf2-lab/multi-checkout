// Team breaks and leave. A break doesn't stop a caller getting orders in turn; approved full-day leave does.
import { and, desc, eq, gte, inArray, isNull, lte, sql } from "drizzle-orm";
import { db, teamBreaks, teamLeaves, teamMembers } from "~/db.server";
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

export async function decideLeave(ownerId: number, id: number, approve: boolean, by: string) {
  await db.update(teamLeaves).set({ status: approve ? "approved" : "rejected", decidedBy: by.slice(0, 80), decidedAt: new Date() })
    .where(and(eq(teamLeaves.id, id), eq(teamLeaves.ownerId, ownerId), eq(teamLeaves.status, "pending")));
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
  const [leaves, open, mins] = await Promise.all([
    ids.length ? db.select().from(teamLeaves).where(and(eq(teamLeaves.ownerId, ownerId), inArray(teamLeaves.memberId, ids), gte(teamLeaves.toDate, today), inArray(teamLeaves.status, ["pending", "approved"])))
      .orderBy(teamLeaves.fromDate) : [],
    ids.length ? db.select().from(teamBreaks).where(and(inArray(teamBreaks.memberId, ids), isNull(teamBreaks.endedAt), gte(teamBreaks.startedAt, new Date(`${today}T00:00:00+05:30`)))) : [],
    breakMinutesToday(ids),
  ]);
  return {
    today,
    members: members.map((m) => {
      const b = open.find((x) => x.memberId === m.id);
      const away = leaves.find((l) => l.memberId === m.id && l.status === "approved" && l.fromDate <= today && l.toDate >= today);
      return { id: m.id, name: m.name, breakMins: mins.get(m.id) ?? 0, onBreak: b ? { kind: b.kind, since: b.startedAt.toISOString() } : null, onLeave: away ? away.kind : null };
    }),
    leaves: leaves.map((l) => ({ id: l.id, member: nameOf.get(l.memberId) ?? "Member", memberId: l.memberId, from: l.fromDate, to: l.toDate, kind: l.kind, reason: l.reason, status: l.status, decidedBy: l.decidedBy })),
  };
}
