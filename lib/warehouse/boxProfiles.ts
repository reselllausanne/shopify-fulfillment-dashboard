/**
 * W-50 — box formats and the rule engine that assigns one at reception. Pure (no database, no React):
 * used by the server (receiving, putaway) and the screens (labels, badges).
 *
 *  - A PAIR carries a format: STANDARD | LARGE | SMALL | OTHER.
 *  - A LEVEL accepts one format, or ANY.
 *  - A rule (brand / name / size) assigns a format to an item; the operator can always override it.
 */

export const BOX_PROFILES = ["STANDARD", "LARGE", "SMALL", "OTHER"] as const;
export type BoxProfile = (typeof BOX_PROFILES)[number];
export const LEVEL_PROFILES = [...BOX_PROFILES, "ANY"] as const;
export type LevelProfile = (typeof LEVEL_PROFILES)[number];

/** Full name of a format (screens). */
export const BOX_PROFILE_LABEL: Record<string, string> = {
  STANDARD: "Standard",
  LARGE: "Grande boîte",
  SMALL: "Petite boîte",
  OTHER: "Autre (hors chaussures)",
  ANY: "Tous formats",
};
/** Short label for a level cell; STANDARD and ANY (the normal case) show nothing. */
export const LEVEL_BADGE: Record<string, string | null> = { STANDARD: null, ANY: null, LARGE: "Grande", SMALL: "Petite", OTHER: "Autre" };
/** Lower-case form used inside sentences (« Aucun niveau Petite boîte … »). */
export const boxProfileLabel = (p: string): string => BOX_PROFILE_LABEL[p] ?? p;

export function isBoxProfile(v: unknown): v is BoxProfile {
  return typeof v === "string" && (BOX_PROFILES as readonly string[]).includes(v);
}
export function isLevelProfile(v: unknown): v is LevelProfile {
  return typeof v === "string" && (LEVEL_PROFILES as readonly string[]).includes(v);
}

/** French labels are accepted too, so a hand-typed import or a spoken « grande » still lands on the right value. */
const ALIASES: Record<string, LevelProfile> = {
  STANDARD: "STANDARD",
  NORMAL: "STANDARD",
  LARGE: "LARGE",
  GRANDE: "LARGE",
  BIG: "LARGE",
  SMALL: "SMALL",
  PETITE: "SMALL",
  OTHER: "OTHER",
  AUTRE: "OTHER",
  SPECIAL: "OTHER",
  ANY: "ANY",
  TOUS: "ANY",
};
/** Normalise a format typed or sent by a client; `null` when it is not a known format. */
export function parseProfile(value: string | null | undefined, allowAny: boolean): LevelProfile | null {
  const v = String(value ?? "").trim().toUpperCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const p = ALIASES[v];
  if (!p) return null;
  return p === "ANY" && !allowAny ? null : p;
}

// ───────────────────────────── Item facts ─────────────────────────────

export type BoxItemFacts = {
  brand?: string | null;
  name?: string | null;
  styleCode?: string | null;
  colorway?: string | null;
  sizeSystem?: string | null;
  sizeLabel?: string | null;
  sizeEu?: string | null;
  sizeUs?: string | null;
};

/** Lower-case, accent-free, single-spaced text for « contains » matching (Pokémon = pokemon). */
export function fold(text: string | null | undefined): string {
  return String(text ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/** First number of a size text: « 42 », « 42,5 », « EU 46 », « 42 2/3 » (= 42.7). */
export function parseSizeNumber(raw: string | null | undefined): number | null {
  const m = /(\d{1,2}(?:[.,]\d+)?)(?:\s+(\d)\s*\/\s*(\d))?/.exec(String(raw ?? ""));
  if (!m) return null;
  let n = Number(m[1].replace(",", "."));
  if (m[2] && m[3] && Number(m[3]) > 0) n += Number(m[2]) / Number(m[3]);
  return Number.isFinite(n) ? n : null;
}

/** Smallest / largest plausible EU shoe size. Anything outside is a US size or a typo: ignored, never trusted. */
const EU_MIN = 15;
const EU_MAX = 60;
/** US men's size → EU: US 12 ≈ EU 46 (Nike / adidas charts). Only used when no EU size is known. */
const US_TO_EU_OFFSET = 34;

export type EuSize = { value: number; approx: boolean };

export function euSizeOf(f: BoxItemFacts): EuSize | null {
  const inRange = (n: number | null): n is number => n !== null && n >= EU_MIN && n <= EU_MAX;
  const eu = parseSizeNumber(f.sizeEu);
  if (inRange(eu)) return { value: eu, approx: false };
  const system = fold(f.sizeSystem);
  const label = parseSizeNumber(f.sizeLabel);
  // A bare « 42 » (manual item, no system) or an explicit EU label: the number is an EU size.
  if ((system === "" || system === "eu") && inRange(label)) return { value: label, approx: false };
  if (/\beu\b/i.test(String(f.sizeLabel ?? "")) && inRange(label)) return { value: label, approx: false };
  const us = parseSizeNumber(f.sizeUs) ?? (system === "us" ? label : null);
  if (us !== null && us >= 3.5 && us <= 18) return { value: Math.round((us + US_TO_EU_OFFSET) * 2) / 2, approx: true };
  return null;
}

/** Alphabetic tokens of a size label, upper-case: « 10.5C » → [C], « 4Y » → [Y], « GS » → [GS], « M 9 » → [M]. */
export function sizeTokensOf(f: BoxItemFacts): Set<string> {
  const out = new Set<string>();
  for (const text of [f.sizeLabel, f.sizeUs, f.sizeEu]) {
    for (const m of String(text ?? "").toUpperCase().matchAll(/[A-Z]+/g)) out.add(m[0]);
  }
  return out;
}

// ───────────────────────────── Rules ─────────────────────────────

export type BoxRuleDef = {
  id: string;
  siteId?: string | null;
  priority: number;
  label?: string | null;
  brandContains?: string | null;
  nameContains?: string | null;
  sizeEuMin?: number | null;
  sizeEuMax?: number | null;
  sizeTokens?: string | null;
  profile: string;
  active?: boolean;
};

const parts = (v: string | null | undefined): string[] =>
  String(v ?? "")
    .split(",")
    .map((x) => fold(x))
    .filter(Boolean);

export function hasCriteria(r: Pick<BoxRuleDef, "brandContains" | "nameContains" | "sizeEuMin" | "sizeEuMax" | "sizeTokens">): boolean {
  return (
    parts(r.brandContains).length > 0 ||
    parts(r.nameContains).length > 0 ||
    (r.sizeEuMin !== null && r.sizeEuMin !== undefined) ||
    (r.sizeEuMax !== null && r.sizeEuMax !== undefined) ||
    String(r.sizeTokens ?? "").trim() !== ""
  );
}

/** Human description of what a rule tests (screens, reasons). */
export function describeRule(r: BoxRuleDef): string {
  const bits: string[] = [];
  const brand = parts(r.brandContains);
  const name = parts(r.nameContains);
  if (brand.length) bits.push(`marque contient « ${brand.join(" / ")} »`);
  if (name.length) bits.push(`nom contient « ${name.join(" / ")} »`);
  const min = r.sizeEuMin ?? null;
  const max = r.sizeEuMax ?? null;
  if (min !== null && max !== null) bits.push(`pointure ${min} à ${max}`);
  else if (min !== null) bits.push(`pointure ≥ ${min}`);
  else if (max !== null) bits.push(`pointure ≤ ${max}`);
  const tokens = String(r.sizeTokens ?? "").split(",").map((t) => t.trim().toUpperCase()).filter(Boolean);
  if (tokens.length) bits.push(`pointure marquée ${tokens.join(" / ")}`);
  return bits.join(" et ");
}

/** Returns `true` when every filled criterion of the rule holds for the item. Missing data never matches a criterion. */
export function ruleMatches(r: BoxRuleDef, f: BoxItemFacts, eu: EuSize | null = euSizeOf(f), tokens: Set<string> = sizeTokensOf(f)): boolean {
  if (r.active === false || !hasCriteria(r)) return false;
  const brandAlts = parts(r.brandContains);
  if (brandAlts.length) {
    const brand = fold(f.brand);
    if (!brand || !brandAlts.some((a) => brand.includes(a))) return false;
  }
  const nameAlts = parts(r.nameContains);
  if (nameAlts.length) {
    const name = fold(f.name);
    if (!name || !nameAlts.some((a) => name.includes(a))) return false;
  }
  const min = r.sizeEuMin ?? null;
  const max = r.sizeEuMax ?? null;
  if (min !== null || max !== null) {
    if (!eu) return false;
    if (min !== null && eu.value < min) return false;
    if (max !== null && eu.value > max) return false;
  }
  const wanted = String(r.sizeTokens ?? "").split(",").map((t) => t.trim().toUpperCase()).filter(Boolean);
  if (wanted.length && !wanted.some((t) => tokens.has(t))) return false;
  return true;
}

export type BoxProfileResolution = {
  profile: BoxProfile;
  /** RULE = a rule matched; DEFAULT = nothing matched (STANDARD). */
  source: "RULE" | "DEFAULT";
  ruleId: string | null;
  /** « Pointure ≥ 46 » — what the screen shows after « règle : ». */
  reason: string;
};

/**
 * First matching rule in priority order (a site rule beats a global one at equal priority).
 * Never throws: an item without brand, name or size just falls back to STANDARD.
 */
export function resolveBoxProfile(rules: BoxRuleDef[], f: BoxItemFacts, siteId?: string | null): BoxProfileResolution {
  const eu = euSizeOf(f);
  const tokens = sizeTokensOf(f);
  const ordered = rules
    .filter((r) => r.active !== false && (!r.siteId || r.siteId === siteId))
    .sort((a, b) => a.priority - b.priority || Number(Boolean(b.siteId)) - Number(Boolean(a.siteId)) || (a.id < b.id ? -1 : 1));
  for (const r of ordered) {
    if (!isBoxProfile(r.profile) || !ruleMatches(r, f, eu, tokens)) continue;
    const approx = eu?.approx && (r.sizeEuMin !== null && r.sizeEuMin !== undefined ? true : r.sizeEuMax !== null && r.sizeEuMax !== undefined);
    const base = r.label?.trim() || describeRule(r);
    return { profile: r.profile, source: "RULE", ruleId: r.id, reason: approx ? `${base} (équivalent US)` : base };
  }
  return { profile: "STANDARD", source: "DEFAULT", ruleId: null, reason: "aucune règle ne s'applique" };
}

/** « Format : Grande boîte (règle : pointure ≥ 46) » */
export function formatLine(res: Pick<BoxProfileResolution, "profile" | "source" | "reason">): string {
  return res.source === "RULE" ? `Format : ${boxProfileLabel(res.profile)} (règle : ${res.reason})` : `Format : ${boxProfileLabel(res.profile)} (${res.reason})`;
}

/** The default rules (the migration seeds the same list; `seedKey` makes both idempotent). */
export type DefaultBoxRule = Omit<BoxRuleDef, "id"> & { seedKey: string };
export const DEFAULT_BOX_RULES: DefaultBoxRule[] = [
  { seedKey: "kids-label", priority: 10, label: "Pointure enfant (PS/TD/GS/C/K/Y…)", sizeTokens: "PS,TD,GS,C,K,Y,KIDS,JR", profile: "SMALL" },
  { seedKey: "eu-le-35", priority: 20, label: "Pointure ≤ 35", sizeEuMax: 35, profile: "SMALL" },
  { seedKey: "eu-ge-46", priority: 30, label: "Pointure ≥ 46", sizeEuMin: 46, profile: "LARGE" },
  { seedKey: "yeezy-brand", priority: 40, label: "Yeezy (marque)", brandContains: "yeezy", profile: "LARGE" },
  { seedKey: "yeezy-name", priority: 41, label: "Yeezy (nom)", nameContains: "yeezy", profile: "LARGE" },
  { seedKey: "birkenstock-brand", priority: 50, label: "Birkenstock (marque)", brandContains: "birkenstock", profile: "SMALL" },
  { seedKey: "birkenstock-name", priority: 51, label: "Birkenstock (nom)", nameContains: "birkenstock", profile: "SMALL" },
  { seedKey: "pokemon-brand", priority: 60, label: "Pokémon / cartes (marque)", brandContains: "pokemon", profile: "OTHER" },
  { seedKey: "pokemon-name", priority: 61, label: "Pokémon / cartes (nom)", nameContains: "pokemon,tcg", profile: "OTHER" },
];
