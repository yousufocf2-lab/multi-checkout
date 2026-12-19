import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/node";
import { json, redirect } from "@remix-run/node";
import { Link, useActionData, useLoaderData } from "@remix-run/react";
import { eq } from "drizzle-orm";
import { StoreSettingsForm } from "~/components/StoreSettingsForm";
import { Notice, PageHeader } from "~/components/ui";
import { db, stores, users } from "~/db.server";
import { requireViewer } from "~/lib/auth.server";
import { slugify } from "~/lib/connect";
import { parseStoreForm } from "~/lib/store-form.server";
import { storePath } from "~/lib/store-code";

/** Only Growpefy's team connects a WooCommerce store (kept for existing clients). Plain boolean on purpose: no type narrowing. */
const teamOnly = (role: string): boolean => role === "admin";

export async function loader({ request }: LoaderFunctionArgs) {
  const viewer = await requireViewer(request);
  const isAdmin = viewer.role === "admin";
  if (!teamOnly(viewer.role)) throw redirect("/dashboard/stores");
  if (viewer.role !== "owner") return json({ suggestions: [], brand: "", isAdmin });
  const [u] = await db.select({ signup: users.signup, name: users.name }).from(users).where(eq(users.id, viewer.userId)).limit(1);
  const mine = await db.select({ url: stores.storefrontUrl }).from(stores).where(eq(stores.ownerId, viewer.userId));
  const host = (x: string) => x.replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "").toLowerCase();
  const used = new Set(mine.map((m) => host(m.url)));
  const suggestions = (u?.signup?.websites ?? []).filter((w) => w.platform !== "shopify" && !used.has(host(w.url))).map((w) => ({ url: w.url, platform: w.platform }));
  return json({ suggestions, brand: mine.length ? "" : u?.name ?? "", isAdmin });
}

export async function action({ request }: ActionFunctionArgs) {
  const viewer = await requireViewer(request);
  if (!teamOnly(viewer.role)) throw redirect("/dashboard/stores");
  const fd = await request.formData();
  fd.set("platform", "woocommerce");
  const { data, errors } = parseStoreForm(fd);
  if (!errors.slug) {
    const [d] = await db.select({ id: stores.id }).from(stores).where(eq(stores.slug, data.slug)).limit(1);
    if (d) errors.slug = "This store ID is taken. Try another.";
  }
  if (Object.keys(errors).length) return json({ errors }, { status: 400 });
  const [created] = await db
    .insert(stores)
    .values({ ...data, active: true, ownerId: viewer.role === "owner" ? viewer.userId : null })
    .returning({ id: stores.id });
  return redirect(`${storePath(created.id)}/install?created=1`);
}

export default function NewStore() {
  const data = useActionData<typeof action>();
  const { suggestions, brand, isAdmin } = useLoaderData<typeof loader>();
  const errors = (data?.errors ?? {}) as Record<string, string>;
  const values = { storefrontUrl: suggestions[0]?.url, name: brand || undefined, platform: "woocommerce" as const, slug: brand ? slugify(brand) : undefined };

  return (
    <div className="max-w-3xl">
      <Link to="/dashboard/stores" className="text-sm text-ink-soft hover:text-ink">Stores</Link>
      <PageHeader title="Connect a WooCommerce store" description="Install the Growpefy plugin on WordPress. The Checkout page then opens Growpefy." />
      {Object.keys(errors).length > 0 && <div className="mb-5"><Notice tone="error">Fix the highlighted fields to continue.</Notice></div>}
      <StoreSettingsForm values={values} errors={errors} submitLabel="Save and continue" isNew lockPlatform isAdmin={isAdmin} siteSuggestions={suggestions} />
    </div>
  );
}
