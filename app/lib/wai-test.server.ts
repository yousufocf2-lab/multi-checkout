// One-off (delete after use): asks Wai two questions for store 8 and logs the answers and timing.
import { eq } from "drizzle-orm";
import { db, stores } from "~/db.server";
import { askStoreAI } from "./ai.server";

let done = false;
export async function runWaiTest() {
  if (done) return; done = true;
  const [s] = await db.select().from(stores).where(eq(stores.id, 8));
  if (!s) return;
  for (const q of ["tumhara naam kya hai?", "aaj aur kal kitne orders aaye? aur last 30 days ka RTO % kya hai?"]) {
    const t = Date.now();
    try { const r = await askStoreAI(s, [], q); console.log(`[wai-test] ${Date.now() - t}ms tools=${r.tools.join(",")} Q: ${q}\nA: ${r.text.slice(0, 1500)}`); }
    catch (e) { console.error(`[wai-test] ${Date.now() - t}ms failed: ${e instanceof Error ? e.message : e}`); }
  }
}
