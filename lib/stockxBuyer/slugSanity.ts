/**
 * Slug vs ordered title, before any page opens. 2026-12-01: #7900 "Jordan 4 Retro Black Cat (2025)"
 * resolved to nike-jordan-black-cat-premium-basketball-black and a ball was paid; #7793
 * "Jordan 11 Low TD" resolved to air-jordan-11-low-td-cleat-patent-black (a football cleat).
 * A product-type word in the slug that the title does not carry = another product → needs_review.
 */
const KIND_WORDS: Array<{ slug: RegExp; title: RegExp }> = [
  { slug: /\bbasketball\b/, title: /\bbasket\s*ball|\bbasketball\b|\bballon\b/i },
  { slug: /\bfootball\b|\bsoccer\b/, title: /\bfootball\b|\bsoccer\b|\bballon\b/i },
  { slug: /\bball\b/, title: /\bball\b|\bballon\b/i },
  { slug: /\bcleats?\b/, title: /\bcleats?\b|\bcrampons?\b/i },
  { slug: /\bbackpack\b/, title: /\bbackpack\b|\bsac\b|\brucksack\b/i },
  { slug: /\bhoodie\b/, title: /\bhoodie\b|\bsweat/i },
  { slug: /\bjacket\b/, title: /\bjacket\b|\bveste\b|\bjacke\b|\btrack\s*top\b/i },
  { slug: /\bbeanie\b/, title: /\bbeanie\b|\bbonnet\b|\btoque\b/i },
  { slug: /\bsocks\b/, title: /\bsocks?\b|\bchaussettes?\b/i },
  { slug: /\bkeychain\b|\bkeyring\b/, title: /\bkey\s*(?:chain|ring)\b|\bporte-cl/i },
  { slug: /\bfigure\b|\bbearbrick\b/, title: /\bfigure\b|\bfigurine\b|\bbearbrick\b|\bbe@rbrick\b/i },
];

/** Pure. Reason string when the slug names a product type the title does not, else null. */
export function slugKindConflict(title: string | null | undefined, slug: string | null | undefined): string | null {
  const s = String(slug ?? "").toLowerCase().replace(/-/g, " ");
  const t = String(title ?? "");
  if (!s || !t) return null;
  for (const k of KIND_WORDS) {
    if (k.slug.test(s) && !k.title.test(t)) return `slug "${slug}" names a ${s.match(k.slug)?.[0]} the order "${t.slice(0, 60)}" does not`;
  }
  return null;
}