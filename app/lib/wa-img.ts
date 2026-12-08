// Product photos for WhatsApp image headers go through /wa-img (converted to JPEG).

/** Absolute JPEG url of a photo, for WhatsApp. */
export function waImageUrl(photo: string | null | undefined) {
  if (!photo) return null;
  const base = (process.env.APP_URL ?? "").replace(/\/+$/, "");
  const abs = /^https?:\/\//.test(photo) ? photo : `${base}${photo.startsWith("/") ? "" : "/"}${photo}`;
  return `${base}/wa-img?u=${encodeURIComponent(abs)}`;
}
