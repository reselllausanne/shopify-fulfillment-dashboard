import { classifyGalaxusProductKind, isFootwearKind } from "@/galaxus/exports/productClassification";
import { parseSupplierKeyFromVariantId } from "@/galaxus/exports/supplierKey";

/**
 * European size of a NER shoe whose size field holds a bare UK or US number ("8.5", "11K").
 *
 * Until 30.12.2026 every such number was read as a US size. Puma, adidas and Salewa write UK sizes there: a Puma "9.5" went
 * out as 42.5 and is a 44. Compared with the same barcodes at StockX, 283 pairs of Puma and adidas out of 283 were wrong,
 * and half of the Under Armour women's shoes went out in the men's chart.
 *
 * Proofs used; a size without proof is not sent and the shoe is not put on sale:
 *  1. the brand's UK chart, holding only values read in the shop's article codes or at StockX. "K" is a child's size and a
 *     number without it never is: a children's Puma runs 10K … 13K, 1, 1.5, 2, 2.5 (35);
 *  2. the shop's own article code when it ends with the European size ("ner:6010464-600-39", size "8"). It agrees with the
 *     same barcode at StockX 141 times out of 153. It is wrong on a few children's Puma ("2.5" as 18.5), hence the chart first;
 *  3. for Under Armour (US sizes), the chart of the model: men or women.
 */
export type NerShoeSizeInput = {
  sizeRaw?: string | null;
  supplierVariantId?: string | null;
  brand?: string | null;
  title?: string | null;
};

const BARE_SIZE_RE = /^(1[0-5]|[1-9])(?:[.,](5)| 1\/(2))?\s?(K|WIDE ?FIT)?$/i;
const CODE_SIZE_RE = /-(\d{2})(?:[.,](5)|[- ]([12])\/3)?$/;
const CODE_RANGE_RE = /-(\d{2})-(\d{2})$/;
/** "-3823" is 38 2/3, "-4113" is 41 1/3, "-3912" is 39 1/2. */
const CODE_GLUED_RE = /-(\d{2})([12])([23])$/;

/** The European size at the end of the shop's article code, null when the code ends with something else. */
export function euSizeFromNerCode(supplierVariantId: string | null | undefined, sizeRaw: string | null | undefined): string | null {
  const code = String(supplierVariantId ?? "").trim();
  const range = CODE_RANGE_RE.exec(code);
  if (range) {
    const [from, to] = [Number(range[1]), Number(range[2])];
    if (from >= 16 && to <= 52 && to > from && to - from <= 4) return `${from}-${to}`;
  }
  const glued = CODE_GLUED_RE.exec(code);
  if (glued && Number(glued[1]) >= 16 && Number(glued[1]) <= 52 && `${glued[2]}${glued[3]}` !== "22") {
    return glued[3] === "2" ? `${glued[1]}.5` : `${glued[1]} ${glued[2]}/3`;
  }
  const m = CODE_SIZE_RE.exec(code);
  if (!m) return null;
  const whole = Number(m[1]);
  if (whole < 16 || whole > 52 || m[1] === String(sizeRaw ?? "").trim()) return null;
  return m[2] ? `${m[1]}.5` : m[3] ? `${m[1]} ${m[3]}/3` : m[1]!;
}

type Chart = Record<string, string>;
const chart = (text: string): Chart => Object.fromEntries(text.split(", ").map((pair) => pair.split("=") as [string, string]));

const OBERALP = chart(
  "3=35, 3.5=36, 4=36.5, 4.5=37, 5=38, 5.5=38.5, 6=39, 6.5=40, 7=40.5, 7.5=41, 8=42, 8.5=42.5, 9=43, 9.5=44, 10=44.5, 10.5=45, 11=46, " +
    "11.5=46.5, 12=47, 13=48.5"
);
/** The scale in thirds of adidas, also used by Haglöfs, Millet and Mavic (read in their codes, "-3823" with size 5.5). */
const THIRDS =
  "4=36 2/3, 4.5=37 1/3, 5=38, 5.5=38 2/3, 6=39 1/3, 6.5=40, 7=40 2/3, 7.5=41 1/3, 8=42, 8.5=42 2/3, 9=43 1/3, 9.5=44, 10=44 2/3, " +
  "10.5=45 1/3, 11=46, 11.5=46 2/3, 12=47 1/3, 12.5=48, 13=48 2/3";

/** UK sizes; "K" is a child's. Only values seen on real articles. */
const UK_CHARTS: Record<string, Chart> = {
  adidas: chart(
    "4K=20, 5K=21, 5.5K=22, 6K=23, 6.5K=23.5, 7K=24, 7.5K=25, 8K=25.5, 8.5K=26, 9K=26.5, 9.5K=27, 10K=28, 10.5K=28.5, 11K=29, 11.5K=30, " +
      "12K=30.5, 12.5K=31, 13K=31.5, 13.5K=32, 1=33, 1.5=33.5, 2=34, 2.5=35, 3=35.5, 3.5=36, " +
      `${THIRDS}, 13.5=49 1/3, 14=50, 14.5=50 2/3, 15=51 1/3`
  ),
  puma: chart(
    "4K=20, 4.5K=21, 5K=22, 6K=23, 7K=24, 8K=25, 8.5K=26, 9K=27, 10K=28, 11K=29, 11.5K=30, 12K=31, 12.5K=31.5, 13K=32, " +
      "1=33, 1.5=34, 2=34.5, 2.5=35, 3=35.5, 3.5=36, 4=37, 4.5=37.5, 5=38, 5.5=38.5, 6=39, 6.5=40, 7=40.5, 7.5=41, 8=42, 8.5=42.5, " +
      "9=43, 9.5=44, 10=44.5, 10.5=45, 11=46, 11.5=46.5, 12=47, 13=48.5, 14=49.5, 15=51"
  ),
  salewa: OBERALP,
  dynafit: OBERALP,
  garmont: chart(
    "4.5=37.5, 5=38, 5.5=39, 6=39.5, 6.5=40, 7=41, 7.5=41.5, 8=42, 8.5=42.5, 9=43, 9.5=44, 10=44.5, 10.5=45, 11=46, 11.5=46.5"
  ),
  millet: chart(THIRDS),
  haglöfs: chart(THIRDS),
  mavic: chart(THIRDS),
  // Socks numbered by the maker
  "x-socks": chart("1=35-38, 2=39-41, 3=42-44, 4=45-47"),
};

const UNDER_ARMOUR = {
  kids: chart("5K=21, 6K=22, 7K=23.5, 8K=25, 9K=26"),
  men: chart(
    "3.5=35.5, 4=36, 4.5=36.5, 5=37.5, 5.5=38, 6=38.5, 6.5=39, 7=40, 7.5=40.5, 8=41, 8.5=42, 9=42.5, 9.5=43, 10=44, 10.5=44.5, 11=45, " +
      "11.5=45.5, 12=46, 12.5=47, 13=47.5, 14=48.5, 15=49.5"
  ),
  women: chart(
    "5=35.5, 5.5=36, 6=36.5, 6.5=37.5, 7=38, 7.5=38.5, 8=39, 8.5=40, 9=40.5, 9.5=41, 10=42, 10.5=42.5, 11=43, 11.5=44, 12=44.5"
  ),
};

/**
 * Under Armour models by chart, 30.12.2026: read in the article codes and at StockX, never one against the other. The last
 * ones of each list come from the sizes sold: a women's model runs from 5 to 12, a men's one from 7 to 15. The shop's own
 * gender field says "men" for nearly all of them.
 */
const UNDER_ARMOUR_WOMEN = new Set(
  ("3027007 3027342 3027524 3028095 3028405 3028569 6000017 6000760 6003014 6005796 6005798 6005927 6006031 6006718 6006720 6006724 " +
    "6007038 6007142 6007532 6007533 6007575 6009108 6009828 6010216 6010414 6010460 6010464 6011634 6014418 6014709 6014812 " +
    "6007184 6015037").split(" ")
);
const UNDER_ARMOUR_MEN = new Set(
  ("3025573 3026727 3027000 3027341 3027381 3027382 3027383 3028076 3028094 3028371 3028375 3028513 3028732 6000007 6001587 6005797 " +
    "6005926 6006030 6006300 6006717 6006719 6006723 6006905 6006914 6006922 6007183 6007528 6007537 6009107 6009218 6009398 6009827 " +
    "6010212 6010383 6010413 6010433 6010436 6010459 6010462 6010472 6010475 6010482 6011025 6011026 6011293 6011484 6011633 6013478 " +
    "6014404 6014417 6014708 6016186 3028378 6005795 6007037 6007527 6010214 6010795 6011642").split(" ")
);
const WOMEN_RE = /\b(?:w|wmns|wns|women'?s?|damen|femme)\b/i;
const MEN_RE = /\b(?:men'?s?|mens|herren|homme|gs|bgs|grade school|4e)\b/i;

function underArmourSize(size: string, input: NerShoeSizeInput): string | null {
  if (size.endsWith("K")) return UNDER_ARMOUR.kids[size] ?? null;
  const title = String(input.title ?? "");
  const model = /^ner:(\d{7})(?:-|$)/i.exec(String(input.supplierVariantId ?? ""))?.[1] ?? "";
  if (/\bb?ps\b/i.test(title)) return null; // small children: "2" may be a youth or a toddler size
  if (UNDER_ARMOUR_WOMEN.has(model) || (!UNDER_ARMOUR_MEN.has(model) && WOMEN_RE.test(title))) return UNDER_ARMOUR.women[size] ?? null;
  // The women's chart stops at 12 and starts at 5.
  if (UNDER_ARMOUR_MEN.has(model) || MEN_RE.test(title) || Number(size) > 12 || Number(size) < 5) return UNDER_ARMOUR.men[size] ?? null;
  return null;
}

/** Puma goalkeeper gloves carry no noun ("Ultra Match RC", "Future Ultimate NC"): their article number starts with 04. Balls, socks: 5 and up. */
const PUMA_NOT_SHOE_RE = /^ner:(?:04\d{4}|[5-9]\d{5})(?:-|$)/i;

/** Sold in shoe sizes, but not a shoe. */
const SHOE_PART_RE = /\b(?:out|in|mid)?soles?\b|\bfootbeds?\b|\blaces\b|\bovershoes?\b/i;

/**
 * undefined: this rule has nothing to say (European size already, or a brand whose numbers stay read as before);
 * null: a UK or US number we cannot turn into a European size with certainty.
 */
export function nerShoeSizeEu(input: NerShoeSizeInput): string | null | undefined {
  const raw = String(input.sizeRaw ?? "").replace(/\s+/g, " ").trim();
  const m = BARE_SIZE_RE.exec(raw);
  if (!m) return undefined;
  const brand = String(input.brand ?? "").trim().toLowerCase();
  if (SHOE_PART_RE.test(String(input.title ?? ""))) return undefined;
  if (brand === "puma" && PUMA_NOT_SHOE_RE.test(String(input.supplierVariantId ?? "").trim())) return undefined;
  const size = `${m[1]}${m[2] || m[3] ? ".5" : ""}${/^k$/i.test(m[4] ?? "") ? "K" : ""}`;
  const uk = UK_CHARTS[brand.startsWith("adidas") ? "adidas" : brand];
  const fromCode = euSizeFromNerCode(input.supplierVariantId, raw);
  if (uk) return uk[size] ?? fromCode;
  if (fromCode) return fromCode;
  return brand === "under armour" ? underArmourSize(size, input) : undefined;
}

/**
 * The size a feed row goes out with: the European one for a NER shoe, the shop's own text for everything else.
 * unproven: a shoe whose UK or US number we cannot convert; it leaves without a size and must not be on sale.
 */
export function feedSizeOf(input: NerShoeSizeInput): { size: string | null; converted: boolean; unproven: boolean } {
  const raw = input.sizeRaw ?? null;
  const asIs = { size: raw, converted: false, unproven: false };
  if (parseSupplierKeyFromVariantId(String(input.supplierVariantId ?? "")) !== "ner") return asIs;
  const eu = nerShoeSizeEu(input);
  if (eu === undefined) return asIs;
  const kind = classifyGalaxusProductKind({ title: input.title, brand: input.brand, sizeRaw: raw, supplierKey: "ner" });
  const worn = isFootwearKind(kind) || (kind === "sport_socks" && String(input.brand ?? "").trim().toLowerCase() === "x-socks");
  if (!worn) return asIs; // gloves in 9, clothes in UK 12…
  return { size: eu, converted: eu !== null, unproven: eu === null };
}
