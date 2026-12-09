// Which number a store's WhatsApp messages go from. A store with its own number connected (and not set to
// "Growpefy's number") sends everything from it: order alerts, the Confirm / Cancel ask, the stand-in permission ask,
// the abandoned-checkout Place order message, and the automatic replies to their buttons. Meta bills the store
// directly, so the wallet isn't charged. Until a template is approved on the store's number, Growpefy's number is used.
import type { Store } from "~/db.server";
import { logOutbound } from "./inbox.server";
import { OWN_T, ownTemplateApproved } from "./wa-gp-templates.server";
import { ownConnected, postOwn, waTo } from "./wa-own.server";

export const usesOwnNumber = (s: Pick<Store, "waOwn">) => ownConnected(s.waOwn) && s.waOwn?.alerts?.via !== "growpefy";

/** The store's own template for this message, if it's approved there (else null: use Growpefy's). */
export async function ownTemplate(store: Store, key: keyof typeof OWN_T) {
  if (!usesOwnNumber(store)) return null;
  return (await ownTemplateApproved(store, OWN_T[key]).catch(() => false)) ? OWN_T[key] : null;
}

/** Growpefy's template components → the store's own: its name is written into the text, so the last body variable goes. */
export function withoutStoreName(components: unknown[]) {
  return components.map((c) => {
    const x = c as { type?: string; parameters?: unknown[] };
    return x.type === "body" && x.parameters?.length ? { ...x, parameters: x.parameters.slice(0, -1) } : c;
  });
}

/** One template from the store's own number. */
export async function sendOwnTemplate(store: Store, phone10: string, name: string, components: unknown[]) {
  return postOwn(store.waOwn ?? {}, { to: waTo(phone10), type: "template", template: { name, language: { code: "en" }, components } });
}

/** An automatic reply (to a button tap) from the store's own number, shown in the inbox. */
export async function ownReply(store: Store, phone10: string, text: string, orderId?: string | null) {
  const r = await postOwn(store.waOwn ?? {}, { to: waTo(phone10), type: "text", text: { body: text } });
  if (r.id) await logOutbound(store.id, phone10, { kind: "auto", body: text, waMessageId: r.id, orderId: orderId ?? null, sentBy: "Automatic", line: "own" }).catch(() => {});
  else console.error(`[store-wa] store ${store.id}: reply failed: ${r.error}`);
}
