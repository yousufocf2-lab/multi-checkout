// UPI app buttons (Google Pay, PhonePe, Paytm…): how a gateway's "upi://pay?…" link opens one app.
// Shared by the checkout (browser) and the waiting page (server). The link's own values are never changed.
export type UpiApp = "gpay" | "phonepe" | "paytm" | "amazonpay" | "bhim" | "any";
type AppInfo = { id: UpiApp; name: string; /** tile colour, logo circle colour */ tint: string; dot: string; logo: string; android?: string; ios?: string };
// ios: only the apps whose own link is documented. iPhones have no "choose an app" sheet for upi:// links.
export const UPI_APPS: AppInfo[] = [
  { id: "gpay", name: "Google Pay", tint: "#fdeeec", dot: "#ffffff", logo: "/brand/upi/gpay.svg", android: "com.google.android.apps.nbu.paisa.user", ios: "tez://upi/pay" },
  { id: "phonepe", name: "PhonePe", tint: "#efe8f8", dot: "#5f259f", logo: "/brand/upi/phonepe.svg", android: "com.phonepe.app", ios: "phonepe://pay" },
  { id: "paytm", name: "Paytm", tint: "#e4f5fd", dot: "#ffffff", logo: "/brand/upi/paytm.svg", android: "net.one97.paytm", ios: "paytmmp://pay" },
  { id: "amazonpay", name: "Amazon Pay", tint: "#fff4e2", dot: "#232f3e", logo: "/brand/upi/amazonpay.svg", android: "in.amazon.mShop.android.shopping" },
  { id: "bhim", name: "BHIM", tint: "#eaf6ee", dot: "#ffffff", logo: "/brand/upi/bhim.svg", android: "in.org.npci.upiapp" },
  { id: "any", name: "Other UPI app", tint: "#ffffff", dot: "#ffffff", logo: "/brand/upi/bhim.svg" },
];
export const isUpiApp = (v: unknown): v is UpiApp => UPI_APPS.some((a) => a.id === v);

/** What the gateway's own page opens on, for the options that need it (cards, net banking, UPI with QR). */
export type PayMode = "upi" | "card" | "bank";
export const isPayMode = (v: unknown): v is PayMode => v === "upi" || v === "card" || v === "bank";

export const isAndroid = (ua: string) => /android/i.test(ua);
export const isIos = (ua: string) => /iphone|ipad|ipod/i.test(ua);
/** UPI apps only open on phones. */
export const canOpenUpi = (ua: string) => isAndroid(ua) || isIos(ua);
/** The apps that can be opened by name on this phone. */
export const upiAppsFor = (ua: string) => UPI_APPS.filter((a) => a.id !== "any" && (isAndroid(ua) ? a.android : isIos(ua) ? a.ios : false));

/** The link that opens `app` with this payment. `fallback`: page to show on Android when that app isn't installed. */
export function upiAppLink(app: UpiApp, link: string, ua: string, fallback?: string) {
  const info = UPI_APPS.find((a) => a.id === app);
  if (!link.startsWith("upi://pay?")) return link;
  const q = link.slice("upi://pay?".length);
  if (isAndroid(ua) && info?.android) return `intent://pay?${q}#Intent;scheme=upi;package=${info.android};${fallback ? `S.browser_fallback_url=${encodeURIComponent(fallback)};` : ""}end`;
  if (isIos(ua) && info?.ios) return `${info.ios}?${q}`;
  return link;
}
