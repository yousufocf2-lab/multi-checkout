// Notification choices for the phone app (per install) and the browser (per browser): sounds, which alerts, quiet hours.
// Each sound has its own Android notification channel (channel id = "<kind letter>_<sound>"), made by the app.

export const SOUNDS = {
  order: [
    { id: "sale", label: "Sale", hint: "The classic new-sale cha-ching" },
    { id: "chime", label: "Chime", hint: "Three bright rising bells" },
    { id: "pop", label: "Pop", hint: "Quick bubbly double note" },
    { id: "bell", label: "Desk bell", hint: "Ding-ding, like a hotel desk" },
  ],
  delivered: [
    { id: "ding", label: "Order ding", hint: "Bright happy ding" },
    { id: "coins", label: "Coins", hint: "Coins falling into a pile" },
    { id: "kaching", label: "Ka-ching", hint: "Cash register drawer" },
    { id: "celebrate", label: "Celebrate", hint: "Rising fanfare with sparkle" },
  ],
  alert: [
    { id: "soft", label: "Soft ping", hint: "Short and gentle (default)" },
    { id: "emergency", label: "Emergency", hint: "Emergency alert tone, long and loud" },
    { id: "siren", label: "Siren", hint: "Emergency wail, hard to miss" },
    { id: "alarm", label: "Alarm", hint: "Fast urgent beeps" },
    { id: "horn", label: "Two-tone", hint: "Hi-lo warning horn" },
  ],
} as const;
export type SoundKind = keyof typeof SOUNDS;

export type NotifyPrefs = {
  orderSound: string; deliveredSound: string; alertSound: string;
  orders: boolean; // a push for every new order
  deliveries: "all" | "mine" | "off"; // every delivery, or only orders I confirmed (team members)
  alerts: boolean; // urgent alerts (a customer wants a cancelled order back)
  quiet: { on: boolean; from: string; to: string }; // no sound in these hours (IST); the notification still comes
  /** 2 = the alert sound was chosen after the soft ping became everyone's default (older choices are reset to it) */
  alertV?: number;
};

export function prefsWithDefaults(p: Partial<NotifyPrefs> | null | undefined, member: boolean): NotifyPrefs {
  const pick = (kind: SoundKind, v: unknown) => (SOUNDS[kind] as readonly { id: string }[]).some((s) => s.id === v) ? String(v) : SOUNDS[kind][0].id;
  const hm = (v: unknown, d: string) => (typeof v === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(v) ? v : d);
  return {
    orderSound: pick("order", p?.orderSound), deliveredSound: pick("delivered", p?.deliveredSound), alertSound: p?.alertV === 2 ? pick("alert", p?.alertSound) : "soft", alertV: 2,
    orders: p?.orders ?? true,
    // Only new-order notifications can be turned off: deliveries and urgent alerts always come
    deliveries: member && (p?.deliveries === "all" || p?.deliveries === "mine") ? p.deliveries : member ? "mine" : "all",
    alerts: true,
    quiet: { on: !!p?.quiet?.on, from: hm(p?.quiet?.from, "23:00"), to: hm(p?.quiet?.to, "08:00") },
  };
}

/** Inside quiet hours now (India time)? */
export function inQuiet(q: NotifyPrefs["quiet"], now = new Date()) {
  if (!q.on) return false;
  const ist = new Date(now.getTime() + 5.5 * 3600_000);
  const m = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  const [fh, fm] = q.from.split(":").map(Number), [th, tm] = q.to.split(":").map(Number);
  const a = fh * 60 + fm, b = th * 60 + tm;
  return a <= b ? m >= a && m < b : m >= a || m < b;
}

// The phone app has no "a_soft" channel until its next update: the soft ping goes on the short "Pop" channel meanwhile
export const channelFor = (kind: SoundKind, p: NotifyPrefs, now = new Date()) =>
  inQuiet(p.quiet, now) ? "quiet" : kind === "alert" && p.alertSound === "soft" ? "o_pop" : `${kind[0]}_${kind === "order" ? p.orderSound : kind === "delivered" ? p.deliveredSound : p.alertSound}`;

export const soundUrl = (kind: SoundKind, id: string) => `/sounds/${kind}_${id}.mp3`;
