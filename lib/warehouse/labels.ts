import bwipjs from "bwip-js";

/**
 * Label rendering — pure, deterministic, no I/O.
 *
 * One layout (primitives in millimetres) feeds two outputs with the SAME data:
 *   - a vector PDF at exact media size (sent to the station printer through the existing QZ chain,
 *     or downloaded as the manual fallback);
 *   - an SVG preview for the screen.
 * The QR encodes only the registered text (`<uuid>-<site>` or the location code): no URL, no
 * domain, no rack address on a pair label.
 */

export type PairLabelPayload = {
  kind: "PAIR";
  code: string;
  unitId: string;
  title: string;
  sizeLabel: string | null;
  styleCode: string | null;
  /** W-52: 3-letter depositor code (A-Z), printed small in the bottom corner. Not part of the QR. Absent = nothing printed. */
  depositorCode?: string | null;
  isReprint?: boolean;
};
/** One label for a box of identical pieces: the QR is the box code, the pieces carry none. */
export type CaseLabelPayload = {
  kind: "CASE";
  code: string;
  title: string;
  sizeLabel: string | null;
  /** Never printed: the box is permanent and its content changes. Kept for jobs queued before. */
  quantity?: number;
  depositorCode?: string | null;
  isReprint?: boolean;
};
/** Size worth printing on a box label: a bare size system (« US US ») is no size. */
export function caseSizeText(sizeLabel: string | null | undefined): string | null {
  const raw = String(sizeLabel ?? "").trim();
  const rest = raw.replace(/\b(US|EU|UK|FR|IT|JP|CM|INT)\b/gi, "").trim();
  return rest ? raw : null;
}
export type LocationLabelPayload = { kind: "LOCATION"; code: string; shortCode: string; locationKind: string };
export type TestLabelPayload = { kind: "TEST"; text: string; stationCode: string; printerName: string };
/**
 * A finished PDF made elsewhere (carrier label, SSCC, delivery note): printed as it is, never re-drawn.
 * Kept in the job so a reprint or a late agent prints exactly the same file.
 */
export type FileLabelPayload = { kind: "FILE"; title: string; pdfBase64: string };
export type DrawnLabelPayload = PairLabelPayload | CaseLabelPayload | LocationLabelPayload | TestLabelPayload;
export type LabelPayload = DrawnLabelPayload | FileLabelPayload;

export const LABEL_PROFILES = {
  PAIR: { widthMm: 50, heightMm: 30 },
  LOCATION: { widthMm: 50, heightMm: 30 },
  TEST: { widthMm: 50, heightMm: 30 },
  /** Reserved for the existing carrier circuit (not printed by this module in lot 1). */
  SHIPPING: { widthMm: 102, heightMm: 150 },
} as const;

type Rect = { x: number; y: number; w: number; h: number };
type Text = { x: number; y: number; sizePt: number; text: string; bold: boolean };
export type LabelLayout = { widthMm: number; heightMm: number; rects: Rect[]; texts: Text[] };

const MM_PER_PT = 25.4 / 72;

/** Helvetica-Bold advance widths (AFM, 1/1000 em). Exact widths let small bold text fill the label without overflow. */
const BOLD_AFM: Record<string, number> = {
  " ": 278, "!": 333, '"': 474, "#": 556, $: 556, "%": 889, "&": 722, "'": 238, "(": 333, ")": 333, "*": 389, "+": 584, ",": 278, "-": 333, ".": 278, "/": 278,
  "0": 556, "1": 556, "2": 556, "3": 556, "4": 556, "5": 556, "6": 556, "7": 556, "8": 556, "9": 556, ":": 333, ";": 333, "<": 584, "=": 584, ">": 584, "?": 611, "@": 975,
  A: 722, B: 722, C: 722, D: 722, E: 667, F: 611, G: 778, H: 722, I: 278, J: 556, K: 722, L: 611, M: 833, N: 722, O: 778, P: 667, Q: 778, R: 722, S: 667, T: 611, U: 722, V: 667, W: 944, X: 667, Y: 667, Z: 611,
  "[": 333, "\\": 278, "]": 333, "^": 584, _: 556, "`": 333,
  a: 556, b: 611, c: 556, d: 611, e: 556, f: 333, g: 611, h: 611, i: 278, j: 278, k: 556, l: 278, m: 889, n: 611, o: 611, p: 611, q: 611, r: 389, s: 556, t: 333, u: 611, v: 556, w: 778, x: 556, y: 556, z: 500,
  "\u00b7": 278, "\u00e9": 556, "\u00c9": 667, "\u2026": 1000,
};
/** Width in em of bold Helvetica text (unknown glyphs counted wide, 0.78). */
const boldWidthEm = (text: string) => [...text].reduce((w, ch) => w + (BOLD_AFM[ch] ?? 780) / 1000, 0);
const boldWidthMm = (text: string, sizePt: number) => boldWidthEm(text) * sizePt * MM_PER_PT;
/** Largest bold size (pt, 0.1 steps) at which `text` fits `maxMm`, clamped to [minPt, maxPt]. */
function fitBoldSize(text: string, maxMm: number, maxPt: number, minPt: number): number {
  const size = maxMm / (Math.max(0.1, boldWidthEm(text)) * MM_PER_PT);
  return Math.max(minPt, Math.min(maxPt, Math.floor(size * 10) / 10));
}
/** Truncate (with an ellipsis) until the bold text fits. */
function fitBold(text: string, sizePt: number, maxMm: number): string {
  if (boldWidthMm(text, sizePt) <= maxMm) return text;
  let t = text;
  while (t.length > 1 && boldWidthMm(`${t}\u2026`, sizePt) > maxMm) t = t.slice(0, -1);
  return `${t}\u2026`;
}

/** Latin-1 printable text only (base-14 PDF font); anything else becomes "?". */
function sanitize(text: string): string {
  return String(text ?? "")
    .normalize("NFC")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[^\x20-\x7e\xa0-\xff…]/g, "?");
}

export function qrMatrix(text: string): { size: number; dark: boolean[] } {
  const raw = (bwipjs as any).raw("qrcode", text, { eclevel: "Q" });
  const m = Array.isArray(raw) ? raw[0] : raw;
  if (!m?.pixs || m.pixx !== m.pixy) throw new Error("QR generation failed");
  return { size: m.pixx as number, dark: (m.pixs as number[]).map((v) => v === 1) };
}

function qrRects(text: string, x: number, y: number, sideMm: number): Rect[] {
  const { size, dark } = qrMatrix(text);
  // 4-module quiet zone inside the reserved square.
  const module = sideMm / (size + 8);
  const rects: Rect[] = [];
  for (let row = 0; row < size; row += 1) {
    let runStart = -1;
    for (let col = 0; col <= size; col += 1) {
      const on = col < size && dark[row * size + col];
      if (on && runStart < 0) runStart = col;
      if (!on && runStart >= 0) {
        // Merge horizontal runs: fewer objects, no hairline gaps between modules.
        rects.push({ x: x + (4 + runStart) * module, y: y + (4 + row) * module, w: (col - runStart) * module, h: module });
        runStart = -1;
      }
    }
  }
  return rects;
}

/** Dot pitch of the target printer (203 dpi): QR modules are a whole number of dots so they print crisp. */
const DOT_MM = 25.4 / 203;

/**
 * QR placed by its DARK area (the quiet zone is the white around it, shared with the label edge and the
 * text column). Module = `dots` printer dots (reduced if the symbol would exceed `maxDarkMm`).
 * Returns the rects, the dark side and the module size.
 */
function qrDark(text: string, darkX: number, centerY: number, dots: number, maxDarkMm: number) {
  const { size } = qrMatrix(text);
  let d = dots;
  while (d > 4 && size * d * DOT_MM > maxDarkMm) d -= 1;
  const module = d * DOT_MM;
  const side = size * module;
  const rects = qrRects(text, darkX - 4 * module, centerY - side / 2 - 4 * module, side + 8 * module);
  return { rects, side, module };
}

/** W-52 depositor code on the pair label: size (pt) and distance of its baseline from the bottom edge (mm). */
export const DEPOSITOR_CODE_PT = 7;
const DEPOSITOR_CODE_BOTTOM_MM = 3;

const stripZeros = (v: string) => (/^\d+$/.test(v) ? String(Number(v)) : v);

/**
 * Human reading lines for a shelf/rack label ("Secteur A · Rangée 1" / "Rack 1 · Étage 1").
 * Parsed from the full code (CH01-A-R01-T01-N01), else from the short code (A-01-01-1); leading zeros stripped.
 * Row is kept: A-01-01-1 and A-02-01-1 must not read the same. Returns [] when not a rack/level
 * (receiving, cart, zones, free-form codes): the caller falls back to the kind word.
 */
export function locationReadingLines(payload: { code: string; shortCode: string; locationKind: string }): string[] {
  const kind = String(payload.locationKind ?? "").toLowerCase();
  const isLevel = kind === "niveau" || kind === "level";
  const isRack = kind === "rack";
  if (!isLevel && !isRack) return [];
  let sector: string | undefined;
  let row: string | undefined;
  let rack: string | undefined;
  let level: string | undefined;
  const c = /-([A-Z0-9]{1,6})-R(\d+)-T(\d+)(?:-N(\d+))?$/i.exec(String(payload.code ?? ""));
  if (c) [, sector, row, rack, level] = c;
  else {
    const sc = /^([A-Z0-9]{1,6})-(\d+)-(\d+)(?:-(\d+))?$/i.exec(String(payload.shortCode ?? "").trim());
    if (sc) [, sector, row, rack, level] = sc;
  }
  if (!sector || !row || !rack) return [];
  if (isLevel && !level) return [];
  const head = sanitize(`Secteur ${sector.toUpperCase()} \u00b7 Rang\u00e9e ${stripZeros(row)}`);
  return isLevel ? [head, sanitize(`Rack ${stripZeros(rack)} \u00b7 \u00c9tage ${stripZeros(level!)}`)] : [head, sanitize(`Rack ${stripZeros(rack)}`)];
}

export function layoutLabel(payload: DrawnLabelPayload, widthMm: number, heightMm: number): LabelLayout {
  const rects: Rect[] = [];
  const texts: Text[] = [];
  const pad = Math.max(1, Math.min(widthMm, heightMm) * 0.04);

  if (payload.kind === "PAIR") {
    // W-45: QR + the FULL code like a StockX label. The first 8 hex chars are what the operator types first
    // (prefix search): line 1, as big as the column allows. Lines 2-3 carry the remaining groups and the site.
    // The QR content (payload.code) is unchanged. Layout: QR at left (5-dot modules = 0.63 mm at 203 dpi),
    // text column right of the QR, ~23-26 mm wide. No model, no size.
    const parts = String(payload.code).toUpperCase().split("-");
    const [g1, g2, g3, g4, g5, ...rest] = parts;
    const lines =
      parts.length >= 6
        ? [`${g1}-`, `${g2}-${g3}-${g4}-`, `${[g5, ...rest].join("-")}`.replace(/^([0-9A-F]{12})-/, "$1-")]
        : [`${parts[0]}-`, parts.slice(1).join("-")];
    const qr = qrDark(payload.code, 1.2, heightMm / 2, 5, 22);
    rects.push(...qr.rects);
    const tx = 1.2 + qr.side + 2 * qr.module;
    const tw = widthMm - tx - 1.5;
    const bigPt = fitBoldSize(lines[0], tw, 20, 8);
    const smallLines = lines.slice(1);
    const smallPt = Math.min(8.5, ...smallLines.map((l) => fitBoldSize(l, tw, 8.5, 6.5)));
    const capMm = (pt: number) => pt * MM_PER_PT * 0.72;
    const gap = 1.9;
    const block = capMm(bigPt) + smallLines.length * (gap + capMm(smallPt));
    let y = (heightMm - block) / 2 + capMm(bigPt);
    texts.push({ x: tx, y, sizePt: bigPt, text: lines[0], bold: true });
    for (const line of smallLines) {
      y += gap + capMm(smallPt);
      texts.push({ x: tx, y, sizePt: smallPt, text: fitBold(line, smallPt, tw), bold: true });
    }
    // W-52: depositor code, small and discreet, bottom-right of the text column (the code lines stay centred and untouched).
    // Never overlaps the code block: it is moved down to the edge margin or hidden if the label is too small for both.
    const owner = String(payload.depositorCode ?? "").trim().toUpperCase();
    if (/^[A-Z]{3}$/.test(owner)) {
      const ownerPt = DEPOSITOR_CODE_PT;
      const ownerW = boldWidthMm(owner, ownerPt);
      const baseline = heightMm - DEPOSITOR_CODE_BOTTOM_MM;
      if (baseline - capMm(ownerPt) >= y + 1.2 && ownerW <= tw) {
        texts.push({ x: widthMm - 1.5 - ownerW, y: baseline, sizePt: ownerPt, text: owner, bold: true });
      }
    }
    return { widthMm, heightMm, rects, texts };
  }

  if (payload.kind === "CASE") {
    // QR left, right column: « BOITE » as big as fits, model, size, then the box code small at the bottom.
    // No quantity: the box label stays for good while pieces come and go.
    const qr = qrDark(payload.code, 1.2, heightMm / 2, 5, 22);
    rects.push(...qr.rects);
    const tx = 1.2 + qr.side + 2 * qr.module;
    const tw = widthMm - tx - 1.5;
    const capMm = (pt: number) => pt * MM_PER_PT * 0.72;
    const head = "BOITE";
    const headPt = fitBoldSize(head, tw, 14, 8);
    const size = caseSizeText(payload.sizeLabel);
    const bodyPt = 7;
    // The model on two lines at most, cut between words: it is what the picker reads.
    const words = sanitize(payload.title).split(/\s+/).filter(Boolean);
    let first = "";
    while (words.length && boldWidthMm(first ? `${first} ${words[0]}` : words[0], bodyPt) <= tw) first = first ? `${first} ${words.shift()}` : words.shift()!;
    const titleLines = [first, words.join(" ")].filter(Boolean);
    const body = [...titleLines, sanitize(size ? `Taille ${size}` : "")].filter(Boolean);
    const code = sanitize(payload.code);
    const codePt = fitBoldSize(code, tw, 6.5, 5);
    const gap = 1.6;
    const block = capMm(headPt) + body.length * (gap + capMm(bodyPt)) + gap + capMm(codePt);
    let y = Math.max(capMm(headPt) + 0.8, (heightMm - block) / 2 + capMm(headPt));
    texts.push({ x: tx, y, sizePt: headPt, text: head, bold: true });
    for (const line of body) {
      y += gap + capMm(bodyPt);
      texts.push({ x: tx, y, sizePt: bodyPt, text: fitBold(line, bodyPt, tw), bold: true });
    }
    texts.push({ x: tx, y: y + gap + capMm(codePt), sizePt: codePt, text: fitBold(code, codePt, tw), bold: true });
    const owner = String(payload.depositorCode ?? "").trim().toUpperCase();
    if (/^[A-Z]{3}$/.test(owner)) texts.push({ x: 1.2, y: heightMm - 1, sizePt: DEPOSITOR_CODE_PT * 0.8, text: owner, bold: true });
    return { widthMm, heightMm, rects, texts };
  }

  if (payload.kind === "LOCATION") {
    // W-45: 50 x 30 mm. QR left (6-dot modules = 0.75 mm), right column: short code as big as fits, reading
    // lines (same size for both, >= 7 pt), full code very small along the bottom of the column (>= 5.5 pt) if it fits.
    const qr = qrDark(payload.code, 1.2, heightMm / 2, 6, 22);
    rects.push(...qr.rects);
    const tx = 1.2 + qr.side + 2 * qr.module;
    const tw = widthMm - tx - 1.5;
    const capMm = (pt: number) => pt * MM_PER_PT * 0.72;
    const short = sanitize(payload.shortCode);
    const shortPt = fitBoldSize(short, tw, 20, 9);
    const lines = locationReadingLines(payload);
    const body = lines.length ? lines : [sanitize(payload.locationKind)];
    const bodyPt = lines.length ? Math.min(9, fitBoldSize(lines.reduce((a, b) => (boldWidthEm(b) > boldWidthEm(a) ? b : a), ""), tw, 9, 7)) : Math.min(11, fitBoldSize(body[0], tw, 11, 8));
    const code = sanitize(payload.code);
    const codePt = fitBoldSize(code, tw, 6.5, 5.5);
    const codeFits = boldWidthMm(code, codePt) <= tw;
    const gap = 1.7;
    const block = capMm(shortPt) + body.length * (gap + capMm(bodyPt)) + (codeFits ? gap + capMm(codePt) : 0);
    let y = (heightMm - block) / 2 + capMm(shortPt);
    texts.push({ x: tx, y, sizePt: shortPt, text: fitBold(short, shortPt, tw), bold: true });
    for (const line of body) {
      y += gap + capMm(bodyPt);
      texts.push({ x: tx, y, sizePt: bodyPt, text: fitBold(line, bodyPt, tw), bold: true });
    }
    if (codeFits) texts.push({ x: tx, y: y + gap + capMm(codePt), sizePt: codePt, text: code, bold: true });
    return { widthMm, heightMm, rects, texts };
  }

  // TEST: a real QR + a frame at the media edge, to check size, alignment and scanner readability.
  const qrSide = Math.min(heightMm - 2 * pad, widthMm * 0.5);
  rects.push(...qrRects(payload.text, pad * 0.5, pad * 0.5, qrSide));
  const t = 0.3;
  rects.push({ x: 0, y: 0, w: widthMm, h: t }, { x: 0, y: heightMm - t, w: widthMm, h: t }, { x: 0, y: 0, w: t, h: heightMm }, { x: widthMm - t, y: 0, w: t, h: heightMm });
  const tx = pad * 0.5 + qrSide + 1;
  const tw = widthMm - tx - pad;
  const lines = ["TEST", sanitize(payload.stationCode), sanitize(payload.printerName), `${widthMm} x ${heightMm} mm`];
  let y = pad;
  lines.forEach((line, i) => {
    const pt = i === 0 ? 11 : 7;
    y += pt * MM_PER_PT * 1.2;
    texts.push({ x: tx, y, sizePt: pt, text: fitBold(line, pt, tw), bold: true });
  });
  return { widthMm, heightMm, rects, texts };
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const n = (v: number) => (Math.round(v * 1000) / 1000).toString();
const pdfSvgEscape = (v: string) => String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function renderLabelSvg(payload: LabelPayload, widthMm: number, heightMm: number): string {
  if (payload.kind === "FILE") {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n(widthMm)} ${n(heightMm)}"><text x="2" y="8" font-size="5" font-family="Helvetica">${pdfSvgEscape(payload.title)}</text></svg>`;
  }
  const l = layoutLabel(payload, widthMm, heightMm);
  const rects = l.rects.map((r) => `<rect x="${n(r.x)}" y="${n(r.y)}" width="${n(r.w)}" height="${n(r.h)}"/>`).join("");
  const texts = l.texts
    .map(
      (t) =>
        `<text x="${n(t.x)}" y="${n(t.y)}" font-size="${n(t.sizePt * MM_PER_PT)}" font-family="Helvetica, Arial, sans-serif"${t.bold ? ' font-weight="700"' : ""}>${esc(t.text)}</text>`
    )
    .join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${n(widthMm)}mm" height="${n(heightMm)}mm" viewBox="0 0 ${n(widthMm)} ${n(heightMm)}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/><g fill="#000">${rects}${texts}</g></svg>`;
}

function pdfString(text: string): string {
  const latin = text.replace(/…/g, "...");
  let out = "";
  for (const ch of latin) {
    const code = ch.charCodeAt(0);
    if (ch === "\\" || ch === "(" || ch === ")") out += `\\${ch}`;
    else if (code > 0x7e) out += `\\${code.toString(8).padStart(3, "0")}`;
    else out += ch;
  }
  return out;
}

/**
 * Multi-page vector PDF, one label per page at the exact media size (no scaling needed at the
 * printer: the page IS the label). Hand-built to avoid a PDF dependency; base-14 Helvetica.
 */
export function renderLabelsPdf(labels: { payload: LabelPayload; widthMm: number; heightMm: number }[]): Buffer {
  if (labels.length === 0) throw new Error("No label to render");
  const files = labels.filter((l) => l.payload.kind === "FILE");
  if (files.length) {
    // A ready-made PDF is printed as is; it cannot be merged with drawn labels.
    if (labels.length !== 1) throw new Error("A ready-made PDF prints on its own");
    return Buffer.from((files[0].payload as FileLabelPayload).pdfBase64, "base64");
  }
  return buildPdf(labels.map((label) => layoutLabel(label.payload as DrawnLabelPayload, label.widthMm, label.heightMm)));
}

function buildPdf(layouts: LabelLayout[]): Buffer {
  const PT = 72 / 25.4;
  const objects: string[] = [];
  const add = (body: string) => {
    objects.push(body);
    return objects.length;
  };
  const catalogId = add("");
  const pagesId = add("");
  const fontRegular = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  const fontBold = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>");
  const pageIds: number[] = [];

  for (const l of layouts) {
    const W = l.widthMm * PT;
    const H = l.heightMm * PT;
    const ops: string[] = ["0 0 0 rg"];
    for (const r of l.rects) {
      ops.push(`${n(r.x * PT)} ${n(H - (r.y + r.h) * PT)} ${n(r.w * PT)} ${n(r.h * PT)} re`);
    }
    if (l.rects.length) ops.push("f");
    for (const t of l.texts) {
      ops.push(`BT /${t.bold ? "F2" : "F1"} ${n(t.sizePt)} Tf ${n(t.x * PT)} ${n(H - t.y * PT)} Td (${pdfString(t.text)}) Tj ET`);
    }
    const stream = ops.join("\n");
    const contentId = add(`<< /Length ${Buffer.byteLength(stream, "latin1")} >>\nstream\n${stream}\nendstream`);
    pageIds.push(
      add(
        `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${n(W)} ${n(H)}] /Resources << /Font << /F1 ${fontRegular} 0 R /F2 ${fontBold} 0 R >> >> /Contents ${contentId} 0 R >>`
      )
    );
  }
  objects[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
  objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`;

  let pdf = "%PDF-1.4\n%\xe2\xe3\xcf\xd3\n";
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(pdf, "latin1"));
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(pdf, "latin1");
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) pdf += `${String(off).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}

export type AisleSignInput = {
  sector: string;
  rowNo: number;
  /** Aisle short code, e.g. "A-01". */
  rowShortCode: string;
  /** Racks of the aisle in walking order: short code "A-01-01" + level numbers. */
  racks: { shortCode: string; levels: number[] }[];
};

const pushCentered = (texts: Text[], text: string, cx: number, y: number, sizePt: number) =>
  texts.push({ x: cx - boldWidthMm(text, sizePt) / 2, y, sizePt, text, bold: true });
const pushFrame = (rects: Rect[], x: number, y: number, w: number, h: number, t: number) =>
  rects.push({ x, y, w, h: t }, { x, y: y + h - t, w, h: t }, { x, y, w: t, h }, { x: x + w - t, y, w: t, h });

/** A4 landscape wayfinding sign for the START of an aisle (plain paper, no QR: scan of a ROW code only opens a generic drawer). */
export function layoutAisleSign(input: AisleSignInput): LabelLayout {
  const W = 297;
  const H = 210;
  const M = 10;
  const rects: Rect[] = [];
  const texts: Text[] = [];
  const title = sanitize(input.rowShortCode);
  const capMm = (pt: number) => 0.72 * pt * MM_PER_PT;
  const titlePt = Math.min(fitBoldSize(title, W - 2 * M, 400, 20), 70 / (0.72 * MM_PER_PT));
  pushCentered(texts, title, W / 2, M + capMm(titlePt), titlePt);
  const sub = `Secteur ${sanitize(input.sector)} \u00b7 Rang\u00e9e ${input.rowNo}`;
  pushCentered(texts, sub, W / 2, 100, fitBoldSize(sub, W - 2 * M, 44, 12));

  const n = Math.max(1, input.racks.length);
  const gap = 8;
  const bw = (W - 2 * M - gap * (n - 1)) / n;
  const top = 108;
  const bh = H - M - top;
  input.racks.forEach((rack, i) => {
    const x = M + i * (bw + gap);
    const cx = x + bw / 2;
    pushFrame(rects, x, top, bw, bh, 1.5);
    const rackNo = Number(rack.shortCode.split("-").pop());
    const inner = bw - 10;
    pushCentered(texts, `Rack ${Number.isFinite(rackNo) ? rackNo : i + 1}`, cx, top + 24, fitBoldSize("Rack 0", inner, 54, 12));
    const code = sanitize(rack.shortCode);
    const codePt = fitBoldSize(code, inner, 60, 12);
    pushCentered(texts, code, cx, top + 24 + 6 + capMm(codePt), codePt);
    const lv = rack.levels.join(" \u00b7 ");
    const etages = `\u00c9tages ${lv}`;
    pushCentered(texts, etages, cx, top + 68, fitBoldSize(etages, inner, 24, 8));
    const codes = rack.levels.map((l) => `${code}-${l}`);
    for (let k = 0; k < codes.length; k += 2) {
      const line = codes.slice(k, k + 2).join("  \u00b7  ");
      pushCentered(texts, line, cx, top + 77 + (k / 2) * 6.5, fitBoldSize(line, inner, 11, 6));
    }
  });
  return { widthMm: W, heightMm: H, rects, texts };
}

export function renderAisleSignPdf(input: AisleSignInput): Buffer {
  return buildPdf([layoutAisleSign(input)]);
}
