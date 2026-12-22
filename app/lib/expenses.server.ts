// A store's own other expenses (rent, electricity, internet …): the owner enters them, the P&L counts them on their day.
import { and, desc, eq, gte, lte, sql } from "drizzle-orm";
import { db, storeExpenses } from "~/db.server";

export const EXPENSE_CATEGORIES = ["Rent", "Electricity", "Internet & phone", "Tea & snacks", "Travel", "Office", "Software", "Repairs", "Other"] as const;

/** Total and per-category other expenses for days since..until (IST, both included). */
export async function expensesIn(storeId: number, since: string, until: string) {
  const rows = await db.select({ category: storeExpenses.category, v: sql<number>`coalesce(sum(${storeExpenses.amountPaise}), 0)::int`, n: sql<number>`count(*)::int` })
    .from(storeExpenses).where(and(eq(storeExpenses.storeId, storeId), gte(storeExpenses.day, since), lte(storeExpenses.day, until))).groupBy(storeExpenses.category);
  const byCategory = rows.map((r) => ({ category: r.category, paise: r.v, count: r.n })).sort((a, b) => b.paise - a.paise);
  return { total: byCategory.reduce((a, r) => a + r.paise, 0), count: byCategory.reduce((a, r) => a + r.count, 0), byCategory };
}

export async function listExpenses(storeId: number, since: string, until: string) {
  return db.select().from(storeExpenses).where(and(eq(storeExpenses.storeId, storeId), gte(storeExpenses.day, since), lte(storeExpenses.day, until)))
    .orderBy(desc(storeExpenses.day), desc(storeExpenses.id)).limit(500);
}

export async function addExpense(storeId: number, e: { day: string; category: string; amountPaise: number; note: string | null; by: string }) {
  await db.insert(storeExpenses).values({ storeId, day: e.day, category: e.category, amountPaise: e.amountPaise, note: e.note, createdBy: e.by });
}

export async function removeExpense(storeId: number, id: number) {
  await db.delete(storeExpenses).where(and(eq(storeExpenses.id, id), eq(storeExpenses.storeId, storeId)));
}
