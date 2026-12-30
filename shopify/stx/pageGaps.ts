/**
 * StockX sizes their page does not have, and sizes a page no longer has.
 *
 * One such size used to hold back its whole page: the short pass reads 300 pages at most, a page with a size never
 * recorded had to be read, and this size was never recorded since it is not there. On 2026-12-30 about 6,500 pages
 * waited at every pass, prices of their other sizes included. Now the search is done once (the nightly check looks at
 * every page) and its answer kept here; the other sizes of the page go out from their record.
 */
import fs from "node:fs";
import path from "node:path";

/** Past this a size is looked for again: a nightly check that did not run must not hide a size for good. */
const KEEP_MS = 36 * 3_600_000;

export type PageGaps = Map<string, number>;

export function readGaps(file: string, now = Date.now()): PageGaps {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, number>;
    return new Map(Object.entries(raw).filter(([, at]) => typeof at === "number" && now - at < KEEP_MS));
  } catch {
    return new Map();
  }
}

export function writeGaps(file: string, gaps: PageGaps): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(Object.fromEntries(gaps)));
  fs.renameSync(`${file}.tmp`, file);
}

/** Pure: the sizes Shopify names as deleted in a refused line. One of them makes it refuse the prices of the whole page. */
export function goneVariants(line: { variants?: ReadonlyArray<{ id: string }> } | undefined, error: string | undefined): string[] {
  const out: string[] = [];
  for (const m of String(error ?? "").matchAll(/variants\.(\d+)\.id: Product variant does not exist/g)) {
    const id = line?.variants?.[Number(m[1])]?.id;
    if (id) out.push(id);
  }
  return out;
}
