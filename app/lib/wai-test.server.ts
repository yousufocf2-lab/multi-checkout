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
  for (const q of ["mujhe abhi sare products ki stock dikhao", "payment methods ki settings kya hain? kuch badalna mat", "kal ke NDR orders kaun se hain, phone number ke saath? kuch action mat lena"]) {
    const t = Date.now();
    try { const r = await askStoreAI(s, [], q, opts); console.log(`[wai-test] ${Date.now() - t}ms tools=${r.tools.join(",")} Q: ${q}\nA: ${r.text.slice(0, 900).replace(/\d{10}/g, "xxxxxxxxxx")}`); }
    catch (e) { console.error(`[wai-test] ${Date.now() - t}ms failed: ${e instanceof Error ? e.message : e}`); }
  }
}
