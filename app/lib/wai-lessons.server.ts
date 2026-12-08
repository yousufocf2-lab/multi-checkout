// Wai's training. The team teaches Wai once and it remembers:
// - "Teach Wai" on any Wai reply in the inbox: what the customer asked, what Wai said wrong, what it should say;
// - lessons written by hand on the Wai training page;
// - learnt by itself from the team's own replies in the inbox: a short AI pass turns a reply into a general lesson
//   (skips order-specific ones). The owner's own replies are used right away, team members' wait for approval.
// Active lessons go into Wai's instructions for every chat on the stores they cover.
import { and, desc, eq, lt, sql } from "drizzle-orm";
import { db, stores, waiLessons, waMessages, type Store, type WaiLesson } from "~/db.server";
import { aiModel } from "./ai.server";

const MAX_IN_PROMPT = 60;
const MAX_CHARS = 9000;

const cache = new Map<number, { at: number; rows: WaiLesson[] }>();
export const clearLessonCache = (ownerId: number) => cache.delete(ownerId);

async function activeFor(ownerId: number) {
  const c = cache.get(ownerId);
  if (c && Date.now() - c.at < 60_000) return c.rows;
  const rows = await db.select().from(waiLessons).where(and(eq(waiLessons.ownerId, ownerId), eq(waiLessons.status, "active")))
    .orderBy(desc(waiLessons.updatedAt)).limit(200);
  cache.set(ownerId, { at: Date.now(), rows });
  return rows;
}

/** The block for Wai's instructions ("" when nothing was taught for this store). Newest lessons first. */
export async function lessonsPrompt(store: Pick<Store, "id" | "ownerId">) {
  if (!store.ownerId) return "";
  const rows = (await activeFor(store.ownerId)).filter((l) => !l.storeIds?.length || l.storeIds.includes(store.id)).slice(0, MAX_IN_PROMPT);
  if (!rows.length) return "";
  let out = "";
  for (const l of rows) {
    const one = `\n- ${l.question ? `Customer: "${l.question.slice(0, 300)}"\n  ` : ""}${l.wrong ? `WRONG (never say this): "${l.wrong.slice(0, 300)}"\n  ` : ""}RIGHT: ${l.answer.slice(0, 900)}`;
    if (out.length + one.length > MAX_CHARS) break;
    out += one;
  }
  return out;
}

export async function addLesson(ownerId: number, v: { storeIds: number[] | null; question: string; wrong?: string; answer: string; source: "correction" | "manual" | "team"; status?: "active" | "pending"; by: string; convId?: number | null }) {
  const answer = v.answer.trim().slice(0, 2000);
  if (answer.length < 5) return { error: "Write what Wai should say or do." };
  const [row] = await db.insert(waiLessons).values({
    ownerId, storeIds: v.storeIds?.length ? v.storeIds : null, question: v.question.trim().slice(0, 600), wrong: (v.wrong ?? "").trim().slice(0, 1000),
    answer, source: v.source, status: v.status ?? "active", createdBy: v.by.slice(0, 80), convId: v.convId ?? null,
  }).returning();
  clearLessonCache(ownerId);
  return { lesson: row };
}

export async function updateLesson(ownerId: number, id: number, v: Partial<{ question: string; wrong: string; answer: string; status: "active" | "pending" | "off"; storeIds: number[] | null }>) {
  await db.update(waiLessons).set({
    ...(v.question != null ? { question: v.question.trim().slice(0, 600) } : {}),
    ...(v.wrong != null ? { wrong: v.wrong.trim().slice(0, 1000) } : {}),
    ...(v.answer != null && v.answer.trim().length >= 5 ? { answer: v.answer.trim().slice(0, 2000) } : {}),
    ...(v.status ? { status: v.status } : {}),
    ...(v.storeIds !== undefined ? { storeIds: v.storeIds?.length ? v.storeIds : null } : {}),
    updatedAt: new Date(),
  }).where(and(eq(waiLessons.id, id), eq(waiLessons.ownerId, ownerId)));
  clearLessonCache(ownerId);
}

export async function deleteLesson(ownerId: number, id: number) {
  await db.delete(waiLessons).where(and(eq(waiLessons.id, id), eq(waiLessons.ownerId, ownerId)));
  clearLessonCache(ownerId);
}

export async function listLessons(ownerId: number) {
  return db.select().from(waiLessons).where(eq(waiLessons.ownerId, ownerId)).orderBy(desc(waiLessons.createdAt)).limit(500);
}

/** The customer's messages just before a message (what Wai or the team was answering). */
export async function questionBefore(storeId: number, convId: number, msgId: number) {
  const rows = await db.select({ dir: waMessages.direction, body: waMessages.body }).from(waMessages)
    .where(and(eq(waMessages.storeId, storeId), eq(waMessages.conversationId, convId), lt(waMessages.id, msgId))).orderBy(desc(waMessages.id)).limit(8);
  const qs: string[] = [];
  for (const r of rows) { if (r.dir === "out") { if (qs.length) break; continue; } qs.unshift(r.body); }
  return qs.join("\n").slice(0, 600);
}

/**
 * A team member just replied in the inbox: learn from it. The AI keeps only answers that would fit other
 * customers asking the same thing (no names, order numbers, dates, one-off promises).
 */
export async function learnFromReply(store: Store, convId: number, reply: string, by: string, byOwner: boolean) {
  try {
    if (!store.ownerId || !process.env.ANTHROPIC_API_KEY || reply.trim().length < 25) return;
    const [last] = await db.select({ id: waMessages.id }).from(waMessages).where(and(eq(waMessages.storeId, store.id), eq(waMessages.conversationId, convId), eq(waMessages.direction, "out")))
      .orderBy(desc(waMessages.id)).limit(1);
    const question = last ? await questionBefore(store.id, convId, last.id) : "";
    if (question.trim().length < 4) return;
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({
        model: aiModel(), max_tokens: 400,
        system: `You train a WhatsApp sales assistant for an Indian online store from how its human team answers customers.
Given a customer's message and the team's reply, decide if the reply teaches something the assistant should say to OTHER customers who ask the same kind of thing (a policy, product fact, how returns/refunds/delivery/payment work, how to handle a worry or objection).
Skip it if it is only about this customer's order (status, tracking, dates, address, their order number), a greeting, small talk, or a one-off promise.
Reply ONLY with JSON: {"skip":true} or {"question":"<the customer's question, general, in their language, no names/numbers>","answer":"<what to say, as an instruction for the assistant, general, no names/order numbers/dates, keep the team's facts exactly>"}`,
        messages: [{ role: "user", content: `Customer:\n${question}\n\nTeam reply:\n${reply.slice(0, 1500)}` }],
      }),
      signal: AbortSignal.timeout(25_000),
    });
    const j = (await res.json().catch(() => ({}))) as { content?: { type: string; text?: string }[] };
    const text = j.content?.find((b) => b.type === "text")?.text ?? "";
    const m = /\{[\s\S]*\}/.exec(text);
    if (!m) return;
    const v = JSON.parse(m[0]) as { skip?: boolean; question?: string; answer?: string };
    if (v.skip || !v.answer || !v.question) return;
    // Already known? (same question taught before)
    const norm = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    const known = (await listLessons(store.ownerId)).some((l) => l.status !== "off" && norm(l.question) === norm(v.question!));
    if (known) return;
    const owned = await db.select({ id: stores.id }).from(stores).where(eq(stores.ownerId, store.ownerId));
    await addLesson(store.ownerId, {
      storeIds: owned.length > 1 ? [store.id] : null, question: v.question, answer: v.answer, source: "team",
      status: byOwner ? "active" : "pending", by, convId,
    });
    console.log(`[wai-lessons] store ${store.id}: learnt from ${by}'s reply (${byOwner ? "active" : "waiting for approval"}): ${v.question.slice(0, 80)}`);
  } catch (e) {
    console.error("[wai-lessons] learn", e instanceof Error ? e.message : e);
  }
}

export const lessonCounts = async (ownerId: number) => {
  const r = await db.select({ status: waiLessons.status, n: sql<number>`count(*)::int` }).from(waiLessons).where(eq(waiLessons.ownerId, ownerId)).groupBy(waiLessons.status);
  return Object.fromEntries(r.map((x) => [x.status, x.n])) as Record<string, number>;
};
