// Latest Android app version (from the GitHub release the build publishes), so the app can offer an update.
import { json } from "@remix-run/node";

let cache: { at: number; v: { code: number; name: string } | null } | null = null;

export async function loader() {
  if (!cache || Date.now() - cache.at > 10 * 60_000) {
    let v: { code: number; name: string } | null = null;
    try {
      const r = await fetch("https://api.github.com/repos/yousufocf2-lab/multi-checkout/releases/tags/android-latest", { headers: { Accept: "application/vnd.github+json", "User-Agent": "growpefy" }, signal: AbortSignal.timeout(8000) });
      const d = (await r.json()) as { name?: string };
      const m = /(\d+)\.(\d+)\.(\d+)/.exec(d.name ?? "");
      if (m) v = { code: Number(m[3]), name: m[0] };
    } catch { /* keep the last one */ }
    cache = { at: Date.now(), v: v ?? cache?.v ?? null };
  }
  return json({ latest: cache.v }, { headers: { "Cache-Control": "public, max-age=300" } });
}
