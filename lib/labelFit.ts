import { PDFDocument, degrees } from "pdf-lib";

/**
 * Shipping labels come in every page size: La Poste 105×74 mm landscape, Eurosender a whole
 * US Letter page with the 4×6 label in its top-left corner. Printed as is on a thermal roll they
 * land off-centre, shrunk or cut. Here every label becomes one page of exactly the roll's size:
 * turned so its long side runs along the roll, as large as fits, centred.
 */

const MM = 72 / 25.4;
const LETTER = { w: 612, h: 792 };
const A4 = { w: 595.28, h: 841.89 };

export type LabelSize = { widthMm: number; heightMm: number };
export const DEFAULT_LABEL_SIZE: LabelSize = { widthMm: 102, heightMm: 152 };

/** Area of a box, in PDF points from the bottom-left corner. */
export type Box = { left: number; bottom: number; right: number; top: number };

function near(a: number, b: number) {
  return Math.abs(a - b) < 4;
}

/**
 * Eurosender (FedEx, UPS, DPD…) gives a full office page with the 4×6 label printed in the top-left
 * quarter and nothing else. Only that corner is kept; a page of another size is kept whole.
 */
export function eurosenderLabelBox(pageWidth: number, pageHeight: number): Box | null {
  const office = (near(pageWidth, LETTER.w) && near(pageHeight, LETTER.h)) || (near(pageWidth, A4.w) && near(pageHeight, A4.h));
  if (!office) return null;
  // Measured on the FedEx label of #8013: content from x 36 to 323 pt, 32 to 470 pt from the top.
  return { left: 24, right: 336, top: pageHeight - 22, bottom: pageHeight - 482 };
}

/** How a box of w×h is laid on a page of pw×ph: turned or not, at which scale. */
export function fitPlan(w: number, h: number, pw: number, ph: number) {
  const straight = Math.min(pw / w, ph / h);
  const turned = Math.min(pw / h, ph / w);
  const rotate = turned > straight * 1.02;
  return { rotate, scale: rotate ? turned : straight };
}

/**
 * The first page of `pdf` (optionally only `crop` of it) on a page of exactly `size`, centred,
 * turned when that makes it larger, with a small white border.
 */
export async function fitLabelPdf(pdf: Uint8Array, size: LabelSize = DEFAULT_LABEL_SIZE, opts: { crop?: Box | null; marginMm?: number } = {}): Promise<Uint8Array> {
  const src = await PDFDocument.load(pdf, { ignoreEncryption: true });
  const page = src.getPage(0);
  const { width: pageW, height: pageH } = page.getSize();
  const box: Box = opts.crop ?? { left: 0, bottom: 0, right: pageW, top: pageH };
  const out = await PDFDocument.create();
  const embedded = await out.embedPage(page, box);
  const w = box.right - box.left;
  const h = box.top - box.bottom;

  const PW = size.widthMm * MM;
  const PH = size.heightMm * MM;
  const margin = (opts.marginMm ?? 2) * MM;
  const { rotate, scale } = fitPlan(w, h, PW - 2 * margin, PH - 2 * margin);
  const sheet = out.addPage([PW, PH]);
  const dw = w * scale;
  const dh = h * scale;
  if (!rotate) {
    sheet.drawPage(embedded, { x: (PW - dw) / 2, y: (PH - dh) / 2, xScale: scale, yScale: scale });
  } else {
    // Turned a quarter to the left: the label's bottom edge runs up the right side of the roll.
    sheet.drawPage(embedded, { x: (PW + dh) / 2, y: (PH - dw) / 2, xScale: scale, yScale: scale, rotate: degrees(90) });
  }
  return out.save();
}

export function base64ToBytes(b64: string): Uint8Array {
  if (typeof Buffer !== "undefined") return new Uint8Array(Buffer.from(b64, "base64"));
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

export function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") return Buffer.from(bytes).toString("base64");
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** Eurosender's office page cut down to the label alone (still its own size, not yet the roll's). */
export async function cropEurosenderLabel(pdf: Uint8Array): Promise<Uint8Array> {
  const src = await PDFDocument.load(pdf, { ignoreEncryption: true });
  const { width, height } = src.getPage(0).getSize();
  const box = eurosenderLabelBox(width, height);
  if (!box) return pdf;
  const out = await PDFDocument.create();
  const embedded = await out.embedPage(src.getPage(0), box);
  const sheet = out.addPage([box.right - box.left, box.top - box.bottom]);
  sheet.drawPage(embedded, { x: 0, y: 0 });
  return out.save();
}
