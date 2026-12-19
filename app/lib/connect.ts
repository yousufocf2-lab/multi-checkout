// Store ID helpers. Browser-safe.

/** A store ID from a brand name: lowercase letters, numbers and dashes, at most 40 characters. */
export function slugify(text: string) {
  return text.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "");
}
