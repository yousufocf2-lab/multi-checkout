// Who may see whose pay: a team member their own; the store owner any of their staff; super admin anyone (?owner=).
import { eq } from "drizzle-orm";
import { db, teamMembers } from "~/db.server";
import type { Viewer } from "~/lib/auth.server";
import { payMembers } from "./payroll.server";

export async function payAccess(viewer: Viewer, wanted: number | null, ownerParam?: number | null) {
  let ownerId: number;
  if (viewer.role === "admin" && !viewer.staff) {
    let o = ownerParam ?? null;
    if (!o && wanted && wanted < 0) o = -wanted; // Wai
    if (!o && wanted) o = (await db.select({ o: teamMembers.ownerId }).from(teamMembers).where(eq(teamMembers.id, wanted)).limit(1))[0]?.o ?? null;
    if (!o) throw new Response("Pick an owner (?owner=)", { status: 404 });
    ownerId = o;
  } else {
    if (viewer.role !== "owner") throw new Response("Not found", { status: 404 });
    if (viewer.member) return { memberId: viewer.member.id, members: null as null | { id: number; name: string }[] };
    ownerId = viewer.userId;
  }
  const members = await payMembers(ownerId);
  const id = wanted && members.some((m) => m.id === wanted) ? wanted : members[0]?.id ?? null;
  if (!id) throw new Response("No team members yet", { status: 404 });
  return { memberId: id, members };
}
