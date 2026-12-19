// Creating a store that runs on Growpefy itself (own website, catalog and checkout built in).
import { eq } from "drizzle-orm";
import { db, stores } from "~/db.server";
import { slugify } from "./connect";
import { env } from "./env.server";

const base = () => env.appUrl.replace(/\/+$/, "");

async function uniqueSlug(wanted: string) {
  const root = slugify(wanted) || "store";
  for (let i = 1; i < 200; i++) {
    const slug = i === 1 ? root : `${root.slice(0, 36)}-${i}`;
    const [hit] = await db.select({ id: stores.id }).from(stores).where(eq(stores.slug, slug)).limit(1);
    if (!hit) return slug;
  }
  return `${root.slice(0, 30)}-${Date.now().toString(36)}`;
}

/** Creates a store that runs on Growpefy itself: website preview at /s/<slug>, catalog and checkout built in. */
export async function createOwnStore(input: { ownerId: number; name: string; businessType: import("~/db/schema").BusinessType }) {
  const name = input.name.trim().slice(0, 80);
  if (name.length < 2) throw new Error("Enter your brand name.");
  const slug = await uniqueSlug(name);
  const [created] = await db.insert(stores).values({
    ownerId: input.ownerId, name, slug, platform: "growpefy", shopDomain: `${slug}.store.growpefy`, storefrontUrl: `${base()}/s/${slug}`,
    active: true, storefrontEnabled: true, businessType: input.businessType,
  }).returning({ id: stores.id });
  console.log(`[store] owner=${input.ownerId} created Growpefy Store ${created.id} (${slug}, ${input.businessType})`);
  return created.id;
}
