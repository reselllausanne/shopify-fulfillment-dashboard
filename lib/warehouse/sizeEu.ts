/**
 * EU size of a warehouse item whose size was received in US only, from the brand size charts shared with the Shopify
 * pipeline (portable_product_upsert/size_charts.json). Used when KickDB does not know the barcode. Pure, no I/O.
 * The chart file is handed in by the application (setSizeChartFile): this module imports nothing outside itself.
 *
 * Kids sizes need the letter: Nike's youth chart lists 1C…13.5C (16…31.5) then 1Y…7Y (32…40), so « US 3.5Y » is
 * EU 35.5 and « US 7C » EU 23.5. Without a letter the name decides: (GS) = Y, (TD) = C, (PS) = C from 10 up, Y below.
 */
type Chart = { brand: string; gender: string; genderAliases?: string[]; US: string[]; EU: string[] };
export type SizeChartFile = {
  brandAliases?: Array<{ equals?: string[]; contains?: string[]; to: string }>;
  genderAliases?: Record<string, string>;
  charts: Chart[];
};

let CHART_FILE: SizeChartFile | null = null;
let CHART_BRANDS: string[] = [];
/** Wired once by the application (lib/warehouseSizeCharts.ts). Without it no chart conversion happens. */
export function setSizeChartFile(file: SizeChartFile | null): void {
  CHART_FILE = file;
  CHART_BRANDS = file ? [...new Set(file.charts.map((c) => c.brand.trim().toLowerCase()))] : [];
}

function normalizeBrand(raw: string | null | undefined): string {
  const b = String(raw ?? "").trim().toLowerCase();
  if (!b) return "";
  for (const rule of CHART_FILE?.brandAliases ?? []) {
    if ((rule.equals ?? []).some((x) => b === x)) return rule.to;
    if ((rule.contains ?? []).some((x) => b.includes(x))) return rule.to;
  }
  return b;
}

function adultChartEu(brand: string, gender: "men" | "women", us: string): string | null {
  for (const c of CHART_FILE?.charts ?? []) {
    if (c.brand.trim().toLowerCase() !== brand) continue;
    const genders = [c.gender, ...(c.genderAliases ?? [])].map((g) => CHART_FILE?.genderAliases?.[g.toLowerCase()] ?? g.toLowerCase());
    if (!genders.includes(gender)) continue;
    const i = c.US.indexOf(us);
    if (i >= 0 && i < c.EU.length) return c.EU[i];
  }
  return null;
}

const TODDLER = /\((?:TD|Toddler|Infant|Baby)\)/i;
const LITTLE = /\((?:PS|Little Kids?|Preschool)\)/i;
const KIDS = /\((?:GS|PS|TD|Kids?|Little Kids?|Big Kids?|Toddler|Infant|Baby|Preschool|Youth)\)|\bGS\b/i;
const WOMEN = /\((?:Women'?s|W|WMNS)\)|\bWMNS\b|\bwomen'?s\b/i;

/** The chart brand of an item: its brand field, else the longest chart brand named in its title. */
export function chartBrandOf(brand: string | null | undefined, name: string | null | undefined): string | null {
  for (const raw of [brand, name]) {
    const b = normalizeBrand(raw);
    if (b && CHART_BRANDS.includes(b)) return b;
  }
  const n = String(name ?? "").toLowerCase();
  // « Nike Air Jordan … », « Jordan 4 Retro … »: Jordan wins over Nike (same youth chart, other adult chart).
  if (/\bjordan\b/.test(n) && CHART_BRANDS.includes("air jordan")) return "air jordan";
  let best: string | null = null;
  for (const b of CHART_BRANDS) if (n.includes(b) && (!best || b.length > best.length)) best = b;
  return best;
}

/** Pure: EU size from a youth chart, « C » (toddler / little kids) or « Y » (big kids) part. */
export function youthChartEu(brand: string, part: "C" | "Y", us: string): string | null {
  const chart = (CHART_FILE?.charts ?? []).find(
    (c) => c.brand.trim().toLowerCase() === brand && [c.gender, ...(c.genderAliases ?? [])].some((g) => /^(youth|kids?)$/i.test(g))
  );
  if (!chart) return null;
  // The chart runs C sizes up to 13.5 then starts again at 1 for Y sizes: the drop splits it.
  let split = chart.US.findIndex((v, i) => i > 0 && Number(v) < Number(chart.US[i - 1]));
  if (split < 0) split = Number(chart.US[0]) >= 10 ? chart.US.length : 0;
  const [from, to] = part === "C" ? [0, split] : [split, chart.US.length];
  for (let i = from; i < to; i += 1) if (chart.US[i] === us) return chart.EU[i] ?? null;
  return null;
}

/**
 * Pure: the EU size a label already states (« EU 40.5 », « 40 », « 36 2/3 », « 39 1/3 ») — a supplier feed or an operator
 * wrote the size as such, only the EU field stayed empty. 16 to 50 only (never a UK 8 or a waist 32 in inches… a waist
 * label carries a letter or « W »). Ranges (socks « 38-42 ») are left alone.
 */
export function euFromLabel(label: string | null | undefined): string | null {
  const m = /^(?:eu\s*)?(\d{2})(?:(\.5)|\s*([12])\/3)?$/i.exec(String(label ?? "").trim());
  if (!m) return null;
  const n = Number(m[1]);
  if (n < 16 || n > 50) return null;
  return m[2] ? `${n}.5` : m[3] ? `${n} ${m[3]}/3` : String(n);
}

/** Pure: EU size for a US-only item (« US 8 », « US 8W », « US W 6.5 », « US 3.5Y », « US 7C »), or null. */
export function chartSizeEu(input: { brand?: string | null; name?: string | null; sizeLabel?: string | null }): string | null {
  const label = String(input.sizeLabel ?? "").trim();
  if (!/^us\b/i.test(label) && !/^\d{1,2}(?:\.5)?\s*[YC]$/i.test(label)) return null;
  const bare = label.replace(/^(?:us\s*)+/i, "").trim();
  const m = /^([MW])?\s*(\d{1,2}(?:\.5)?)\s*([YCWM])?$/i.exec(bare);
  if (!m) return null;
  const num = m[2];
  const letter = (m[3] ?? m[1] ?? "").toUpperCase();
  const name = String(input.name ?? "");
  const brand = chartBrandOf(input.brand, name);
  if (!brand) return null;
  if (letter === "Y" || letter === "C" || KIDS.test(name)) {
    const part: "C" | "Y" =
      letter === "C" || letter === "Y" ? letter : TODDLER.test(name) ? "C" : LITTLE.test(name) && Number(num) >= 10 ? "C" : "Y";
    return youthChartEu(brand, part, num);
  }
  const women = letter === "W" || WOMEN.test(name);
  return adultChartEu(brand, women ? "women" : "men", num);
}

const GARMENT = /^(?:XXS|XS|S|M|L|XL|XXL|XXXL|[2-5]XL|OS|O\/S|One Size|Taille unique)$/i;

/** A US size without its « US » prefixes: a garment size alone (« M »), anything else back under one « US ». */
function usLabel(rest: string): string | null {
  const v = rest.trim();
  if (!v) return null;
  return GARMENT.test(v) ? v : `US ${v}`;
}

/** « US US M » (KickDB apparel stored with its own « US » prefix) → « M »; « US US W 6.5 » → « US W 6.5 »; « US US » → null. */
export function cleanSizeLabel(label: string | null | undefined): string | null {
  const v = String(label ?? "").trim();
  if (!/^us\s+us\b/i.test(v)) return v || null;
  return usLabel(v.replace(/^(?:us\s*)+/i, ""));
}

/** The label of a KickDB US size: « US 8 » / « US W 6.5 » for a shoe, « M » for a garment KickDB already prefixed (« US M »). */
export function labelFromKickdbUs(sizeUs: string | null | undefined): string | null {
  return usLabel(String(sizeUs ?? "").replace(/^(?:\s*us\s*)+/i, ""));
}
