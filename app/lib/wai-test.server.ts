// One-off (delete after use): asks Wai read-only questions for store 8 and logs answers, timing and provider.
import { eq } from "drizzle-orm";
import { db, stores } from "~/db.server";
import { aiProvider, askStoreAI } from "./ai.server";

let done = false;
export async function runWaiTest() {
  if (done) return; done = true;
  const [s] = await db.select().from(stores).where(eq(stores.id, 8));
  if (!s) return;
  console.log(`[wai-test] provider=${aiProvider()}`);
  for (const q of ["tumhara naam kya hai?", "aaj aur kal kitne orders aaye? aur last 30 days ka RTO % kya hai?", "website ka brand colour aur homepage ke sections kya hain? kuch badalna mat, sirf batao"]) {
    const t = Date.now();
    try { const r = await askStoreAI(s, [], q, { design: true }); console.log(`[wai-test] ${Date.now() - t}ms tools=${r.tools.join(",")} Q: ${q}\nA: ${r.text.slice(0, 1200)}`); }
    catch (e) { console.error(`[wai-test] ${Date.now() - t}ms failed: ${e instanceof Error ? e.message : e}`); }
  }
}
