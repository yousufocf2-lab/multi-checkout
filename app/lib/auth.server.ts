import { createCookieSessionStorage, redirect } from "@remix-run/node";
import { clearUnlocksHeader, guardStore, readUnlocks } from "~/lib/store-pin.server";
type Unlocks = Awaited<ReturnType<typeof readUnlocks>>;
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import crypto from "node:crypto";
import { promisify } from "node:util";
import { db, passkeys, pushTokens, stores, teamMembers, users, type SignupProfile, type Store, type TeamMember, type User } from "~/db.server";
import { env } from "./env.server";
import type { Attribution } from "./attribution";
import { kycIncomplete } from "./kyc";
import { effectivePerms, memberMayOpen } from "./team";
import { logTeam } from "./team-activity.server";
import { storeIdFromCode } from "./store-code";

const scrypt = promisify(crypto.scrypt) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;

type SessionData = { admin?: boolean; uid?: number; tid?: number; seen?: number; at?: number };

/**
 * No logout for inactivity. The login lasts until the browser closes (session cookie), and the dashboard
 * logs out on its own when it's opened again after every admin tab was closed (see TabSession).
 * SESSION_IDLE_MINUTES, if set, brings back an inactivity limit.
 */
export const IDLE_MS = Number(process.env.SESSION_IDLE_MINUTES) > 0 ? Number(process.env.SESSION_IDLE_MINUTES) * 60 * 1000 : 0;
const isIdle = (seen: number | undefined) => IDLE_MS > 0 && (!seen || Date.now() - seen > IDLE_MS);

let storage: ReturnType<typeof createCookieSessionStorage<SessionData>> | null = null;
/** The phone app keeps its login for 30 days (renewed on use), like other apps; browsers keep a session cookie. */
const keepFor = (request: Request) => {
  const ua = request.headers.get("user-agent") ?? "";
  if (/GrowpefyApp/.test(ua)) return { maxAge: 30 * 86400 };
  // Phone browsers throw a browser-session cookie away when the tab is reloaded from memory or the app is switched,
  // which logged people out on refresh: on phones the login lasts 7 days (renewed on use)
  if (/Android|iPhone|iPad|iPod|Mobile/i.test(ua)) return { maxAge: 7 * 86400 };
  // iPad Safari says "Macintosh"; it can't be told apart from a Mac here, so Safari on Mac/iPad keeps the login too
  if (/Macintosh/.test(ua) && /Safari/.test(ua) && !/Chrome|Chromium|Edg|Firefox/.test(ua)) return { maxAge: 7 * 86400 };
  return undefined;
};

function getStorage() {
  storage ??= createCookieSessionStorage<SessionData>({
    cookie: {
      name: "__cx_session",
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      path: "/",
      // No maxAge: a session cookie, gone when the browser closes
      secrets: [env.sessionSecret],
    },
  });
  return storage;
}

// ---------- staying logged in on phones ----------
// iPhone Safari was seen sending the login cookie with the dashboard's own data requests but not with a page reload,
// which looked like a logout on every refresh. Phones (and Safari) also keep a signed "remember" token in the page's
// storage; the login page uses it to put the login back without asking. Desktop browsers never get one (there the
// login still ends when the browser closes). Changing the password makes old tokens stop working.
const REMEMBER_MS = 30 * 86400_000;
const pwTag = (secret: string) => crypto.createHash("sha256").update(`${env.sessionSecret}:${secret}`).digest("base64url").slice(0, 12);
const remSig = (payload: string) => crypto.createHmac("sha256", env.sessionSecret).update(`remember:${payload}`).digest("base64url");

/** A token for this login, or null on desktop browsers. */
export async function rememberToken(request: Request): Promise<string | null> {
  if (!keepFor(request)) return null;
  const s = await getStorage().getSession(request.headers.get("Cookie"));
  let who = "", tag = "";
  if (s.get("admin")) { who = "a"; tag = pwTag(env.adminPassword); }
  else if (s.get("tid")) {
    const [m] = await db.select({ id: teamMembers.id, h: teamMembers.passwordHash }).from(teamMembers).where(eq(teamMembers.id, s.get("tid")!)).limit(1);
    if (!m) return null;
    who = `t${m.id}`; tag = pwTag(m.h ?? "");
  } else if (s.get("uid")) {
    const [u] = await db.select({ id: users.id, h: users.passwordHash }).from(users).where(eq(users.id, s.get("uid")!)).limit(1);
    if (!u) return null;
    who = `u${u.id}`; tag = pwTag(u.h ?? `google:${u.id}`);
  } else return null;
  const payload = `${who}.${Date.now() + REMEMBER_MS}.${tag}`;
  return `${payload}.${remSig(payload)}`;
}

/** The login a remember token stands for, if it is genuine, not expired and its password hasn't changed. */
export async function loginFromToken(token: string): Promise<LoginResult | null> {
  const parts = token.split(".");
  if (parts.length !== 4) return null;
  const [who, exp, tag, sig] = parts;
  const payload = `${who}.${exp}.${tag}`;
  if (!safeEqual(sig, remSig(payload)) || !(Number(exp) > Date.now())) return null;
  if (who === "a") return tag === pwTag(env.adminPassword) ? { admin: true } : null;
  const id = Number(who.slice(1));
  if (!Number.isInteger(id) || id <= 0) return null;
  if (who[0] === "t") {
    const [m] = await db.select().from(teamMembers).where(eq(teamMembers.id, id)).limit(1);
    if (!m || !m.active || (m.expiresAt && m.expiresAt.getTime() < Date.now()) || tag !== pwTag(m.passwordHash ?? "")) return null;
    return { member: m };
  }
  if (who[0] === "u") {
    const [u] = await db.select().from(users).where(eq(users.id, id)).limit(1);
    if (!u || !u.active || tag !== pwTag(u.passwordHash ?? `google:${u.id}`)) return null;
    return { user: u };
  }
  return null;
}

// ---------- passwords ----------

export async function hashPassword(pw: string) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(pw, salt, 64);
  return `scrypt$${salt.toString("hex")}$${key.toString("hex")}`;
}

async function verifyPassword(pw: string, stored: string) {
  const [, saltHex, keyHex] = stored.split("$");
  if (!saltHex || !keyHex) return false;
  const key = await scrypt(pw, Buffer.from(saltHex, "hex"), 64);
  const want = Buffer.from(keyHex, "hex");
  return key.length === want.length && crypto.timingSafeEqual(key, want);
}

function safeEqual(a: string, b: string) {
  const ha = crypto.createHash("sha256").update(a).digest();
  const hb = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

// ---------- viewer ----------

/** A team login acting inside the super admin's panel (staff) or a store owner's dashboard (member). */
export type Staff = { id: number; name: string; perms: string[] };
export type Member = { id: number; name: string; perms: string[]; storeIds: number[] | null; /** CA across owners (made by the super admin) */ anyOwner?: boolean };

export type Viewer =
  | { role: "admin"; name: string; email: string; staff?: Staff; /** stores opened with their super admin PIN, and this page */ unlocked?: Unlocks; path?: string }
  | { role: "owner"; name: string; email: string; userId: number; kycStatus: string; kycDone: boolean; member?: Member };

/** Super admin or the store owner themself (not a team login). */
export const isPrincipal = (v: Viewer) => (v.role === "admin" ? !v.staff : !v.member);
/** Permission check: the super admin / owner can do everything; team logins need the permission. */
export function can(v: Viewer, perm: string) {
  if (v.role === "admin") return !v.staff || v.staff.perms.includes(perm);
  return !v.member || v.member.perms.includes(perm);
}

/** What we show for an owner: email, or the mobile number for mobile signups. */
export const ownerContact = (u: Pick<User, "email" | "phone">) => u.email ?? (u.phone ? `+91 ${u.phone}` : "");

export function adminEmail() {
  return (process.env.ADMIN_EMAIL || "admin").trim().toLowerCase();
}

export function signupOpen() {
  return process.env.ALLOW_SIGNUP !== "false";
}

export async function getViewer(request: Request): Promise<Viewer | null> {
  const s = await getStorage().getSession(request.headers.get("Cookie"));
  if (isIdle(s.get("seen"))) return null;
  if (s.get("admin")) return { role: "admin", name: "Super admin", email: adminEmail() };
  const tid = s.get("tid");
  if (tid) return memberViewer(tid, request, Number(s.get("at")) || 0);
  const uid = s.get("uid");
  if (!uid) return null;
  const [u] = await db.select().from(users).where(eq(users.id, uid)).limit(1);
  if (!u || !u.active) return null;
  if (u.sessionsFrom && (Number(s.get("at")) || 0) < u.sessionsFrom.getTime()) return null; // password changed since
  return { role: "owner", name: u.name, email: ownerContact(u), userId: u.id, kycStatus: u.kycStatus, kycDone: !kycIncomplete(u) };
}

async function memberViewer(tid: number, request?: Request, startedAt = Date.now()): Promise<Viewer | null> {
  const [m] = await db.select().from(teamMembers).where(eq(teamMembers.id, tid)).limit(1);
  if (!m || !m.active || (m.expiresAt && m.expiresAt.getTime() < Date.now())) return null;
  if (m.sessionsFrom && startedAt < m.sessionsFrom.getTime()) return null; // the owner set a new password since
  const contact = m.login.includes("@") ? m.login : `+91 ${m.login}`;
  if (m.scope === "platform") return { role: "admin", name: m.name, email: contact, staff: { id: m.id, name: m.name, perms: m.perms } };
  if (m.anyOwner) {
    // A CA the super admin gave stores of different owners: the owner is the one of the store being looked at
    const ids = m.storeIds ?? [];
    if (!ids.length) return null;
    const list = await db.select({ id: stores.id, ownerId: stores.ownerId }).from(stores).where(inArray(stores.id, ids));
    const url = request ? new URL(request.url) : null;
    const code = url?.pathname.match(/^\/store\/([a-z0-9-]+)/)?.[1];
    const sid = code ? storeIdFromCode(code) : null;
    const wanted = Number(url?.searchParams.get("owner")) || null;
    const pick = list.find((s) => s.id === sid) ?? list.find((s) => s.ownerId === wanted) ?? list[0];
    if (!pick?.ownerId) return null;
    const [u] = await db.select().from(users).where(eq(users.id, pick.ownerId)).limit(1);
    if (!u) return null;
    return {
      role: "owner", name: u.name, email: contact, userId: u.id, kycStatus: u.kycStatus, kycDone: !kycIncomplete(u),
      member: { id: m.id, name: m.name, perms: ["finance"], storeIds: ids, anyOwner: true },
    };
  }
  if (!m.ownerId) return null;
  const [u] = await db.select().from(users).where(eq(users.id, m.ownerId)).limit(1);
  if (!u || !u.active) return null;
  return {
    role: "owner", name: u.name, email: contact, userId: u.id, kycStatus: u.kycStatus, kycDone: !kycIncomplete(u),
    member: { id: m.id, name: m.name, perms: effectivePerms("owner", m.perms), storeIds: m.storeIds ?? null },
  };
}

/** Team logins may only open the dashboard pages their permissions allow (checked on every loader and action). */
function memberBlocked(v: Viewer, request: Request) {
  const path = new URL(request.url).pathname;
  if (!path.startsWith("/dashboard") && !path.startsWith("/store/")) return false;
  if (v.role === "admin" && v.staff) return !memberMayOpen("platform", v.staff.perms, path);
  if (v.role === "owner" && v.member) return !memberMayOpen("owner", v.member.perms, path, request.method !== "GET" && request.method !== "HEAD");
  return false;
}

export async function requireViewer(request: Request) {
  const v = await getViewer(request);
  if (!v) {
    const to = new URL(request.url);
    const s = await getStorage().getSession(request.headers.get("Cookie"));
    const expired = (s.get("admin") || s.get("uid") || s.get("tid")) ? "expired=1&" : "";
    // Diagnostics for "logged out on reload" reports: was a login cookie sent at all?
    if (request.method === "GET" && !to.pathname.startsWith("/api/")) {
      const names = (request.headers.get("Cookie") ?? "").split(";").map((c) => c.trim().split("=")[0]).filter(Boolean);
      console.log(`[auth] no login on ${to.pathname} · cookie=${names.includes("__cx_session") ? "sent-but-invalid" : "missing"} · ua=${(request.headers.get("user-agent") ?? "").slice(0, 140)}`);
    }
    throw redirect(`/login?${expired}next=${encodeURIComponent(to.pathname + to.search)}`);
  }
  if (memberBlocked(v, request)) throw new Response("You don't have access to this page. Ask your admin to give you access.", { status: 403 });
  if (v.role === "admin") {
    const u = new URL(request.url);
    v.unlocked = await readUnlocks(request);
    v.path = u.pathname + u.search;
  }
  return v;
}

/** Super admin only (not staff), e.g. managing the platform team's own permissions. */
export async function requireSuperAdmin(request: Request) {
  const v = await requireViewer(request);
  if (v.role !== "admin" || v.staff) throw new Response("Not allowed", { status: 403 });
  return v;
}

export async function requireAdmin(request: Request) {
  const v = await requireViewer(request);
  if (v.role !== "admin") throw new Response("Not allowed", { status: 403 });
  return v;
}

/** Stores the viewer can manage. */
export async function viewerStores(v: Viewer) {
  const q = db.select().from(stores).orderBy(asc(stores.name));
  if (v.role === "admin") return q;
  if (v.member?.anyOwner) return (await q).filter((s) => v.member!.storeIds!.includes(s.id));
  const list = await q.where(eq(stores.ownerId, v.userId));
  const only = v.role === "owner" ? v.member?.storeIds : null;
  return only ? list.filter((s) => only.includes(s.id)) : list;
}

/** Loads a store if the viewer may manage it, else 404. */
export async function requireStore(v: Viewer, id: string | number | undefined): Promise<Store> {
  const sid = typeof id === "number" ? id : storeIdFromCode(id) ?? NaN;
  if (!Number.isInteger(sid)) throw new Response("Store not found", { status: 404 });
  const where = v.role === "admin" || (v.role === "owner" && v.member?.anyOwner) ? eq(stores.id, sid) : and(eq(stores.id, sid), eq(stores.ownerId, v.userId));
  const [s] = await db.select().from(stores).where(where).limit(1);
  if (!s) throw new Response("Store not found", { status: 404 });
  if (v.role === "owner" && v.member?.storeIds && !v.member.storeIds.includes(s.id)) throw new Response("Store not found", { status: 404 });
  guardStore(v, s); // super admin PIN on this store
  return s;
}

// ---------- login / signup / logout ----------

export type LoginResult = { admin: true } | { user: User } | { member: TeamMember };

/** Team logins are stored as a lowercase email or a 10-digit mobile number. */
export function teamLogin(raw: string) {
  const e = raw.trim().toLowerCase();
  if (e.includes("@")) return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) ? e : null;
  const phone = e.replace(/\D/g, "").replace(/^(91|0)(?=\d{10}$)/, "");
  return /^[6-9]\d{9}$/.test(phone) ? phone : null;
}

/** Demo stores log in with a plain username (demo, demofood…), kept as <username>@demo.growpefy.com */
export const DEMO_DOMAIN = "@demo.growpefy.com";

export async function login(email: string, password: string): Promise<LoginResult | null> {
  const e = email.trim().toLowerCase();
  if (e === adminEmail() && safeEqual(password, env.adminPassword)) return { admin: true };
  // Owners can use their email or mobile number with a password
  const phone = e.replace(/\D/g, "").replace(/^(91|0)(?=\d{10}$)/, "");
  const demo = /^[a-z][a-z0-9_]{2,29}$/.test(e) ? `${e}${DEMO_DOMAIN}` : null;
  const [u] = await db.select().from(users).where(e.includes("@") ? eq(users.email, e) : demo ? eq(users.email, demo) : eq(users.phone, phone)).limit(1);
  if (u && u.active && u.passwordHash && (await verifyPassword(password, u.passwordHash))) return { user: u };
  // Team members (Growpefy staff or a store's employees)
  const key = teamLogin(email);
  if (key) {
    const [m] = await db.select().from(teamMembers).where(eq(teamMembers.login, key)).limit(1);
    if (m && m.active && !(m.expiresAt && m.expiresAt.getTime() < Date.now()) && (await verifyPassword(password, m.passwordHash))) {
      await db.update(teamMembers).set({ lastLoginAt: new Date() }).where(eq(teamMembers.id, m.id));
      void logTeam(m.scope, m.ownerId, m.name, "Logged in", m.kind === "collaborator" ? "Collaborator" : null);
      return { member: m };
    }
  }
  return null;
}

/** True when this email / mobile is already used by an owner, a team member or the admin. */
export async function loginTaken(key: string) {
  if (key === adminEmail()) return true;
  const [u] = await db.select({ id: users.id }).from(users).where(key.includes("@") ? eq(users.email, key) : eq(users.phone, key)).limit(1);
  if (u) return true;
  const [m] = await db.select({ id: teamMembers.id }).from(teamMembers).where(eq(teamMembers.login, key)).limit(1);
  return Boolean(m);
}

export async function verifyMemberPassword(id: number, password: string) {
  const [m] = await db.select().from(teamMembers).where(eq(teamMembers.id, id)).limit(1);
  return Boolean(m && (await verifyPassword(password, m.passwordHash)));
}

/** Signed, short-lived proof that the owner verified an OTP to reset the password. Stops working once the password changes. */
export function resetTicket(u: Pick<User, "id" | "passwordHash">, exp = Date.now() + 15 * 60_000) {
  const body = `${u.id}.${exp}`;
  const sig = crypto.createHmac("sha256", env.sessionSecret).update(`reset:${body}:${u.passwordHash ?? ""}`).digest("base64url");
  return `${body}.${sig}`;
}
export async function userFromResetTicket(ticket: string) {
  const [id, exp, sig] = ticket.split(".");
  if (!id || !exp || !sig || Number(exp) < Date.now()) return null;
  const [u] = await db.select().from(users).where(eq(users.id, Number(id))).limit(1);
  if (!u || !u.active) return null;
  const good = resetTicket(u, Number(exp)).split(".")[2];
  return good.length === sig.length && crypto.timingSafeEqual(Buffer.from(good), Buffer.from(sig)) ? u : null;
}

export async function setPassword(userId: number, password: string) {
  await db.update(users).set({ passwordHash: await hashPassword(password), sessionsFrom: new Date() }).where(eq(users.id, userId));
  await endOwnerDevices(userId);
}

/** Finds an owner by the mobile number or email they log in with. */
export async function findOwner(channel: "phone" | "email", target: string) {
  const [u] = await db.select().from(users).where(channel === "phone" ? eq(users.phone, target) : eq(users.email, target)).limit(1);
  return u ?? null;
}

/** OTP signup: brand name + mobile or email. Password is optional (null). KYC comes next. */
export async function createOwner(input: { brandName: string; channel: "phone" | "email"; target: string; attribution?: Attribution | null; signup?: SignupProfile | null }) {
  const [u] = await db
    .insert(users)
    .values({
      name: input.brandName.trim().slice(0, 120),
      email: input.channel === "email" ? input.target : null,
      phone: input.channel === "phone" ? input.target : null,
      signupWith: input.channel,
      passwordHash: null,
      kyc: {
        brandName: input.brandName.trim().slice(0, 120),
        ...(input.channel === "email" ? { email: input.target } : { phone: input.target, whatsapp: input.target }),
        ...(input.signup?.websites?.[0] ? { website: input.signup.websites[0].url } : {}),
      },
      kycStatus: "pending",
      attribution: input.attribution ?? null,
      signup: input.signup ?? null,
    })
    .returning();
  return u;
}

/** Owner (or their team) whose KYC isn't done yet. */
export function needsKyc(v: Viewer) {
  return v.role === "owner" && !v.kycDone;
}

/** Message to show when an action needs KYC first (going live, payment keys, wallet). Null when allowed. */
export function kycGate(v: Viewer, what: string): string | null {
  if (!needsKyc(v)) return null;
  return v.role === "owner" && v.member ? `Ask the account owner to complete KYC before ${what}.` : `Complete your KYC first (takes 3 minutes) before ${what}.`;
}

export async function createUser(input: { name: string; email: string; password: string }) {
  const [u] = await db
    .insert(users)
    .values({ name: input.name.trim(), email: input.email.trim().toLowerCase(), passwordHash: await hashPassword(input.password) })
    .returning();
  return u;
}

/** Same as startSession, but returns the cookie and where to go (for logins done with fetch, e.g. passkeys). */
export async function sessionCookie(request: Request, who: LoginResult, next = "/dashboard") {
  const r = await startSession(request, who, next);
  return { cookie: r.headers.get("Set-Cookie") ?? "", to: r.headers.get("Location") ?? "/dashboard" };
}

export async function startSession(request: Request, who: LoginResult, next = "/dashboard") {
  const st = getStorage();
  const s = await st.getSession(request.headers.get("Cookie"));
  s.unset("admin");
  s.unset("uid");
  s.unset("tid");
  if ("admin" in who) s.set("admin", true);
  else if ("member" in who) s.set("tid", who.member.id);
  else s.set("uid", who.user.id);
  s.set("seen", Date.now());
  s.set("at", Date.now()); // when this login started (e.g. a dismissed reminder comes back on the next login)
  // KYC no longer blocks the dashboard (it is asked when going live, adding payment keys or recharging the wallet)
  const safeNext = next.startsWith("/dashboard") || next.startsWith("/store/") || next.startsWith("/onboarding") ? next : "/dashboard";
  return redirect(safeNext, { headers: { "Set-Cookie": await st.commitSession(s, keepFor(request)) } });
}

/** After an owner's password change: saved Face ID / fingerprint logins and app notifications of the old devices end too. */
export async function endOwnerDevices(userId: number) {
  await db.delete(passkeys).where(and(eq(passkeys.kind, "user"), eq(passkeys.refId, userId)));
  await db.delete(pushTokens).where(and(eq(pushTokens.userId, userId), isNull(pushTokens.memberId)));
}

/** The owner sets a new password for a team login: every device logged in with the old one is out at once, saved
 *  Face ID / fingerprint logins stop working and its phones get no more notifications. */
export async function setMemberPassword(memberId: number, password: string) {
  await db.update(teamMembers).set({ passwordHash: await hashPassword(password), sessionsFrom: new Date() }).where(eq(teamMembers.id, memberId));
  await db.delete(passkeys).where(and(eq(passkeys.kind, "member"), eq(passkeys.refId, memberId)));
  await db.delete(pushTokens).where(eq(pushTokens.memberId, memberId));
}

/** Identifies the current login (changes every time someone logs in). */
export async function loginStamp(request: Request) {
  const s = await getStorage().getSession(request.headers.get("Cookie"));
  return String(s.get("at") ?? s.get("seen") ?? "");
}

export async function endSession(request: Request, reason?: string) {
  console.log(`[auth] logout reason=${reason || "button"} · ua=${(request.headers.get("user-agent") ?? "").slice(0, 140)}`);
  const st = getStorage();
  const s = await st.getSession(request.headers.get("Cookie"));
  return redirect(reason === "idle" ? "/login?expired=1&out=1" : reason === "closed" ? "/login?closed=1&out=1" : "/login?out=1", { headers: [["Set-Cookie", await st.destroySession(s)], ["Set-Cookie", await clearUnlocksHeader()]] });
}

/** Marks the session as active now. Returns a Set-Cookie value, or null if the session is gone or idle. */
export async function touchSession(request: Request) {
  const st = getStorage();
  const s = await st.getSession(request.headers.get("Cookie"));
  if (!(s.get("admin") || s.get("uid") || s.get("tid")) || isIdle(s.get("seen"))) return null;
  s.set("seen", Date.now());
  return st.commitSession(s, keepFor(request));
}
