// One-off (delete after use): read-only Wai questions for store 8.
import { eq } from "drizzle-orm";
import { db, stores } from "~/db.server";
import { askStoreAI } from "./ai.server";

let done = false;
export async function runWaiTest() {
  if (done) return; done = true;
  const [s] = await db.select().from(stores).where(eq(stores.id, 8));
  if (!s) return;
  const opts = { design: true, products: true, offers: true, orders: true, ndr: true, settings: true, by: "test", nav: {} };
  for (const q of ["remmitance kitna hai ab tak", "aaj ke abandoned checkouts kitne hain", "last 7 days ke meta ads ka spend aur ROAS", "wallet me kitna balance hai", "abhi website par kitne log hain"]) {
    const t = Date.now();
    try { const r = await askStoreAI(s, [], q, opts); console.log(`[wai-test] ${Date.now() - t}ms tools=${r.tools.join(",")} Q: ${q} || A: ${r.text.slice(0, 500).replace(/\d{9,}/g, "x").replace(/\n/g, " / ")}`); }
    catch (e) { console.error(`[wai-test] ${Date.now() - t}ms failed: ${e instanceof Error ? e.message : e}`); }
  }
}
