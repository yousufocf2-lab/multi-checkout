// Which stores the super admin gets notifications for (new orders, delivered celebrations, Wai alerts, parcel flips).
// Chosen on the Notifications page; nothing else is affected (the admin still sees every store's pages).
import { eq } from "drizzle-orm";
import { db, platformSettings } from "~/db.server";
import type { Viewer } from "./auth.server";

let cache: { ids: number[]; at: number } | null = null;

export async function adminAlertStores(): Promise<number[]> {
  if (cache && Date.now() - cache.at < 30_000) return cache.ids;
  const [r] = await db.select({ ids: platformSettings.adminAlertStores }).from(platformSettings).where(eq(platformSettings.id, 1)).limit(1);
  cache = { ids: r?.ids ?? [8], at: Date.now() };
  return cache.ids;
}

export async function setAdminAlertStores(ids: number[]) {
  const clean = [...new Set(ids.filter((n) => Number.isInteger(n) && n > 0))];
  await db.update(platformSettings).set({ adminAlertStores: clean }).where(eq(platformSettings.id, 1));
  cache = { ids: clean, at: Date.now() };
}

/** The super admin (not platform staff): only the chosen stores. Anyone else: unchanged. */
export const isSuperAdmin = (v: Viewer) => v.role === "admin" && !v.staff;
export async function alertScope(v: Viewer, ids: number[]) {
  if (!isSuperAdmin(v)) return ids;
  const on = new Set(await adminAlertStores());
  return ids.filter((id) => on.has(id));
}
