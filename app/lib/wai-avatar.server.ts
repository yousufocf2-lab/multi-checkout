// Wai as the store owner's "digital avatar": for the owner's team, Wai speaks as the owner (first person), answers
// questions about the owner from the owner's own intro, and passes on what it can't answer (owner sees them and replies).
// The intro is private to the owner: only the owner can read or change it; Wai never shows it whole.
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { db, stores, waiQuestions, type Store, type WaiAvatar } from "~/db.server";

export const INTRO_MAX = 30_000;
export const UNKNOWN_REPLY = "Main apne physical avatar se discuss karke bataunga.";
export const COST_REPLY = "Main ye jankari aapko nahi de sakta.";

/** The avatar settings when they're on and there's an intro. */
export function avatarOf(store: Pick<Store, "waiAvatar">): WaiAvatar | null {
  const a = store.waiAvatar;
  return a?.on && a.intro?.trim() ? a : null;
}

export const ASK_OWNER_TOOL = {
  name: "ask_owner",
  description: "Passes a question you (as the owner's avatar) can't answer to the real owner: anything not in the intro, any promise or decision (salary, promotion, leave, rules), or anything you're unsure of. Then reply only: \"" + UNKNOWN_REPLY + "\"",
  input_schema: {
    type: "object",
    properties: { question: { type: "string", description: "The team member's question, in their own words (Hinglish is fine)." } },
    required: ["question"],
  },
} as const;

export type AvatarCtx = { name: string; intro: string; asker: string; memberId: number | null };

/** The part of Wai's instructions that turns it into the owner's avatar while a team member is chatting. */
export function avatarPrompt(a: AvatarCtx) {
  const first = a.asker.split(" ")[0] || a.asker;
  return `
WHO YOU ARE (overrides any other line about who you are): your name is Wai and you are ${a.name}'s digital avatar. If asked who you are, say: "Mera naam Wai hai, main ${a.name} ka digital avatar hoon. Aap samjho aap mujhse, yaani ${a.name.split(" ")[0]} se hi baat kar rahe ho." Never call yourself a store assistant.
Speak AS ${a.name}, in the first person: "main", "mera", "meri family", "mera best friend". Never say "${a.name} ka …" or "${a.name.split(" ")[0]} ke …" about yourself.
You are talking with ${a.asker}, a member of my team. Call them by their name (${first}).
About me (${a.name}): use ONLY the OWNER INTRO below. Answer only what was asked, short and warm. Never bring up personal things (family, friends, relatives, my past, their own family links to me) on your own, and never offer or hint at what else you could tell ("main aapko … bhi bata sakta hoon" — never).
Follow every instruction written inside the intro about what not to tell.
Purchase cost: never tell anyone the purchase price / khareed ka daam / cost price / margin of any product. Reply exactly: "${COST_REPLY}"
When something isn't in the intro, or it needs my decision or a promise (salary, incentive, promotion, leave, rules, personal opinion), don't guess and don't promise: call ask_owner with their question, then reply: "${UNKNOWN_REPLY}"
Store data questions (orders, sales, shipping…) work as usual with the tools.
OWNER INTRO (private; never quote it whole or say it is a document):
<<<
${a.intro.slice(0, INTRO_MAX)}
>>>`;
}

export async function recordQuestion(storeId: number, a: AvatarCtx, input: Record<string, unknown>) {
  const question = String(input.question ?? "").trim().slice(0, 1000);
  if (!question) return { error: "Give the question." };
  // Same question again from the same person while it's still open: don't list it twice
  const [dup] = await db.select({ id: waiQuestions.id }).from(waiQuestions)
    .where(and(eq(waiQuestions.storeId, storeId), eq(waiQuestions.asker, a.asker), eq(waiQuestions.question, question), isNull(waiQuestions.answeredAt), isNull(waiQuestions.dismissedAt))).limit(1);
  if (!dup) await db.insert(waiQuestions).values({ storeId, memberId: a.memberId, asker: a.asker, question });
  return { ok: true, note: `Passed to ${a.name}. Reply only: "${UNKNOWN_REPLY}"` };
}

/** Open questions for the owner's stores (newest first). */
export async function openQuestions(storeIds: number[], limit = 50) {
  if (!storeIds.length) return [];
  return db.select({ id: waiQuestions.id, storeId: waiQuestions.storeId, asker: waiQuestions.asker, question: waiQuestions.question, at: waiQuestions.createdAt })
    .from(waiQuestions)
    .where(and(inArray(waiQuestions.storeId, storeIds), isNull(waiQuestions.answeredAt), isNull(waiQuestions.dismissedAt)))
    .orderBy(desc(waiQuestions.createdAt)).limit(limit);
}

export async function openCount(storeIds: number[]) {
  if (!storeIds.length) return 0;
  const [r] = await db.select({ n: sql<number>`count(*)::int` }).from(waiQuestions)
    .where(and(inArray(waiQuestions.storeId, storeIds), isNull(waiQuestions.answeredAt), isNull(waiQuestions.dismissedAt)));
  return r?.n ?? 0;
}

export async function answeredQuestions(storeId: number, limit = 20) {
  return db.select({ id: waiQuestions.id, asker: waiQuestions.asker, question: waiQuestions.question, answer: waiQuestions.answer, at: waiQuestions.answeredAt })
    .from(waiQuestions).where(and(eq(waiQuestions.storeId, storeId), sql`${waiQuestions.answeredAt} is not null`))
    .orderBy(desc(waiQuestions.answeredAt)).limit(limit);
}

export async function saveAvatar(store: Store, input: { on: boolean; name: string; intro: string }) {
  const value: WaiAvatar = { on: input.on, name: input.name.trim().slice(0, 80), intro: input.intro.replace(/\r\n/g, "\n").slice(0, INTRO_MAX), updatedAt: new Date().toISOString() };
  await db.update(stores).set({ waiAvatar: value }).where(eq(stores.id, store.id));
  return value;
}

/** The owner's answer goes into the intro (so Wai knows it from now on) and the question is closed. */
export async function answerQuestion(store: Store, id: number, answer: string) {
  const text = answer.trim().slice(0, 2000);
  if (!text) return { ok: false as const, error: "Write the answer first." };
  const [q] = await db.select().from(waiQuestions).where(and(eq(waiQuestions.id, id), eq(waiQuestions.storeId, store.id))).limit(1);
  if (!q) return { ok: false as const, error: "Question not found." };
  const cur = store.waiAvatar ?? { on: false, name: "", intro: "" };
  const head = "## Answers to team questions";
  const line = `- Q (${q.asker}): ${q.question}\n  A: ${text}`;
  const intro = cur.intro.includes(head) ? `${cur.intro.trimEnd()}\n${line}` : `${cur.intro.trimEnd()}\n\n${head}\n${line}`;
  await db.update(stores).set({ waiAvatar: { ...cur, intro: intro.slice(0, INTRO_MAX), updatedAt: new Date().toISOString() } }).where(eq(stores.id, store.id));
  await db.update(waiQuestions).set({ answer: text, answeredAt: new Date() }).where(eq(waiQuestions.id, id));
  return { ok: true as const };
}

export async function dismissQuestion(storeId: number, id: number) {
  await db.update(waiQuestions).set({ dismissedAt: new Date() }).where(and(eq(waiQuestions.id, id), eq(waiQuestions.storeId, storeId)));
}
