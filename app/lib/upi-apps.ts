// UPI app buttons (PhonePe, Paytm, any other UPI app): how a gateway's "upi://pay?…" link opens one app.
// Shared by the checkout (browser) and the waiting page (server). The link's own values are never changed.
export type UpiApp = "phonepe" | "paytm" | "any";
export const UPI_APPS: { id: UpiApp; name: string }[] = [
  { id: "phonepe", name: "PhonePe" }, { id: "paytm", name: "Paytm" }, { id: "any", name: "Other UPI app" },
];
export const isUpiApp = (v: unknown): v is UpiApp => UPI_APPS.some((a) => a.id === v);

const ANDROID_PKG = { phonepe: "com.phonepe.app", paytm: "net.one97.paytm" } as const;
const IOS_SCHEME = { phonepe: "phonepe://pay", paytm: "paytmmp://pay" } as const;

export const isAndroid = (ua: string) => /android/i.test(ua);
export const isIos = (ua: string) => /iphone|ipad|ipod/i.test(ua);
/** UPI apps only open on phones. */
export const canOpenUpi = (ua: string) => isAndroid(ua) || isIos(ua);

/** The link that opens `app` with this payment. `fallback`: page to show on Android when that app isn't installed. */
export function upiAppLink(app: UpiApp, link: string, ua: string, fallback?: string) {
  if (app === "any" || !link.startsWith("upi://pay?")) return link;
  const q = link.slice("upi://pay?".length);
  if (isAndroid(ua)) return `intent://pay?${q}#Intent;scheme=upi;package=${ANDROID_PKG[app]};${fallback ? `S.browser_fallback_url=${encodeURIComponent(fallback)};` : ""}end`;
  if (isIos(ua)) return `${IOS_SCHEME[app]}?${q}`;
  return link;
}
