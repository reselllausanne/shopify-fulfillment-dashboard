/** Shoe size from a variant label ("Taille: 42.5", "42,5", "35.5"). */
export function parseShoeSize(label: string | null | undefined): number | null {
  const m = String(label ?? "")
    .replace(",", ".")
    .match(/(\d+(?:\.\d+)?)/);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

export type SizeReason = "SIZE_TOO_SMALL" | "SIZE_TOO_LARGE" | string;

/**
 * Sizes the customer is most likely to want, given the pair he bought and why.
 * Too small → bigger sizes first. Too large → smaller first. Else closest first.
 */
export function sortSizesForExchange<T extends { optionLabel?: string | null; title?: string | null }>(
  options: T[],
  currentLabel: string | null | undefined,
  reason?: SizeReason | null
): T[] {
  const current = parseShoeSize(currentLabel);
  const sizeOf = (opt: T) => parseShoeSize(opt.optionLabel || opt.title);
  return [...options].sort((a, b) => {
    const sa = sizeOf(a);
    const sb = sizeOf(b);
    if (current == null) return (sa ?? 999) - (sb ?? 999);
    if (reason === "SIZE_TOO_SMALL") {
      const aUp = sa != null && sa > current;
      const bUp = sb != null && sb > current;
      if (aUp !== bUp) return aUp ? -1 : 1;
    }
    if (reason === "SIZE_TOO_LARGE") {
      const aDown = sa != null && sa < current;
      const bDown = sb != null && sb < current;
      if (aDown !== bDown) return aDown ? -1 : 1;
    }
    const da = sa == null ? 999 : Math.abs(sa - current);
    const db = sb == null ? 999 : Math.abs(sb - current);
    if (da !== db) return da - db;
    return (sa ?? 0) - (sb ?? 0);
  });
}
