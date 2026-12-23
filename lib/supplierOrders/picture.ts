import { groupForMessage, type MessageGroup, type MessageLine } from "./message";
import { splitSizeFromName } from "./sizeInName";

/**
 * The picture of a supplier order for WhatsApp (Théo 23.12: the supplier wants the photos next to the models, like
 * an exported purchase order). Pure: the layout and the SVG; the server draws it and lays the photos on it
 * (pictureRender.ts). Same models, same order and same numbers as the WhatsApp text, in English like the text.
 */

export const PICTURE_WIDTH = 1080;
/** Models per picture: WhatsApp shrinks a very tall picture until it is unreadable. */
export const MODELS_PER_PICTURE = 6;

export type PictureLine = MessageLine & { imageUrl?: string | null };
export type PictureGroup = MessageGroup & { no: number; imageUrl: string | null };
export type PhotoSlot = { no: number; imageUrl: string | null; left: number; top: number; size: number };
export type PictureLayout = { svg: string; width: number; height: number; photos: PhotoSlot[] };

const squash = (v: unknown) => String(v ?? "").replace(/\s+/g, " ").trim();
const groupKey = (name: unknown, sku: unknown) => `${squash(name).toLowerCase()}|${squash(sku).toLowerCase()}`;
const pairs = (n: number) => `${n} ${n === 1 ? "pair" : "pairs"}`;

/** The models as the WhatsApp text lists them, numbered the same, each with the first photo one of its lines has. */
export function pictureGroups(lines: PictureLine[]): PictureGroup[] {
  const photo = new Map<string, string>();
  for (const l of lines) {
    if (l.status === "CANCELLED") continue;
    const url = squash(l.imageUrl);
    const k = groupKey(splitSizeFromName(l.productName, l.sizeLabel).productName, l.sku);
    if (url && /^https?:\/\//i.test(url) && !photo.has(k)) photo.set(k, url);
  }
  return groupForMessage(lines).map((g, i) => ({ ...g, no: i + 1, imageUrl: photo.get(groupKey(g.productName, g.sku)) ?? null }));
}

export function picturePages(models: number): number {
  return Math.max(1, Math.ceil(models / MODELS_PER_PICTURE));
}

/** Words on lines of at most `maxChars` characters, `maxLines` at most (the last one cut with « … »). */
export function wrapText(text: string, maxChars: number, maxLines: number): string[] {
  const words = squash(text).split(" ").filter(Boolean);
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    const piece = word.length > maxChars ? `${word.slice(0, maxChars - 1)}…` : word;
    if (!current) current = piece;
    else if (current.length + 1 + piece.length <= maxChars) current += ` ${piece}`;
    else {
      lines.push(current);
      current = piece;
    }
  }
  if (current) lines.push(current);
  if (lines.length <= maxLines) return lines;
  const kept = lines.slice(0, maxLines);
  const last = kept[maxLines - 1];
  kept[maxLines - 1] = `${last.length >= maxChars ? last.slice(0, maxChars - 1) : last}…`;
  return kept;
}

/** Only photos from the web (https), never an address of this machine or its network. */
export function photoUrlAllowed(raw: string | null | undefined): boolean {
  let url: URL;
  try {
    url = new URL(String(raw ?? ""));
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  const host = url.hostname.toLowerCase();
  if (!host.includes(".") || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) return false;
  // An IP written out (v4 or v6) is never a product photo.
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.startsWith("[")) return false;
  return true;
}

export function escapeXml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

/** Average glyph width as a share of the font size (DejaVu / Liberation Sans): enough to wrap and size the chips. */
const GLYPH = 0.6;
const FONT = "DejaVu Sans, Liberation Sans, Arial, Helvetica, sans-serif";

const PAD = 40;
const PHOTO = 260;
const TEXT_X = PAD + PHOTO + 36;
const TEXT_W = PICTURE_WIDTH - TEXT_X - PAD;
const NAME_SIZE = 32;
const NAME_LINE = 42;
const REF_SIZE = 24;
const CHIP_SIZE = 26;
const CHIP_H = 50;
const CHIP_GAP = 12;
const HEADER_H = 150;
const FOOTER_H = 130;

type Chip = { x: number; y: number; w: number; text: string };

/** Pure: the size chips of a model, laid out in rows inside the text column. */
function chipsFor(g: PictureGroup, top: number): { chips: Chip[]; height: number } {
  const chips: Chip[] = [];
  let x = TEXT_X;
  let y = top;
  for (const s of g.sizes) {
    // Said in words, like the WhatsApp text: "38 ×24" alone reads like a count, not a size.
    const text = `${s.sizeLabel ? `Size ${s.sizeLabel}` : "Size not specified"} · ${pairs(s.quantity)}`;
    const w = Math.ceil(text.length * CHIP_SIZE * GLYPH) + 32;
    if (x > TEXT_X && x + w > TEXT_X + TEXT_W) {
      x = TEXT_X;
      y += CHIP_H + CHIP_GAP;
    }
    chips.push({ x, y, w: Math.min(w, TEXT_W), text });
    x += w + CHIP_GAP;
  }
  return { chips, height: chips.length ? y - top + CHIP_H : 0 };
}

/**
 * Pure: one picture (one page) of the order: a header with the reference and the totals, one row per model (photo
 * slot on the left, number, name, reference, a chip per size with its quantity), and a footer with the total and
 * the question. The photos are laid on the slots afterwards; a slot without photo says so.
 */
export function pictureLayout(input: {
  reference: string;
  dateText: string;
  page: number;
  pages: number;
  groups: PictureGroup[];
  totalModels: number;
  totalPairs: number;
}): PictureLayout {
  const parts: string[] = [];
  const photos: PhotoSlot[] = [];
  // Bold DejaVu (the server font) runs wider than the average: wrap a little earlier than the chips.
  const nameChars = Math.floor(TEXT_W / (NAME_SIZE * 0.64));
  let y = HEADER_H;
  for (const g of input.groups) {
    const top = y + 30;
    const name = wrapText(`${g.no}. ${g.productName}`, nameChars, 3);
    let ty = top + NAME_SIZE;
    for (const line of name) {
      parts.push(`<text x="${TEXT_X}" y="${ty}" font-size="${NAME_SIZE}" font-weight="bold" fill="#0f172a">${escapeXml(line)}</text>`);
      ty += NAME_LINE;
    }
    ty += 2;
    if (g.sku) {
      parts.push(`<text x="${TEXT_X}" y="${ty}" font-size="${REF_SIZE}" fill="#475569">Ref. ${escapeXml(g.sku)}</text>`);
      ty += 22;
    }
    const { chips, height } = chipsFor(g, ty + 14);
    for (const c of chips) {
      parts.push(`<rect x="${c.x}" y="${c.y}" width="${c.w}" height="${CHIP_H}" rx="12" fill="#ecfdf3" stroke="#02C73A" stroke-width="2"/>`);
      parts.push(`<text x="${c.x + 16}" y="${c.y + 34}" font-size="${CHIP_SIZE}" font-weight="bold" fill="#065f46">${escapeXml(c.text)}</text>`);
    }
    const textBottom = ty + 14 + height;
    const bottom = Math.max(top + PHOTO, textBottom) + 30;
    parts.push(`<rect x="${PAD}" y="${top}" width="${PHOTO}" height="${PHOTO}" rx="16" fill="#f1f5f9"/>`);
    if (!g.imageUrl) parts.push(`<text x="${PAD + PHOTO / 2}" y="${top + PHOTO / 2 + 10}" font-size="26" fill="#94a3b8" text-anchor="middle">No photo</text>`);
    photos.push({ no: g.no, imageUrl: g.imageUrl, left: PAD, top, size: PHOTO });
    parts.push(`<line x1="${PAD}" y1="${bottom}" x2="${PICTURE_WIDTH - PAD}" y2="${bottom}" stroke="#e2e8f0" stroke-width="2"/>`);
    y = bottom;
  }
  const height = y + FOOTER_H;
  const pageText = input.pages > 1 ? ` · picture ${input.page}/${input.pages}` : "";
  const head = [
    `<rect x="0" y="0" width="${PICTURE_WIDTH}" height="${HEADER_H - 20}" fill="#0f172a"/>`,
    `<text x="${PAD}" y="64" font-size="42" font-weight="bold" fill="#ffffff">Order ${escapeXml(squash(input.reference))}</text>`,
    `<text x="${PAD}" y="106" font-size="26" fill="#cbd5e1">${escapeXml(`${input.dateText} · ${input.totalModels} ${input.totalModels === 1 ? "model" : "models"} · ${pairs(input.totalPairs)}${pageText}`)}</text>`,
  ];
  const foot = [
    `<text x="${PAD}" y="${y + 56}" font-size="32" font-weight="bold" fill="#0f172a">${escapeXml(`Total: ${pairs(input.totalPairs)}`)}</text>`,
    `<text x="${PAD}" y="${y + 98}" font-size="24" fill="#475569">Please confirm availability, price and shipping time. Thank you.</text>`,
  ];
  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${PICTURE_WIDTH}" height="${height}" viewBox="0 0 ${PICTURE_WIDTH} ${height}" font-family="${FONT}">`,
    `<rect x="0" y="0" width="${PICTURE_WIDTH}" height="${height}" fill="#ffffff"/>`,
    ...head,
    ...parts,
    ...foot,
    `</svg>`,
  ].join("");
  return { svg, width: PICTURE_WIDTH, height, photos };
}
