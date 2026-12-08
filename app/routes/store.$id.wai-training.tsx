// Wai training: everything the team taught Wai, for all of the owner's stores.
// Corrections made with "Teach Wai" in the inbox, lessons written here, and lessons Wai picked up from the team's replies
// (a team member's wait in "To approve"; the owner's own are used right away).
import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/node";
import { json } from "@remix-run/node";
import { Form, useFetcher, useLoaderData, useNavigation } from "@remix-run/react";
import { asc, eq } from "drizzle-orm";
import { useState } from "react";
import { PageHeader } from "~/components/ui";
import { db, stores } from "~/db.server";
import { can, requireStore, requireViewer } from "~/lib/auth.server";
import { storePath } from "~/lib/store-code";
import { addLesson, deleteLesson, listLessons, updateLesson } from "~/lib/wai-lessons.server";

export async function loader({ request, params }: LoaderFunctionArgs) {
  const viewer = await requireViewer(request);
  const store = await requireStore(viewer, params.id);
  if (!can(viewer, "settings")) throw new Response("Only a manager can see this", { status: 403 });
  const [rows, owned] = store.ownerId
    ? await Promise.all([listLessons(store.ownerId), db.select({ id: stores.id, name: stores.name }).from(stores).where(eq(stores.ownerId, store.ownerId)).orderBy(asc(stores.id))])
    : [[], []];
  return json({
    store: { id: store.id, name: store.name }, stores: owned, inbox: storePath(params.id, "inbox"),
    lessons: rows.map((l) => ({ id: l.id, question: l.question, wrong: l.wrong, answer: l.answer, source: l.source, status: l.status, by: l.createdBy ?? "", storeIds: l.storeIds, at: l.createdAt.toISOString() })),
  });
}

export async function action({ request, params }: ActionFunctionArgs) {
  const viewer = await requireViewer(request);
  const store = await requireStore(viewer, params.id);
  if (!can(viewer, "settings") || !store.ownerId) return json({ ok: false, error: "Only a manager can do this" }, { status: 403 });
  const fd = await request.formData();
  const intent = String(fd.get("intent"));
  const id = Number(fd.get("id"));
  const by = viewer.role === "admin" ? (viewer.staff?.name ?? "Growpefy") : (viewer.member?.name ?? viewer.name);
  const scope = (v: FormDataEntryValue | null) => (String(v ?? "all") === "all" ? null : [Number(v)].filter((n) => n > 0));
  if (intent === "add") {
    const r = await addLesson(store.ownerId, { storeIds: scope(fd.get("scope")), question: String(fd.get("question") ?? ""), answer: String(fd.get("answer") ?? ""), source: "manual", by });
    return json("error" in r ? { ok: false, error: r.error } : { ok: true });
  }
  if (intent === "save") await updateLesson(store.ownerId, id, { question: String(fd.get("question") ?? ""), answer: String(fd.get("answer") ?? ""), storeIds: scope(fd.get("scope")) });
  if (intent === "approve" || intent === "on") await updateLesson(store.ownerId, id, { status: "active" });
  if (intent === "off") await updateLesson(store.ownerId, id, { status: "off" });
  if (intent === "delete") await deleteLesson(store.ownerId, id);
  return json({ ok: true });
}

type D = ReturnType<typeof useLoaderData<typeof loader>>;
type Lesson = D["lessons"][number];
const SOURCE: Record<string, string> = { correction: "Correction in the inbox", manual: "Written here", team: "Learnt from a team reply" };
const TABS = [["pending", "To approve"], ["active", "Wai follows"], ["off", "Turned off"]] as const;

export default function WaiTraining() {
  const d = useLoaderData<typeof loader>();
  const pending = d.lessons.filter((l) => l.status === "pending").length;
  const [tab, setTab] = useState<(typeof TABS)[number][0]>(pending ? "pending" : "active");
  const list = d.lessons.filter((l) => l.status === tab);
  return (
    <div className="mx-auto max-w-3xl">
      <PageHeader title="Wai training" back={d.inbox}
        description="What Wai has been taught. It follows these in every chat from its next reply. Teach it from any Wai reply in the inbox (✏️ Teach Wai), write a lesson here, or let it learn from your team's replies." />
      <AddLesson stores={d.stores} />
      <div className="mt-5 flex gap-1 border-b border-rule">
        {TABS.map(([k, label]) => {
          const n = d.lessons.filter((l) => l.status === k).length;
          return (
            <button key={k} type="button" onClick={() => setTab(k)}
              className={`-mb-px border-b-2 px-3 py-2 text-[13px] font-medium ${tab === k ? "border-pine text-ink" : "border-transparent text-ink-soft hover:text-ink"}`}>
              {label} <span className={`ml-1 rounded-full px-1.5 text-[11px] ${k === "pending" && n ? "bg-amber-100 text-amber-800" : "bg-paper text-ink-faint"}`}>{n}</span>
            </button>
          );
        })}
      </div>
      <div className="mt-3 space-y-3">
        {!list.length && <p className="rounded-xl bg-paper px-4 py-6 text-center text-[13px] text-ink-soft">{tab === "pending" ? "Nothing to approve. When a team member answers a customer in the inbox, Wai turns it into a lesson and it waits here." : tab === "active" ? "Nothing taught yet." : "Nothing turned off."}</p>}
        {list.map((l) => <LessonCard key={l.id} l={l} stores={d.stores} />)}
      </div>
    </div>
  );
}

function ScopeSelect({ stores, value }: { stores: D["stores"]; value: number[] | null }) {
  return (
    <select name="scope" defaultValue={value?.length ? String(value[0]) : "all"} className="input h-8 py-0 text-[12.5px]">
      <option value="all">All my stores</option>
      {stores.map((s) => <option key={s.id} value={s.id}>Only {s.name}</option>)}
    </select>
  );
}

function AddLesson({ stores }: { stores: D["stores"] }) {
  const nav = useNavigation();
  const [open, setOpen] = useState(false);
  if (!open) return <button type="button" onClick={() => setOpen(true)} className="btn-primary h-9 px-4 text-[13px]">+ Teach Wai something new</button>;
  return (
    <Form method="post" className="panel space-y-3 p-4" onSubmit={() => setTimeout(() => setOpen(false), 50)}>
      <input type="hidden" name="intent" value="add" />
      <label className="block"><span className="label">When a customer asks (optional)</span>
        <textarea name="question" rows={2} placeholder="e.g. Watch check karne ke baad payment kar sakta hu?" className="input mt-1 w-full py-1.5 text-[13px]" /></label>
      <label className="block"><span className="label">Wai should say / do</span>
        <textarea name="answer" required rows={4} placeholder="Write it your way: Wai puts it in its own words for each customer." className="input mt-1 w-full py-1.5 text-[13px]" /></label>
      <div className="flex flex-wrap items-center gap-2">
        <ScopeSelect stores={stores} value={null} />
        <span className="flex-1" />
        <button type="button" onClick={() => setOpen(false)} className="btn-secondary h-9 px-3 text-[13px]">Cancel</button>
        <button type="submit" disabled={nav.state !== "idle"} className="btn-primary h-9 px-4 text-[13px]">Teach</button>
      </div>
    </Form>
  );
}

function LessonCard({ l, stores }: { l: Lesson; stores: D["stores"] }) {
  const f = useFetcher();
  const [edit, setEdit] = useState(false);
  const act = (intent: string) => f.submit({ intent, id: String(l.id) }, { method: "post" });
  const where = l.storeIds?.length ? stores.filter((s) => l.storeIds!.includes(s.id)).map((s) => s.name).join(", ") || "One store" : "All stores";
  return (
    <div className={`panel p-4 text-[13px] ${f.state !== "idle" ? "opacity-60" : ""}`}>
      <p className="mb-2 flex flex-wrap items-center gap-x-2 text-[11.5px] text-ink-faint">
        <span>{SOURCE[l.source] ?? l.source}{l.by ? ` · ${l.by}` : ""}</span>·<span>{new Date(l.at).toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "Asia/Kolkata" })}</span>·<span>{where}</span>
      </p>
      {edit ? (
        <f.Form method="post" className="space-y-2" onSubmit={() => setTimeout(() => setEdit(false), 50)}>
          <input type="hidden" name="intent" value="save" /><input type="hidden" name="id" value={l.id} />
          <textarea name="question" defaultValue={l.question} rows={2} className="input w-full py-1.5 text-[13px]" placeholder="When a customer asks…" />
          <textarea name="answer" defaultValue={l.answer} rows={5} required className="input w-full py-1.5 text-[13px]" />
          <div className="flex items-center gap-2"><ScopeSelect stores={stores} value={l.storeIds} /><span className="flex-1" />
            <button type="button" onClick={() => setEdit(false)} className="btn-secondary h-8 px-3 text-[12.5px]">Cancel</button>
            <button type="submit" className="btn-primary h-8 px-3 text-[12.5px]">Save</button></div>
        </f.Form>
      ) : (
        <>
          {l.question && <p className="mb-1.5"><span className="font-semibold">Customer:</span> {l.question}</p>}
          {l.wrong && <p className="mb-1.5 rounded-lg bg-red-50 px-2.5 py-1.5 text-[12.5px] text-[#8e1f0b]"><span className="font-semibold">Wai said:</span> {l.wrong}</p>}
          <p className="whitespace-pre-wrap rounded-lg bg-emerald-50 px-2.5 py-1.5 text-emerald-950"><span className="font-semibold">Wai should:</span> {l.answer}</p>
        </>
      )}
      {!edit && (
        <div className="mt-3 flex flex-wrap gap-2">
          {l.status === "pending" && <button type="button" onClick={() => act("approve")} className="btn-primary h-8 px-3 text-[12.5px]">Approve</button>}
          <button type="button" onClick={() => setEdit(true)} className="btn-secondary h-8 px-3 text-[12.5px]">Edit</button>
          {l.status === "active" && <button type="button" onClick={() => act("off")} className="btn-secondary h-8 px-3 text-[12.5px]">Turn off</button>}
          {l.status === "off" && <button type="button" onClick={() => act("on")} className="btn-secondary h-8 px-3 text-[12.5px]">Turn on</button>}
          <button type="button" onClick={() => { if (confirm("Delete this lesson?")) act("delete"); }} className="h-8 px-2 text-[12.5px] text-ink-faint hover:text-bad">Delete</button>
        </div>
      )}
    </div>
  );
}

