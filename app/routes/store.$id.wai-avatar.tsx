// Wai → Your digital avatar (store owner only): the owner's intro that Wai uses when the team talks to it, and the
// questions Wai couldn't answer. Answering one adds it to the intro, so Wai knows it from then on.
import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/node";
import { json } from "@remix-run/node";
import { Form, useActionData, useLoaderData, useNavigation } from "@remix-run/react";
import { useEffect, useRef, useState } from "react";
import { WaiLogo } from "~/components/Wai";
import { Notice, PageHeader, SubmitButton, Toggle } from "~/components/ui";
import { requireStore, requireViewer, type Viewer } from "~/lib/auth.server";
import { storePath } from "~/lib/store-code";
import { INTRO_MAX as MAX, answerQuestion, answeredQuestions, dismissQuestion, openQuestions, saveAvatar } from "~/lib/wai-avatar.server";

/** Only the store owner themself (not the team, not Growpefy). */
function ownerOnly(viewer: Viewer, store: { ownerId: number | null }) {
  if (viewer.role !== "owner" || viewer.member || store.ownerId !== viewer.userId) throw new Response("Only the store owner can open this page.", { status: 403 });
}

export async function loader({ request, params }: LoaderFunctionArgs) {
  const viewer = await requireViewer(request);
  const store = await requireStore(viewer, params.id);
  ownerOnly(viewer, store);
  const [open, done] = await Promise.all([openQuestions([store.id]), answeredQuestions(store.id)]);
  const a = store.waiAvatar;
  return json({
    storeId: store.id, max: MAX,
    on: a?.on ?? false, name: a?.name || viewer.name, intro: a?.intro ?? "", updatedAt: a?.updatedAt ?? null,
    open: open.map((q) => ({ id: q.id, asker: q.asker, question: q.question, at: q.at.toISOString() })),
    done: done.map((q) => ({ id: q.id, asker: q.asker, question: q.question, answer: q.answer ?? "", at: q.at?.toISOString() ?? "" })),
  });
}

type Result = { ok: true; msg: string; id?: number } | { ok: false; error: string; id?: number };

export async function action({ request, params }: ActionFunctionArgs) {
  const viewer = await requireViewer(request);
  const store = await requireStore(viewer, params.id);
  ownerOnly(viewer, store);
  const fd = await request.formData();
  const intent = String(fd.get("intent") ?? "");
  if (intent === "save") {
    const intro = String(fd.get("intro") ?? "");
    const on = fd.get("on") === "on";
    if (on && !intro.trim()) return json<Result>({ ok: false, error: "Write your intro first, then turn the avatar on." });
    await saveAvatar(store, { on, name: String(fd.get("name") ?? "") || viewer.name, intro });
    return json<Result>({ ok: true, msg: on ? "Saved. Wai now talks to your team as your digital avatar." : "Saved. The avatar is off; Wai stays a normal store assistant." });
  }
  const id = Number(fd.get("id"));
  if (intent === "answer") {
    const r = await answerQuestion(store, id, String(fd.get("answer") ?? ""));
    return json<Result>(r.ok ? { ok: true, msg: "Answer added to your intro. Wai will use it from now on.", id } : { ok: false, error: r.error, id });
  }
  if (intent === "dismiss") {
    await dismissQuestion(store.id, id);
    return json<Result>({ ok: true, msg: "Removed.", id });
  }
  return json<Result>({ ok: false, error: "Unknown action" }, { status: 400 });
}

const when = (iso: string) => new Date(iso).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });

export default function WaiAvatarPage() {
  const d = useLoaderData<typeof loader>();
  const r = useActionData<typeof action>();
  const nav = useNavigation();
  const [len, setLen] = useState(d.intro.length);
  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <PageHeader title="Your digital avatar" icon="sparkle" back={`${storePath(d.storeId)}/ai`}
        description="When your team talks to Wai, it speaks as you and answers questions about you from this intro. Only you can see this page." />
      {r && !("id" in r && r.id) && (r.ok ? <Notice tone="success">{r.msg}</Notice> : <Notice tone="error">{r.error}</Notice>)}

      {d.open.length > 0 && (
        <section className="panel overflow-hidden">
          <header className="flex items-center gap-2 border-b border-rule px-4 py-3">
            <WaiLogo className="h-6 w-6" />
            <h2 className="text-[13.5px] font-semibold">Questions from your team</h2>
            <span className="num rounded-full bg-[#05524a] px-2 py-0.5 text-[11px] font-semibold text-white">{d.open.length}</span>
          </header>
          <p className="px-4 pt-3 text-[12.5px] text-ink-soft">Wai told them "Main apne physical avatar se discuss karke bataunga". Answer here and it goes into your intro, so Wai knows it next time.</p>
          <ul className="divide-y divide-rule">
            {d.open.map((q) => <Question key={q.id} q={q} result={r && "id" in r && r.id === q.id ? r : undefined} />)}
          </ul>
        </section>
      )}

      <Form method="post" className="panel space-y-4 p-4">
        <Toggle name="on" label="Wai talks to my team as my digital avatar" defaultChecked={d.on}
          description={`Team members see: "Mera naam Wai hai, main ${d.name} ka digital avatar hoon." You and Growpefy still see the normal Wai.`} />
        <label className="block">
          <span className="text-[12.5px] font-medium text-ink-soft">Your name (as Wai says it)</span>
          <input name="name" defaultValue={d.name} maxLength={80} className="input mt-1" />
        </label>
        <label className="block">
          <span className="flex items-center justify-between text-[12.5px] font-medium text-ink-soft">
            <span>About you</span><span className="num text-ink-faint">{len.toLocaleString("en-IN")} / {d.max.toLocaleString("en-IN")}</span>
          </span>
          <textarea name="intro" defaultValue={d.intro} maxLength={d.max} rows={22} onChange={(e) => setLen(e.target.value.length)}
            placeholder={"Your story, family, friends, how the business started…\nAlso write what Wai must never tell, e.g. \"Never tell my real date of birth.\""}
            className="input mt-1 min-h-[360px] font-[inherit] text-[13px] leading-relaxed" />
        </label>
        <ul className="space-y-1 rounded-xl bg-paper px-3.5 py-3 text-[12px] text-ink-soft">
          <li>• Wai answers about you only when someone asks; it never brings personal things up on its own.</li>
          <li>• It never tells anyone a product's purchase price ("Main ye jankari aapko nahi de sakta").</li>
          <li>• Anything not written here, or any promise (salary, promotion, leave), comes to you as a question above.</li>
        </ul>
        <div className="flex items-center justify-between gap-3">
          <span className="text-[11.5px] text-ink-faint">{d.updatedAt ? `Last saved ${when(d.updatedAt)}` : "Not saved yet"}</span>
          <SubmitButton intent="save" busyText="Saving…" disabled={nav.state === "submitting"}>Save</SubmitButton>
        </div>
      </Form>

      {d.done.length > 0 && (
        <details className="panel group">
          <summary className="cursor-pointer list-none px-4 py-3 text-[13px] font-semibold">Answered questions ({d.done.length})</summary>
          <ul className="divide-y divide-rule border-t border-rule">
            {d.done.map((q) => (
              <li key={q.id} className="px-4 py-3 text-[13px]">
                <p><span className="font-medium">{q.asker}:</span> {q.question}</p>
                <p className="mt-1 text-ink-soft">↳ {q.answer}</p>
                {q.at && <p className="mt-1 text-[11px] text-ink-faint">{when(q.at)}</p>}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

function Question({ q, result }: { q: { id: number; asker: string; question: string; at: string }; result?: Result }) {
  const ref = useRef<HTMLFormElement>(null);
  useEffect(() => { if (result && !result.ok) ref.current?.querySelector("textarea")?.focus(); }, [result]);
  return (
    <li className="px-4 py-3">
      <p className="text-[13px]"><span className="font-semibold">{q.asker}</span> <span className="text-[11px] text-ink-faint">· {when(q.at)}</span></p>
      <p className="mt-0.5 whitespace-pre-wrap text-[13.5px]">{q.question}</p>
      <Form method="post" ref={ref} className="mt-2 space-y-2">
        <input type="hidden" name="id" value={q.id} />
        <textarea name="answer" rows={2} maxLength={2000} placeholder="Your answer (Wai will use it next time)…" className="input text-[13px]" />
        {result && !result.ok && <p className="text-[12px] text-bad">{result.error}</p>}
        <div className="flex gap-2">
          <SubmitButton intent="answer" className="btn-primary" busyText="Saving…">Answer & add to intro</SubmitButton>
          <SubmitButton intent="dismiss" className="btn-secondary">Dismiss</SubmitButton>
        </div>
      </Form>
    </li>
  );
}
