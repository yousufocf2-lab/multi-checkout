// Product page → "WhatsApp photos & videos": one slot per type (packing video, demo, SIM tutorial, photos…) plus custom
// items with a name and "when to send". Wai sends the matching file when a customer asks on WhatsApp.
import { useRef, useState } from "react";
import { WA_PHOTO_MAX, WA_SLOTS, WA_VIDEO_MAX, type WaMediaItem, type WaMediaKind } from "~/lib/wa-media";

function send(url: string, file: File, onPct: (n: number) => void) {
  return new Promise<string>((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open("POST", url);
    x.setRequestHeader("Content-Type", file.type);
    if (file.name) x.setRequestHeader("X-File-Name", encodeURIComponent(file.name));
    x.upload.onprogress = (e) => e.lengthComputable && onPct(Math.round((e.loaded / e.total) * 100));
    x.onload = () => {
      let d: { url?: string; error?: string } = {};
      try { d = JSON.parse(x.responseText); } catch { /* not json */ }
      if (x.status < 300 && d.url) resolve(d.url);
      else reject(new Error(d.error ?? `Upload failed (${x.status})`));
    };
    x.onerror = () => reject(new Error("No internet. Please try again."));
    x.send(file);
  });
}

const check = (kind: WaMediaKind, f: File) => {
  if (kind === "video" && !/^video\/(mp4|quicktime)$/.test(f.type)) return "Videos must be MP4 (WhatsApp plays MP4).";
  if (kind === "photo" && !/^image\/(jpeg|png)$/.test(f.type)) return "Photos must be JPG or PNG (WhatsApp doesn't send WebP photos).";
  if (kind === "video" && f.size > WA_VIDEO_MAX) return "Video is over 16 MB, WhatsApp's limit. Keep it 30–60 seconds or compress it.";
  if (kind === "photo" && f.size > WA_PHOTO_MAX) return "Photo is over 5 MB, WhatsApp's limit.";
  return null;
};

export function WaMediaPanel({ initial, uploadUrl, onDirty }: { initial: WaMediaItem[]; uploadUrl: string; onDirty: () => void }) {
  const [list, setList] = useState<WaMediaItem[]>(initial);
  const [busy, setBusy] = useState<{ key: string; pct: number } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [custom, setCustom] = useState<{ kind: WaMediaKind; label: string; when: string }>({ kind: "video", label: "", when: "" });
  const pick = useRef<HTMLInputElement>(null);
  const target = useRef<{ slot: string; kind: WaMediaKind; label?: string; when?: string; index?: number } | null>(null);
  const change = (next: WaMediaItem[]) => { setList(next); onDirty(); };

  const open = (t: NonNullable<typeof target.current>) => {
    setErr(null);
    target.current = t;
    if (pick.current) { pick.current.accept = t.kind === "video" ? "video/mp4,video/quicktime" : "image/jpeg,image/png"; pick.current.click(); }
  };
  const onFile = async (f: File) => {
    const t = target.current;
    if (!t) return;
    const bad = check(t.kind, f);
    if (bad) { setErr(bad); return; }
    const key = t.slot === "custom" ? `custom-${t.index ?? "new"}` : t.slot;
    setBusy({ key, pct: 0 });
    try {
      const url = await send(uploadUrl, f, (pct) => setBusy({ key, pct }));
      const item: WaMediaItem = { slot: t.slot, kind: t.kind, url, ...(t.label ? { label: t.label } : {}), ...(t.when ? { when: t.when } : {}) };
      if (t.slot === "custom") {
        if (t.index != null) change(list.map((m, i) => (i === t.index ? { ...m, url } : m)));
        else { change([...list, item]); setCustom({ kind: custom.kind, label: "", when: "" }); }
      } else change([...list.filter((m) => m.slot !== t.slot), item]);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Upload failed");
    } finally {
      setBusy(null);
    }
  };

  const Slot = ({ slot, kind, label, when }: (typeof WA_SLOTS)[number]) => {
    const m = list.find((x) => x.slot === slot);
    const b = busy?.key === slot ? busy : null;
    return (
      <li className="flex items-center gap-3 py-2.5">
        <Thumb m={m} kind={kind} />
        <div className="min-w-0 flex-1">
          <p className="text-[13px] font-medium">{label}</p>
          <p className="truncate text-[11.5px] text-ink-faint" title={when}>Sent when: {when}</p>
        </div>
        {b ? <span className="text-[12px] text-ink-soft">{b.pct}%</span> : (
          <div className="flex shrink-0 gap-1.5">
            <button type="button" className="btn-secondary h-7 px-2.5 text-[12px]" onClick={() => open({ slot, kind })}>{m ? "Replace" : "Upload"}</button>
            {m && <button type="button" className="h-7 rounded-md px-2 text-[12px] text-[#8e1f0b] hover:bg-black/5" onClick={() => change(list.filter((x) => x.slot !== slot))}>Remove</button>}
          </div>
        )}
      </li>
    );
  };

  const customs = list.map((m, i) => ({ m, i })).filter(({ m }) => m.slot === "custom");
  return (
    <section className="panel p-4">
      <input type="hidden" name="waMedia" value={JSON.stringify(list)} />
      <input ref={pick} type="file" hidden onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) void onFile(f); }} />
      <h2 className="text-[13.5px] font-semibold">WhatsApp photos & videos</h2>
      <p className="mt-0.5 text-[12.5px] text-ink-soft">When a customer asks on WhatsApp, Wai sends the matching one. Videos: MP4 up to 16 MB (30–60 s). Photos: JPG or PNG up to 5 MB.</p>
      {err && <p className="mt-2 rounded-lg bg-[#fff1ee] px-3 py-2 text-[12.5px] text-[#8e1f0b]">{err}</p>}

      <h3 className="mt-4 text-[12px] font-semibold uppercase tracking-wide text-ink-faint">Videos</h3>
      <ul className="divide-y divide-rule">{WA_SLOTS.filter((s) => s.kind === "video").map((s) => <Slot key={s.slot} {...s} />)}</ul>
      <h3 className="mt-4 text-[12px] font-semibold uppercase tracking-wide text-ink-faint">Photos</h3>
      <ul className="divide-y divide-rule">{WA_SLOTS.filter((s) => s.kind === "photo").map((s) => <Slot key={s.slot} {...s} />)}</ul>

      <h3 className="mt-4 text-[12px] font-semibold uppercase tracking-wide text-ink-faint">Your own</h3>
      {customs.length > 0 && (
        <ul className="divide-y divide-rule">
          {customs.map(({ m, i }) => (
            <li key={i} className="flex items-center gap-3 py-2.5">
              <Thumb m={m} kind={m.kind} />
              <div className="min-w-0 flex-1">
                <p className="text-[13px] font-medium">{m.label} <span className="text-[11px] font-normal text-ink-faint">· {m.kind}</span></p>
                {m.when && <p className="truncate text-[11.5px] text-ink-faint" title={m.when}>Sent when: {m.when}</p>}
              </div>
              {busy?.key === `custom-${i}` ? <span className="text-[12px] text-ink-soft">{busy.pct}%</span> : (
                <div className="flex shrink-0 gap-1.5">
                  <button type="button" className="btn-secondary h-7 px-2.5 text-[12px]" onClick={() => open({ slot: "custom", kind: m.kind, index: i })}>Replace</button>
                  <button type="button" className="h-7 rounded-md px-2 text-[12px] text-[#8e1f0b] hover:bg-black/5" onClick={() => change(list.filter((_, j) => j !== i))}>Remove</button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      <div className="mt-2 grid gap-2 rounded-xl bg-paper p-3 sm:grid-cols-[110px_1fr]">
        <select value={custom.kind} onChange={(e) => setCustom({ ...custom, kind: e.target.value as WaMediaKind })} className="input" aria-label="Type">
          <option value="video">Video</option><option value="photo">Photo</option>
        </select>
        <input value={custom.label} onChange={(e) => setCustom({ ...custom, label: e.target.value })} maxLength={60} placeholder="Name, e.g. Warranty claim steps" className="input" />
        <input value={custom.when} onChange={(e) => setCustom({ ...custom, when: e.target.value })} maxLength={200} placeholder="When to send, e.g. warranty kaise claim karein" className="input sm:col-span-2" />
        <div className="sm:col-span-2">
          {busy?.key === "custom-new" ? <span className="text-[12px] text-ink-soft">Uploading {busy.pct}%…</span> : (
            <button type="button" className="btn-secondary h-8 px-3 text-[12.5px]" disabled={!custom.label.trim()}
              onClick={() => open({ slot: "custom", kind: custom.kind, label: custom.label.trim(), when: custom.when.trim() })}>Upload {custom.kind}</button>
          )}
        </div>
      </div>
    </section>
  );
}

function Thumb({ m, kind }: { m?: WaMediaItem; kind: WaMediaKind }) {
  const box = "h-11 w-11 shrink-0 overflow-hidden rounded-lg bg-paper";
  if (!m) return <div className={`${box} flex items-center justify-center text-[10px] text-ink-faint`}>{kind === "video" ? "Video" : "Photo"}</div>;
  return kind === "video"
    ? <video src={m.url} className={`${box} object-cover`} muted preload="metadata" />
    : <img src={m.url} alt="" className={`${box} object-cover`} />;
}
