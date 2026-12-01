// Wai limits and usage per store: questions per day / month (IST), set by the super admin.
import { and, eq, gte, sql } from "drizzle-orm";
import { aiUsage, db, type Store } from "~/db.server";

const IST = 330 * 60_000;
export const istToday = () => new Date(Date.now() + IST).toISOString().slice(0, 10);
const monthStart = () => `${istToday().slice(0, 7)}-01`;

export async function aiCounts(storeId: number) {
  const [r] = await db.select({
    today: sql<number>`coalesce(sum(${aiUsage.questions}) filter (where ${aiUsage.day} = ${istToday()}::date), 0)::int`,
    month: sql<number>`coalesce(sum(${aiUsage.questions}), 0)::int`,
  }).from(aiUsage).where(and(eq(aiUsage.storeId, storeId), gte(aiUsage.day, monthStart())));
  return { today: r?.today ?? 0, month: r?.month ?? 0 };
}

/** null when the store may ask, otherwise the message to show. */
export async function aiLimitReached(store: Pick<Store, "id" | "aiSettings">) {
  const s = store.aiSettings ?? {};
  if (!s.daily && !s.monthly) return null;
  const c = await aiCounts(store.id);
  if (s.daily && c.today >= s.daily) return `Today's Wai limit (${s.daily} questions) is used up. It opens again tomorrow.`;
  if (s.monthly && c.month >= s.monthly) return `This month's Wai limit (${s.monthly} questions) is used up.`;
  return null;
}

export async function recordAiUsage(storeId: number, u: { in?: number; out?: number; cacheRead?: number; cacheWrite?: number } = {}) {
  await db.insert(aiUsage).values({ storeId, day: istToday(), questions: 1, tokensIn: u.in ?? 0, tokensOut: u.out ?? 0, cacheRead: u.cacheRead ?? 0, cacheWrite: u.cacheWrite ?? 0 })
    .onConflictDoUpdate({
      target: [aiUsage.storeId, aiUsage.day],
      set: {
        questions: sql`${aiUsage.questions} + 1`, tokensIn: sql`${aiUsage.tokensIn} + ${u.in ?? 0}`, tokensOut: sql`${aiUsage.tokensOut} + ${u.out ?? 0}`,
        cacheRead: sql`${aiUsage.cacheRead} + ${u.cacheRead ?? 0}`, cacheWrite: sql`${aiUsage.cacheWrite} + ${u.cacheWrite ?? 0}`,
      },
    });
}
