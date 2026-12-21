// Super admin: CA logins with any stores, from any owner (Zavli, Fusion Prime, A One Market…). Accounts view only:
// sales, delivered, RTO, P&L, shipments, wallet, bills and stock purchases with their bills. They change nothing.
import type { ActionFunctionArgs, LoaderFunctionArgs, MetaFunction } from "@remix-run/node";
import { json } from "@remix-run/node";
import { Form, useActionData, useLoaderData, useNavigation } from "@remix-run/react";
import { and, asc, eq, sql } from "drizzle-orm";
import { useState } from "react";
import { Notice, PageHeader, PasswordInput, SubmitButton } from "~/components/ui";
import { db, stores, teamMembers, users } from "~/db.server";
import { hashPassword, loginTaken, requireSuperAdmin, teamLogin } from "~/lib/auth.server";

export const meta: MetaFunction = () => [{ title: "CA logins · Growpefy" }];

export async function loader({ request }: LoaderFunctionArgs) {
  await requireSuperAdmin(request);
  const [list, others, all, owners] = await Promise.all([
    db.select().from(teamMembers).where(eq(teamMembers.anyOwner, true)).orderBy(asc(teamMembers.name)),
    db.select().from(teamMembers).where(and(eq(teamMembers.scope, "owner"), eq(teamMembers.anyOwner, false), sql`${teamMembers.perms} @> '["finance"]'::jsonb`)),
    db.select({ id: stores.id, name: stores.name, ownerId: stores.ownerId, active: stores.active }).from(stores).orderBy(asc(stores.name)),
    db.select({ id: users.id, name: users.name }).from(users),
  ]);
  const ownerName = new Map(owners.map((o) => [o.id, o.name]));
  return json({
    cas: list.map((m) => ({ id: m.id, name: m.name, login: m.login.includes("@") ? m.login : `+91 ${m.login}`, active: m.active, storeIds: m.storeIds ?? [], lastLogin: m.lastLoginAt?.toISOString() ?? null })),
    others: others.map((m) => ({ id: m.id, name: m.name, login: m.login.includes("@") ? m.login : `+91 ${m.login}`, owner: m.ownerId ? ownerName.get(m.ownerId) ?? "" : "" })),
    stores: all.map((s) => ({ id: s.id, name: s.name, owner: s.ownerId ? ownerName.get(s.ownerId) ?? "" : "", active: s.active })),
  });
}

type Res = { ok?: string; error?: string; created?: { login: string; password: string } };

export async function action({ request }: ActionFunctionArgs) {
  await requireSuperAdmin(request);
  const fd = await request.formData();
  const intent = String(fd.get("intent") ?? "");
  const ids = fd.getAll("store").map(Number).filter((n) => Number.isInteger(n) && n > 0);
  const valid = ids.length ? (await db.select({ id: stores.id, ownerId: stores.ownerId }).from(stores)).filter((s) => ids.includes(s.id)) : [];
  if (intent === "create") {
    const name = String(fd.get("name") ?? "").trim();
    const key = teamLogin(String(fd.get("login") ?? ""));
    const password = String(fd.get("password") ?? "");
    if (name.length < 2) return json<Res>({ error: "Enter the CA's name." }, { status: 400 });
    if (!key) return json<Res>({ error: "Enter a valid email or 10-digit mobile number." }, { status: 400 });
    if (await loginTaken(key)) return json<Res>({ error: "This email or number already has a Growpefy login." }, { status: 400 });
    if (password.length < 8) return json<Res>({ error: "Use a password of at least 8 characters." }, { status: 400 });
    if (!valid.length) return json<Res>({ error: "Pick at least one store." }, { status: 400 });
    await db.insert(teamMembers).values({
      scope: "owner", ownerId: valid[0].ownerId, name, login: key, passwordHash: await hashPassword(password),
      role: "ca", perms: ["finance"], storeIds: valid.map((s) => s.id), anyOwner: true, createdBy: "Super admin",
    });
    return json<Res>({ ok: `${name} can now log in.`, created: { login: key.includes("@") ? key : `+91 ${key}`, password } });
  }
  const id = Number(fd.get("id"));
  if (intent === "adopt") {
    // A CA already in one owner's team: give them stores of other owners too (same login and password)
    const [o] = await db.select().from(teamMembers).where(and(eq(teamMembers.id, id), eq(teamMembers.anyOwner, false))).limit(1);
    if (!o?.ownerId) return json<Res>({ error: "Login not found." }, { status: 404 });
    const own = o.storeIds?.length ? o.storeIds : (await db.select({ id: stores.id }).from(stores).where(eq(stores.ownerId, o.ownerId))).map((x) => x.id);
    await db.update(teamMembers).set({ anyOwner: true, perms: ["finance"], role: "ca", storeIds: own }).where(eq(teamMembers.id, o.id));
    return json<Res>({ ok: `${o.name} is now a CA login here. Pick their stores below.` });
  }
  const [m] = await db.select().from(teamMembers).where(and(eq(teamMembers.id, id), eq(teamMembers.anyOwner, true))).limit(1);
  if (!m) return json<Res>({ error: "CA login not found." }, { status: 404 });
  if (intent === "stores") {
    if (!valid.length) return json<Res>({ error: "Pick at least one store." }, { status: 400 });
    await db.update(teamMembers).set({ storeIds: valid.map((s) => s.id), ownerId: valid[0].ownerId }).where(eq(teamMembers.id, m.id));
    return json<Res>({ ok: `${m.name}'s stores saved.` });
  }
  if (intent === "toggle") {
    await db.update(teamMembers).set({ active: !m.active }).where(eq(teamMembers.id, m.id));
    return json<Res>({ ok: m.active ? `${m.name} can't log in any more.` : `${m.name} can log in again.` });
  }
  if (intent === "password") {
    const password = String(fd.get("password") ?? "");
    if (password.length < 8) return json<Res>({ error: "Use a password of at least 8 characters." }, { status: 400 });
    await db.update(teamMembers).set({ passwordHash: await hashPassword(password) }).where(eq(teamMembers.id, m.id));
    return json<Res>({ ok: `New password set for ${m.name}.`, created: { login: m.login.includes("@") ? m.login : `+91 ${m.login}`, password } });
  }
  if (intent === "delete") {
    await db.delete(teamMembers).where(eq(teamMembers.id, m.id));
    return json<Res>({ ok: `${m.name}'s login removed.` });
  }
  return json<Res>({ error: "Unknown action." }, { status: 400 });
}

type D = ReturnType<typeof useLoaderData<typeof loader>>;

function StorePicker({ d, picked }: { d: D; picked: number[] }) {
  const [on, setOn] = useState(new Set(picked));
  const flip = (id: number) => setOn((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
  return (
    <div className="grid gap-1.5 sm:grid-cols-2">
      {d.stores.map((s) => (
        <label key={s.id} className={`flex cursor-pointer items-center gap-2 rounded-lg px-3 py-2 text-[13px] transition ${on.has(s.id) ? "bg-pine-tint/60 shadow-[inset_0_0_0_1.5px_#0B5D4B]" : "shadow-[inset_0_0_0_1px_#e3e3e3] hover:bg-black/[.02]"}`}>
          <input type="checkbox" name="store" value={s.id} checked={on.has(s.id)} onChange={() => flip(s.id)} className="h-4 w-4 accent-[#0B5D4B]" />
          <span className="min-w-0"><b className="font-semibold">{s.name}</b> <span className="text-ink-faint">#{s.id}</span>{!s.active && <span className="text-ink-faint"> · off</span>}
            {s.owner && <span className="block truncate text-[11.5px] text-ink-faint">{s.owner}</span>}</span>
        </label>
      ))}
    </div>
  );
}

export default function CaLogins() {
  const d = useLoaderData<typeof loader>();
  const a = useActionData<Res>();
  const busy = useNavigation().state !== "idle";
  const [edit, setEdit] = useState<number | null>(null);
  const [adding, setAdding] = useState(d.cas.length === 0);
  const name = (id: number) => d.stores.find((s) => s.id === id)?.name ?? `#${id}`;
  return (
    <div className="mx-auto max-w-4xl space-y-5">
      <PageHeader title="CA logins" description="Give your CA any stores, from any account. They see sales, delivered, RTO, P&L, shipments, wallet, bills and stock purchases with the supplier bills, and can download them. They can't change anything." />
      {a?.error && <Notice tone="error">{a.error}</Notice>}
      {a?.ok && <Notice tone="success">{a.ok}{a.created && <> Login: <b>{a.created.login}</b> · Password: <b>{a.created.password}</b> (share it with them, it isn't shown again)</>}</Notice>}

      <div className="panel divide-y divide-rule">
        {d.cas.length === 0 && <p className="p-4 text-[13px] text-ink-soft">No CA login yet.</p>}
        {d.cas.map((c) => (
          <div key={c.id} className="p-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <p className="text-[14px] font-semibold">{c.name}{!c.active && <span className="ml-2 rounded-full bg-[#f2f4f7] px-2 py-0.5 text-[11px] font-semibold text-ink-soft">Login off</span>}</p>
                <p className="text-[12.5px] text-ink-soft">{c.login}{c.lastLogin ? ` · last login ${new Date(c.lastLogin).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" })}` : " · never logged in"}</p>
                <p className="mt-1 text-[12.5px]">{c.storeIds.map(name).join(" · ")}</p>
              </div>
              <div className="flex flex-wrap gap-2">
                <button type="button" onClick={() => setEdit(edit === c.id ? null : c.id)} className="btn h-8 text-[12.5px]">{edit === c.id ? "Close" : "Stores & password"}</button>
                <Form method="post"><input type="hidden" name="intent" value="toggle" /><input type="hidden" name="id" value={c.id} /><button disabled={busy} className="btn h-8 text-[12.5px]">{c.active ? "Turn login off" : "Turn login on"}</button></Form>
              </div>
            </div>
            {edit === c.id && (
              <div className="mt-3 space-y-3 rounded-xl bg-[#f6f6f7] p-3.5">
                <Form method="post" className="space-y-3">
                  <input type="hidden" name="intent" value="stores" /><input type="hidden" name="id" value={c.id} />
                  <p className="text-[12.5px] font-semibold">Stores this CA can see</p>
                  <StorePicker d={d} picked={c.storeIds} />
                  <SubmitButton intent="stores" className="btn-primary btn h-8" busyText="Saving">Save stores</SubmitButton>
                </Form>
                <Form method="post" className="flex flex-wrap items-end gap-2">
                  <input type="hidden" name="intent" value="password" /><input type="hidden" name="id" value={c.id} />
                  <label className="text-[12.5px] font-semibold">New password<PasswordInput name="password" minLength={8} className="input mt-1 h-9 w-56" /></label>
                  <SubmitButton intent="password" className="btn h-9" busyText="Saving">Set password</SubmitButton>
                </Form>
                <Form method="post" onSubmit={(e) => { if (!window.confirm(`Remove ${c.name}'s login?`)) e.preventDefault(); }}>
                  <input type="hidden" name="intent" value="delete" /><input type="hidden" name="id" value={c.id} />
                  <button disabled={busy} className="text-[12.5px] font-semibold text-[#b42318]">Remove this login</button>
                </Form>
              </div>
            )}
          </div>
        ))}
      </div>

      {d.others.length > 0 && (
        <div className="panel p-4">
          <h2 className="text-[14px] font-bold">CA logins inside a store team</h2>
          <p className="text-[12.5px] text-ink-soft">They see only that account's stores. Move them here to give them stores of other accounts too (same login and password).</p>
          <ul className="mt-2 divide-y divide-rule">
            {d.others.map((o) => (
              <li key={o.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-[13px]">
                <span><b className="font-semibold">{o.name}</b> · {o.login}{o.owner && <span className="text-ink-faint"> · team of {o.owner}</span>}</span>
                <Form method="post"><input type="hidden" name="intent" value="adopt" /><input type="hidden" name="id" value={o.id} /><button disabled={busy} className="btn h-8 text-[12.5px]">Give stores of other accounts</button></Form>
              </li>
            ))}
          </ul>
        </div>
      )}

      {adding ? (
        <Form method="post" className="panel space-y-3 p-4" key={a?.created ? "done" : "new"}>
          <input type="hidden" name="intent" value="create" />
          <h2 className="text-[15px] font-bold">New CA login</h2>
          <div className="grid gap-3 sm:grid-cols-3">
            <label className="text-[12.5px] font-semibold">Name<input name="name" required className="input mt-1 h-9 w-full" placeholder="CA's name" /></label>
            <label className="text-[12.5px] font-semibold">Email or mobile<input name="login" required className="input mt-1 h-9 w-full" placeholder="ca@example.com" /></label>
            <label className="text-[12.5px] font-semibold">Password<PasswordInput name="password" minLength={8} required className="input mt-1 h-9 w-full" /></label>
          </div>
          <p className="text-[12.5px] font-semibold">Stores</p>
          <StorePicker d={d} picked={[]} />
          <SubmitButton intent="create" className="btn-primary btn h-9" busyText="Adding">Add CA login</SubmitButton>
        </Form>
      ) : (
        <button type="button" onClick={() => setAdding(true)} className="btn-primary btn h-9">+ New CA login</button>
      )}
    </div>
  );
}
