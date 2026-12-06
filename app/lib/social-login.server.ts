// "Continue with Google" for store owners. Uses the same Google OAuth client as Google Ads (GOOGLE_ADS_CLIENT_ID /
// GOOGLE_ADS_CLIENT_SECRET), unless GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET are set. The client must list
// https://growpefy.com/auth/google/callback as an authorized redirect URI.
// An email that already has an account logs into it; a new email creates an owner (KYC asks for the mobile next).
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { redirect } from "@remix-run/node";
import { readAttribution } from "./attribution";
import { createOwner, findOwner, signupOpen, startSession } from "./auth.server";
import { env } from "./env.server";
import { eq } from "drizzle-orm";
import { db, users } from "~/db.server";

export type Provider = "google";
const CLIENT_ID = () => process.env.GOOGLE_CLIENT_ID || process.env.GOOGLE_ADS_CLIENT_ID || "";
const CLIENT_SECRET = () => process.env.GOOGLE_CLIENT_SECRET || process.env.GOOGLE_ADS_CLIENT_SECRET || "";

export function socialProviders() {
  return { google: Boolean(CLIENT_ID() && CLIENT_SECRET()) };
}

const callback = (p: Provider) => `${env.appUrl}/auth/${p}/callback`;
const sign = (v: string) => createHmac("sha256", env.sessionSecret).update(v).digest("base64url");
const COOKIE = "gp_oauth";

/** Sends the browser to Google. State (random + where to go after) is kept in a signed short cookie. */
export function startSocial(p: Provider, request: Request) {
  if (!socialProviders()[p]) throw redirect("/login");
  const url = new URL(request.url);
  const nextRaw = url.searchParams.get("next") ?? "/dashboard";
  const next = nextRaw.startsWith("/dashboard") || nextRaw.startsWith("/store/") || nextRaw.startsWith("/onboarding") ? nextRaw : "/dashboard";
  // Inside the phone app Google opens in the phone's browser (Google doesn't allow its login inside apps), which has
  // no cookie of ours: the state itself is signed instead, and the browser hands the login back to the app.
  if (/GrowpefyApp/.test(request.headers.get("user-agent") ?? "")) {
    const body = `app.${Date.now()}.${Buffer.from(next).toString("base64url")}`;
    const state = `${body}.${sign(body)}`;
    return redirect(`https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({ client_id: CLIENT_ID(), redirect_uri: callback(p), response_type: "code", scope: "openid email profile", state, prompt: "select_account" })}`);
  }
  const nonce = randomBytes(16).toString("base64url");
  const val = `${p}.${nonce}.${Buffer.from(next).toString("base64url")}`;
  const cookie = `${COOKIE}=${val}.${sign(val)}; Path=/auth; HttpOnly; Secure; SameSite=Lax; Max-Age=600`;
  const to = `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({ client_id: CLIENT_ID(), redirect_uri: callback(p), response_type: "code", scope: "openid email profile", state: nonce, prompt: "select_account" })}`;
  return redirect(to, { headers: { "Set-Cookie": cookie } });
}

/** State of a login started in the phone app: signed, at most 15 minutes old. */
function readAppState(state: string) {
  const i = state.lastIndexOf(".");
  const body = state.slice(0, i), sig = state.slice(i + 1);
  const good = sig && sign(body).length === sig.length && timingSafeEqual(Buffer.from(sign(body)), Buffer.from(sig));
  const [kind, ts, next64] = body.split(".");
  if (!good || kind !== "app" || Date.now() - Number(ts) > 15 * 60_000) return null;
  return { next: Buffer.from(next64 ?? "", "base64url").toString() || "/dashboard" };
}

// One-time codes that carry a Google login from the phone's browser back into the app (2 minutes, used once)
const appCodes = new Map<string, { userId: number; next: string; until: number }>();
function appHandoff(userId: number, next: string) {
  for (const [k, v] of appCodes) if (v.until < Date.now()) appCodes.delete(k);
  const code = randomBytes(24).toString("base64url");
  appCodes.set(code, { userId, next, until: Date.now() + 2 * 60_000 });
  const intent = `intent://login?code=${code}#Intent;scheme=growpefy;package=com.growpefy.app;end`;
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Back to the Growpefy app</title>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0B5D4B;color:#fff;font-family:system-ui,sans-serif;text-align:center;padding:24px}a{display:inline-block;margin-top:18px;background:#fff;color:#0B5D4B;font-weight:700;padding:14px 26px;border-radius:14px;text-decoration:none;font-size:17px}p{opacity:.85}</style></head>
<body><div><h2>You're logged in ✓</h2><p>Going back to the Growpefy app…</p><a href="${intent}">Open the Growpefy app</a></div>
<script>setTimeout(function(){location.href=${JSON.stringify(intent)}},150)</script></body></html>`;
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
}

/** The app opens this with the one-time code: logs the app's web view in. */
export async function finishAppLogin(request: Request) {
  const code = new URL(request.url).searchParams.get("code") ?? "";
  const c = appCodes.get(code);
  appCodes.delete(code);
  if (!c || c.until < Date.now()) return fail("That login took too long. Please try again.");
  const [u] = await db.select().from(users).where(eq(users.id, c.userId)).limit(1);
  if (!u || !u.active) return fail("This account is turned off. Contact Growpefy.");
  return startSession(request, { user: u }, c.next);
}

function readState(request: Request, p: Provider) {
  const raw = (request.headers.get("cookie") ?? "").split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1) ?? "";
  const i = raw.lastIndexOf(".");
  const val = raw.slice(0, i), sig = raw.slice(i + 1);
  const good = sig && sign(val).length === sig.length && timingSafeEqual(Buffer.from(sign(val)), Buffer.from(sig));
  const [prov, nonce, next64] = val.split(".");
  if (!good || prov !== p) return null;
  return { nonce, next: Buffer.from(next64 ?? "", "base64url").toString() || "/dashboard" };
}

async function profile(p: Provider, code: string): Promise<{ email: string; name: string } | null> {
  const t = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code, client_id: CLIENT_ID(), client_secret: CLIENT_SECRET(), redirect_uri: callback(p), grant_type: "authorization_code" }),
    signal: AbortSignal.timeout(15_000),
  }).then((r) => r.json() as Promise<{ access_token?: string; error?: string; error_description?: string }>);
  if (!t.access_token) { console.warn("[social] google token:", t.error, t.error_description); return null; }
  const u = await fetch("https://openidconnect.googleapis.com/v1/userinfo", { headers: { Authorization: `Bearer ${t.access_token}` }, signal: AbortSignal.timeout(15_000) })
    .then((r) => r.json() as Promise<{ email?: string; email_verified?: boolean; name?: string }>);
  return u.email && u.email_verified ? { email: u.email.toLowerCase(), name: u.name ?? "" } : null;
}

const fail = (msg: string) => redirect(`/login?oauth_error=${encodeURIComponent(msg)}`, { headers: { "Set-Cookie": `${COOKIE}=; Path=/auth; Max-Age=0` } });

/** Google sent the owner back: log in, or create the owner account. */
export async function finishSocial(p: Provider, request: Request) {
  const url = new URL(request.url);
  const app = readAppState(url.searchParams.get("state") ?? "");
  const st = app ? { nonce: url.searchParams.get("state"), next: app.next } : readState(request, p);
  if (url.searchParams.get("error")) return fail("Login was cancelled.");
  if (!st || st.nonce !== url.searchParams.get("state")) return fail("That login link expired. Please try again.");
  const code = url.searchParams.get("code");
  if (!code) return fail("Login was cancelled.");
  let who: { email: string; name: string } | null = null;
  try { who = await profile(p, code); } catch (e) { console.error(`[social] ${p}:`, e instanceof Error ? e.message : e); }
  if (!who) return fail("Google didn't confirm your email. Please try again, or use your mobile number.");

  const existing = await findOwner("email", who.email);
  if (existing) {
    if (!existing.active) return fail("This account is turned off. Contact Growpefy.");
    console.log(`[social] ${p} login user=${existing.id}${app ? " (app)" : ""}`);
    if (app) return appHandoff(existing.id, st.next);
    return startSession(request, { user: existing }, st.next);
  }
  if (!signupOpen()) return fail("No account with this email. Ask Growpefy for access.");
  const user = await createOwner({ brandName: who.name || who.email.split("@")[0], channel: "email", target: who.email, attribution: readAttribution(request) });
  console.log(`[social] ${p} signup user=${user.id}${app ? " (app)" : ""}`);
  if (app) return appHandoff(user.id, "/dashboard/stores/create");
  return startSession(request, { user }, "/dashboard/stores/create");
}
