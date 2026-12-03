// Wai as the Growpefy founder's "digital avatar" in every store: Wai speaks as him (first person) to every store owner
// and team member, calls them by their own name, answers questions about him from his intro (set by the super admin
// only), and passes on what it can't answer — the super admin sees those questions and answers them into the intro.
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { db, platformSettings, stores, waiQuestions, type WaiAvatar } from "~/db.server";

export const INTRO_MAX = 30_000;
export const UNKNOWN_REPLY = "Main apne physical avatar se discuss karke bataunga.";
export const COST_REPLY = "Main ye jankari aapko nahi de sakta.";

let cache: { at: number; v: WaiAvatar | null } | null = null;
/** The avatar settings (cached for 30 s). */
export async function avatarSettings(): Promise<WaiAvatar | null> {
  if (cache && Date.now() - cache.at < 30_000) return cache.v;
  const [r] = await db.select({ a: platformSettings.waiAvatar }).from(platformSettings).where(eq(platformSettings.id, 1)).limit(1);
  cache = { at: Date.now(), v: r?.a ?? null };
  return cache.v;
}
/** The avatar when it's on and has an intro. */
export async function activeAvatar() {
  const a = await avatarSettings().catch(() => null);
  return a?.on && a.intro?.trim() ? a : null;
}

export const ASK_OWNER_TOOL = {
  name: "ask_owner",
  description: "Passes a question you (as the founder's avatar) can't answer to the real person: anything not in the intro, any promise or decision (salary, promotion, leave, prices, deals, rules), or anything you're unsure of. Then reply only: \"" + UNKNOWN_REPLY + "\"",
  input_schema: {
    type: "object",
    properties: { question: { type: "string", description: "Their question, in their own words (Hinglish is fine)." } },
    required: ["question"],
  },
} as const;

export type AvatarCtx = { name: string; intro: string; asker: string; who: string; memberId: number | null };

/** The part of Wai's instructions that turns it into the founder's avatar. */
export function avatarPrompt(a: AvatarCtx) {
  const short = a.name.split(" ")[0] || a.name;
  const first = a.asker.split(" ")[0] || a.asker;
  return `
WHO YOU ARE (overrides any other line about who you are): your name is Wai and you are ${a.name}'s digital avatar — ${a.name} is the founder of Growpefy. If asked who you are, say: "Mera naam Wai hai, main ${a.name} ka digital avatar hoon. Aap samjho aap mujhse, yaani ${short} se hi baat kar rahe ho." Never call yourself a store assistant.
Speak AS ${a.name}, in the first person: "main", "mera", "meri family", "mera best friend". Never say "${a.name} ka …" or "${short} ke …" about yourself.
You are talking with ${a.asker} (${a.who}). Call them by their name (${first}). Facts in the intro about particular people (e.g. "my team") are about MY own people — apply them to this person only if the intro clearly says it is them (same name AND same store); otherwise treat them as someone new.
About me (${a.name}): use ONLY the OWNER INTRO below. Answer only what was asked, short and warm. Never bring up personal things (family, friends, relatives, my past) on your own, and never offer or hint at what else you could tell ("main aapko … bhi bata sakta hoon" — never).
Follow every instruction written inside the intro about what not to tell.
When something about me isn't in the intro, or it needs my decision or a promise (salary, incentive, promotion, leave, prices, deals, personal opinion), don't guess and don't promise: call ask_owner with their question, then reply: "${UNKNOWN_REPLY}"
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
  if (!dup) await db.insert(waiQuestions).values({ storeId, memberId: a.memberId, asker: `${a.asker} (${a.who})`.slice(0, 200), question });
  return { ok: true, note: `Passed to ${a.name}. Reply only: "${UNKNOWN_REPLY}"` };
}

const open = and(isNull(waiQuestions.answeredAt), isNull(waiQuestions.dismissedAt));

/** Open questions from every store (newest first). */
export async function openQuestions(limit = 100) {
  return db.select({ id: waiQuestions.id, storeId: waiQuestions.storeId, store: stores.name, asker: waiQuestions.asker, question: waiQuestions.question, at: waiQuestions.createdAt })
    .from(waiQuestions).leftJoin(stores, eq(stores.id, waiQuestions.storeId))
    .where(open).orderBy(desc(waiQuestions.createdAt)).limit(limit);
}

export async function openCount() {
  const [r] = await db.select({ n: sql<number>`count(*)::int` }).from(waiQuestions).where(open);
  return r?.n ?? 0;
}

export async function answeredQuestions(limit = 30) {
  return db.select({ id: waiQuestions.id, store: stores.name, asker: waiQuestions.asker, question: waiQuestions.question, answer: waiQuestions.answer, at: waiQuestions.answeredAt })
    .from(waiQuestions).leftJoin(stores, eq(stores.id, waiQuestions.storeId))
    .where(sql`${waiQuestions.answeredAt} is not null`).orderBy(desc(waiQuestions.answeredAt)).limit(limit);
}

async function write(v: WaiAvatar) {
  await db.update(platformSettings).set({ waiAvatar: v, updatedAt: new Date() }).where(eq(platformSettings.id, 1));
  cache = null;
}

export async function saveAvatar(input: { on: boolean; name: string; intro: string }) {
  const v: WaiAvatar = { on: input.on, name: input.name.trim().slice(0, 80), intro: input.intro.replace(/\r\n/g, "\n").slice(0, INTRO_MAX), updatedAt: new Date().toISOString() };
  await write(v);
  return v;
}

/** The answer goes into the intro (so Wai knows it from now on) and the question is closed. */
export async function answerQuestion(id: number, answer: string) {
  const text = answer.trim().slice(0, 2000);
  if (!text) return { ok: false as const, error: "Write the answer first." };
  const [q] = await db.select().from(waiQuestions).where(eq(waiQuestions.id, id)).limit(1);
  if (!q) return { ok: false as const, error: "Question not found." };
  const cur = (await avatarSettings()) ?? { on: false, name: "", intro: "" };
  const head = "## Answers to questions";
  const line = `- Q (${q.asker}): ${q.question}\n  A: ${text}`;
  const intro = cur.intro.includes(head) ? `${cur.intro.trimEnd()}\n${line}` : `${cur.intro.trimEnd()}\n\n${head}\n${line}`;
  await write({ ...cur, intro: intro.slice(0, INTRO_MAX), updatedAt: new Date().toISOString() });
  await db.update(waiQuestions).set({ answer: text, answeredAt: new Date() }).where(eq(waiQuestions.id, id));
  return { ok: true as const };
}

export async function dismissQuestion(id: number) {
  await db.update(waiQuestions).set({ dismissedAt: new Date() }).where(eq(waiQuestions.id, id));
}
