/**
 * Streaming parser for the Galaxus Partner Portal "AssortmentErrors" Excel export.
 *
 * Layout seen 21 Aug -> 26 Nov 2026: sheet "Error summary" (dashboard) + sheet
 * "Assortment errors" (row 1 empty/banner, row 2 headers, data from row 3). Columns are
 * matched by (folded, multilingual) header name, never by position, so a reordered or
 * DE/FR export still parses.
 */
import { fromZonedTime } from "date-fns-tz";
import { normalizeErrorCode, foldText, supplierKeyFromProviderKey, type GalaxusErrorCode } from "./errorTaxonomy";
import { XlsxReader, type XlsxRow } from "./xlsxStream";

export type PortalErrorRow = {
  providerKey: string;
  gtin: string | null;
  supplierKey: string | null;
  manufacturerKey: string | null;
  productName: string | null;
  brand: string | null;
  category: string | null;
  errorTitle: string;
  errorCode: GalaxusErrorCode;
  description: string | null;
  actionType: string | null;
  feedField: string | null;
  errorValue: string | null;
  failureDate: Date | null;
  suggestedOrder: string | null;
  lastUpdated: Date | null;
};

type FieldName =
  | "providerKey"
  | "gtin"
  | "manufacturerKey"
  | "productName"
  | "brand"
  | "category"
  | "errorTitle"
  | "errorDescription"
  | "furtherInformation"
  | "affectedCountries"
  | "errorValue"
  | "link"
  | "feedField"
  | "actionType"
  | "failureDate"
  | "suggestedOrder"
  | "productsWithOneError"
  | "recentlyAdded"
  | "lastUpdated";

/** folded header (letters+digits only) -> field. EN / DE / FR. */
const HEADER_SYNONYMS: Record<FieldName, string[]> = {
  providerKey: ["partnerproductid", "partnerproduktid", "providerkey", "idduproduitpartenaire", "idproduitpartenaire", "partnerproduktnummer", "partnerid"],
  gtin: ["gtin", "ean"],
  manufacturerKey: ["manufacturerkey", "herstellerschlussel", "herstellerkey", "herstellernummer", "referencefabricant", "clefabricant"],
  productName: ["productname", "produktname", "nomduproduit", "produkt"],
  brand: ["brand", "marke", "marque"],
  category: ["category", "kategorie", "categorie"],
  errorTitle: ["errortitle", "fehlertitel", "titredelerreur", "titreerreur", "fehler"],
  errorDescription: ["errordescription", "fehlerbeschreibung", "descriptiondelerreur", "descriptionerreur"],
  furtherInformation: ["furtherinformation", "weiterinformationen", "weitereinformationen", "informationscomplementaires", "informationssupplementaires"],
  affectedCountries: ["affectedcountries", "betroffenelander", "paysconcernes", "payaffectes"],
  errorValue: ["errorvalue", "fehlerwert", "valeurdelerreur", "valeurerreur"],
  link: ["link", "lien"],
  feedField: ["partnerfeedfield", "partnerfeedfeld", "feedfield", "feedfeld", "champdufluxpartenaire", "champflux"],
  actionType: ["actiontype", "aktionstyp", "aktionsart", "typedaction", "typeaction"],
  failureDate: ["failuredate", "fehlerdatum", "datedelerreur", "dateerreur", "datedechec"],
  suggestedOrder: ["suggestedorder", "empfohlenereihenfolge", "vorgeschlagenereihenfolge", "ordresuggere", "ordrerecommande"],
  productsWithOneError: ["productswithoneerror", "produktemiteinemfehler", "produitsavecuneerreur"],
  recentlyAdded: ["recentlyaddedproductslast2weeks", "recentlyadded", "kurzlichhinzugefugt", "ajouterecemment"],
  lastUpdated: ["lastupdated", "zuletztaktualisiert", "dernieremiseajour", "miseajour"],
};

const REQUIRED_FIELDS: FieldName[] = ["providerKey", "errorTitle"];

function foldHeader(value: string): string {
  return foldText(value).replace(/[^a-z0-9]/g, "");
}

export type HeaderMap = Partial<Record<FieldName, number>>;

/** Returns null if the row does not look like the headers row. */
export function mapHeaderRow(cells: Map<number, string>): HeaderMap | null {
  const lookup = new Map<string, FieldName>();
  for (const [field, syns] of Object.entries(HEADER_SYNONYMS) as Array<[FieldName, string[]]>) {
    for (const s of syns) lookup.set(s, field);
  }
  const map: HeaderMap = {};
  for (const [col, raw] of cells) {
    const field = lookup.get(foldHeader(raw));
    if (field && map[field] === undefined) map[field] = col;
  }
  return REQUIRED_FIELDS.every((f) => map[f] !== undefined) ? map : null;
}

const MAX_HEADER_SCAN_ROWS = 15;

/** Excel serial date (1900 system) -> UTC Date. */
function excelSerialToDate(serial: number): Date {
  return new Date(Math.round((serial - 25569) * 86400 * 1000));
}

/**
 * Portal dates are Europe/Zurich wall-clock `dd.MM.yyyy HH:mm:ss` (EN/DE/FR export all use
 * it). Also accepts ISO strings, `yyyy-MM-dd HH:mm:ss`, `dd/MM/yyyy` and Excel serials.
 */
export function parsePortalDate(raw: string | null | undefined): Date | null {
  const s = String(raw ?? "").trim();
  if (!s) return null;
  if (/^\d+(\.\d+)?$/.test(s)) {
    const n = Number(s);
    return n > 20000 && n < 80000 ? excelSerialToDate(n) : null;
  }
  let m = /^(\d{1,2})[./](\d{1,2})[./](\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(s);
  if (m) {
    const [, d, mo, y, h = "0", mi = "0", sec = "0"] = m;
    const iso = `${y}-${mo.padStart(2, "0")}-${d.padStart(2, "0")}T${h.padStart(2, "0")}:${mi.padStart(2, "0")}:${sec.padStart(2, "0")}`;
    const out = fromZonedTime(iso, "Europe/Zurich");
    return Number.isNaN(out.getTime()) ? null : out;
  }
  m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(s);
  if (m) {
    const out = fromZonedTime(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6] ?? "00"}`, "Europe/Zurich");
    return Number.isNaN(out.getTime()) ? null : out;
  }
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Timestamp from the portal file name `2026.11.26.191437_AssortmentErrors.xlsx`.
 * It is UTC: the newest file (19:14:37) is 2 min after its max "Last updated" (20:12 Zurich = 19:12 UTC).
 */
export function reportDateFromFileName(fileName: string): Date | null {
  const m = /(\d{4})\.(\d{2})\.(\d{2})\.(\d{2})(\d{2})(\d{2})/.exec(fileName);
  if (!m) return null;
  const out = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]));
  return Number.isNaN(out.getTime()) ? null : out;
}

function cell(row: XlsxRow, col: number | undefined): string | null {
  if (col === undefined) return null;
  const v = row.cells.get(col);
  if (v === undefined) return null;
  const t = v.trim();
  return t === "" ? null : t;
}

/** Keep GTIN as digits string (Excel may deliver 8.0E+12 or drop leading zeros if numeric). */
export function cleanGtin(raw: string | null): string | null {
  if (!raw) return null;
  let s = raw.trim();
  if (/^\d+\.0+$/.test(s)) s = s.replace(/\.0+$/, "");
  if (/e\+?\d+$/i.test(s)) {
    const n = Number(s);
    if (Number.isFinite(n)) s = BigInt(Math.round(n)).toString();
  }
  s = s.replace(/^'/, "");
  return s || null;
}

export type SheetPick = { name: string; path: string; headers: HeaderMap; headerRow: number };

const ERRORS_SHEET_NAME_HINTS = /assortment|sortiment|assortiment|error|fehler|erreur/;

/** Locate the sheet holding the error rows (by name hint first, then by header content). */
export async function findErrorsSheet(reader: XlsxReader): Promise<SheetPick> {
  const ordered = [...reader.sheets].sort((a, b) => {
    const as = /summary|zusammenfassung|resume|synthese/i.test(a.name) ? 1 : 0;
    const bs = /summary|zusammenfassung|resume|synthese/i.test(b.name) ? 1 : 0;
    if (as !== bs) return as - bs;
    const ah = ERRORS_SHEET_NAME_HINTS.test(foldText(a.name)) ? 0 : 1;
    const bh = ERRORS_SHEET_NAME_HINTS.test(foldText(b.name)) ? 0 : 1;
    return ah - bh;
  });
  for (const sheet of ordered) {
    let scanned = 0;
    for await (const row of reader.rows(sheet.path)) {
      const headers = mapHeaderRow(row.cells);
      if (headers) return { name: sheet.name, path: sheet.path, headers, headerRow: row.rowNumber };
      scanned += 1;
      if (scanned >= MAX_HEADER_SCAN_ROWS) break;
    }
  }
  throw new Error(
    `no sheet with an "Assortment errors" header row found (sheets: ${reader.sheets.map((s) => s.name).join(", ")})`
  );
}

export type ParsedSummary = { sheet: string; rows: string[][] };

/** "Error summary" dashboard sheet -> compact rows of non-empty cells (informational). */
export async function readSummarySheet(reader: XlsxReader, excludePath: string): Promise<ParsedSummary | null> {
  const sheet = reader.sheets.find((s) => s.path !== excludePath && /summary|zusammenfassung|resume|synthese/i.test(s.name));
  if (!sheet) return null;
  const rows: string[][] = [];
  for await (const row of reader.rows(sheet.path)) {
    const cols = [...row.cells.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v.trim()).filter(Boolean);
    if (cols.length) rows.push(cols);
    if (rows.length >= 80) break;
  }
  return { sheet: sheet.name, rows };
}

export type ParseOptions = {
  /** called for each error row; keep it cheap, rows are streamed */
  onRow: (row: PortalErrorRow) => void | Promise<void>;
};

export type ParseResult = {
  sheetName: string;
  headerRow: number;
  rowCount: number;
  skippedRows: number;
  maxLastUpdated: Date | null;
  summary: ParsedSummary | null;
  /** header fields that were not found (informational) */
  missingFields: string[];
};

export async function parseAssortmentErrorsXlsx(filePath: string, opts: ParseOptions): Promise<ParseResult> {
  const reader = await XlsxReader.open(filePath);
  try {
    const pick = await findErrorsSheet(reader);
    const h = pick.headers;
    let rowCount = 0;
    let skippedRows = 0;
    let maxLastUpdated: Date | null = null;
    for await (const row of reader.rows(pick.path)) {
      if (row.rowNumber <= pick.headerRow) continue;
      const providerKey = cell(row, h.providerKey);
      const errorTitle = cell(row, h.errorTitle);
      if (!providerKey || !errorTitle) {
        skippedRows += 1;
        continue;
      }
      const description = cell(row, h.errorDescription);
      const feedField = cell(row, h.feedField);
      const lastUpdated = parsePortalDate(cell(row, h.lastUpdated));
      if (lastUpdated && (!maxLastUpdated || lastUpdated > maxLastUpdated)) maxLastUpdated = lastUpdated;
      const parsed: PortalErrorRow = {
        providerKey,
        gtin: cleanGtin(cell(row, h.gtin)),
        supplierKey: supplierKeyFromProviderKey(providerKey),
        manufacturerKey: cell(row, h.manufacturerKey),
        productName: cell(row, h.productName),
        brand: cell(row, h.brand),
        category: cell(row, h.category),
        errorTitle,
        errorCode: normalizeErrorCode({ title: errorTitle, description, feedField }),
        description,
        actionType: cell(row, h.actionType),
        feedField,
        errorValue: cell(row, h.errorValue),
        failureDate: parsePortalDate(cell(row, h.failureDate)),
        suggestedOrder: cell(row, h.suggestedOrder),
        lastUpdated,
      };
      rowCount += 1;
      await opts.onRow(parsed);
    }
    const summary = await readSummarySheet(reader, pick.path).catch(() => null);
    const missingFields = (Object.keys(HEADER_SYNONYMS) as FieldName[]).filter((f) => h[f] === undefined);
    return { sheetName: pick.name, headerRow: pick.headerRow, rowCount, skippedRows, maxLastUpdated, summary, missingFields };
  } finally {
    reader.dispose();
  }
}
