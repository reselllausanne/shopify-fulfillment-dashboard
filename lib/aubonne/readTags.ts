/**
 * Read the electronic price tags on a shop photo, on our own server (no paid service):
 * find the red screens, turn their white text into black on white, read it.
 */
import path from "node:path";
import sharp from "sharp";
import type { Worker } from "tesseract.js";
import { parseTagText, type ShopTag } from "./tagText";

/** [width the screen is enlarged to, black/white cut-off]: tried in turn until one reads. */
const TRIES: Array<[number, number]> = [[1400, 0], [1400, 130], [1100, 150], [900, 0], [1800, 115], [1600, 170], [1200, 105]];

/** Red screens are searched on a grid of this many pixels. */
const CELL = 8;

type Box = { left: number; top: number; width: number; height: number; cells: number };

type Colour = (r: number, g: number, b: number) => boolean;
/** Sale tags are red with white text, full-price tags white with black text. Reflections turn both a bit pink or grey. */
const RED: Colour = (r, g, b) => r > 110 && r - g > 55 && r - b > 40;
const WHITE: Colour = (r, g, b) => r > 140 && g > 140 && b > 135 && Math.max(r, g, b) - Math.min(r, g, b) < 45;

function screens(rgb: Buffer, W: number, H: number, is: Colour): Box[] {
  const gw = Math.floor(W / CELL);
  const gh = Math.floor(H / CELL);
  const hit = new Uint8Array(gw * gh);
  for (let y = 0; y < gh; y++) {
    for (let x = 0; x < gw; x++) {
      const i = ((y * CELL + 4) * W + x * CELL + 4) * 3;
      if (is(rgb[i], rgb[i + 1], rgb[i + 2])) hit[y * gw + x] = 1;
    }
  }
  const seen = new Uint8Array(gw * gh);
  const boxes: Box[] = [];
  for (let start = 0; start < gw * gh; start++) {
    if (!hit[start] || seen[start]) continue;
    let x0 = gw, y0 = gh, x1 = 0, y1 = 0, n = 0;
    const stack = [start];
    seen[start] = 1;
    while (stack.length) {
      const p = stack.pop()!;
      const x = p % gw;
      const y = (p / gw) | 0;
      n++;
      x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
      for (const q of [x > 0 ? p - 1 : -1, x < gw - 1 ? p + 1 : -1, p - gw, p + gw]) {
        if (q >= 0 && q < gw * gh && hit[q] && !seen[q]) {
          seen[q] = 1;
          stack.push(q);
        }
      }
    }
    const w = x1 - x0 + 1;
    const h = y1 - y0 + 1;
    // A screen is a solid red rectangle a bit wider than high; posters and boxes are read too and hold no code.
    if (w >= 18 && h >= 14 && n / (w * h) > 0.45 && w / h > 0.8 && w / h < 2.4) {
      // Whole cells: a code printed against the edge of the screen must not lose its first character.
      const left = x0 * CELL;
      const top = y0 * CELL;
      boxes.push({ left, top, width: Math.min(W - left, w * CELL), height: Math.min(H - top, h * CELL), cells: n });
    }
  }
  return boxes.sort((a, b) => b.cells - a.cells).slice(0, 4);
}

/** The text becomes black, the rest white, with a white margin around. */
async function blackOnWhite(image: sharp.Sharp, level: number, lightText: boolean): Promise<Buffer> {
  // Level 0: keep the greys and let the reader find the cut itself (pale or reflective screens).
  if (!level) {
    const grey = image.normalise();
    return (lightText ? grey.negate() : grey).extend({ top: 30, bottom: 30, left: 30, right: 30, background: lightText ? "#000000" : "#ffffff" }).png().toBuffer();
  }
  const { data, info } = await image.raw().toBuffer({ resolveWithObject: true });
  const out = Buffer.alloc(info.width * info.height);
  for (let i = 0; i < out.length; i++) out[i] = data[i * info.channels] > level === lightText ? 0 : 255;
  return sharp(out, { raw: { width: info.width, height: info.height, channels: 1 } })
    .extend({ top: 30, bottom: 30, left: 30, right: 30, background: "#ffffff" })
    .png()
    .toBuffer();
}

let worker: Promise<Worker> | null = null;
function reader(): Promise<Worker> {
  worker ??= import("tesseract.js")
    .then(({ createWorker }) =>
      createWorker("eng", 1, {
        langPath: path.join(process.cwd(), "node_modules/@tesseract.js-data/eng/4.0.0_best_int"),
        cacheMethod: "none",
        gzip: true,
      })
    )
    .catch((err) => {
      worker = null;
      throw err;
    });
  return worker;
}

/** Tells a real style code from a misread one. */
export type IsKnown = (styleColor: string) => Promise<boolean>;

/** The code as read, or the same with one of the two letters I, L, T swapped for another: thin strokes the reader mixes up. */
async function firstKnown(code: string, isKnown: IsKnown): Promise<string | null> {
  const spellings = [code];
  for (const at of [0, 1]) {
    if (!"ILT".includes(code[at])) continue;
    for (const letter of "ILT") if (letter !== code[at]) spellings.push(code.slice(0, at) + letter + code.slice(at + 1));
  }
  for (const spelling of spellings) if (await isKnown(spelling)) return spelling;
  return null;
}

/** One reader, one photo at a time. */
let queue: Promise<unknown> = Promise.resolve();

type Pixels = { data: Buffer; info: { width: number; height: number; channels: number } };

/** Phones often keep the picture on its side: the tag is looked for upright first, then turned each way. */
const TURNS = [0, 270, 90] as const;

async function turned({ data, info }: Pixels, turn: number): Promise<Pixels> {
  const { width, height } = info;
  return sharp(data, { raw: { width, height, channels: 3 } }).rotate(turn).raw().toBuffer({ resolveWithObject: true });
}

async function readOne(photo: Buffer, isKnown: IsKnown): Promise<ShopTag[]> {
  const upright = await sharp(photo)
    .rotate()
    .resize({ width: 3200, height: 3200, fit: "inside", withoutEnlargement: true })
    .removeAlpha()
    .toColourspace("srgb")
    .raw()
    .toBuffer({ resolveWithObject: true });
  const ocr = await reader();
  const out = new Map<string, ShopTag>();
  const views = new Map<number, Promise<{ pixels: Pixels; candidates: Array<{ box: Box; lightText: boolean }> }>>();
  const view = (turn: number) => {
    let v = views.get(turn);
    if (!v) {
      v = (turn ? turned(upright, turn) : Promise.resolve(upright)).then((pixels) => {
        const { data, info } = pixels;
        const candidates = [
          ...screens(data, info.width, info.height, RED).map((box) => ({ box, lightText: true })),
          ...screens(data, info.width, info.height, WHITE).map((box) => ({ box, lightText: false })),
        ].sort((a, b) => b.box.cells - a.box.cells);
        return { pixels, candidates };
      });
      views.set(turn, v);
    }
    return v;
  };
  // Cheap pass over every screen, each way up, first; the slower settings only when nothing at all was read.
  const passes = [
    { screensRead: 4 * 2, tries: TRIES.slice(0, 2) },
    { screensRead: 2, tries: TRIES.slice(2) },
  ];
  for (const { screensRead, tries } of passes) for (const turn of TURNS) {
    if (out.size) break;
    const { pixels: { data, info }, candidates } = await view(turn);
    for (const { box, lightText } of candidates.slice(0, screensRead)) {
      const { left, top, width, height } = box;
      // The green channel alone separates white text from red, and black text from white.
      const green = Buffer.alloc(width * height);
      for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) green[y * width + x] = data[((top + y) * info.width + left + x) * 3 + 1];
    }
    const screen = { raw: { width, height, channels: 1 as const } };

    // The whole screen: style code, name, recommended price. Enlarge first, then cut to black and white.
    let tag: ShopTag | null = null;
    let lines: string[] = [];
    // A code that exists is taken at once; one that does not may be a misread digit, so other settings are tried.
    let unknown: { tag: ShopTag; lines: string[] } | null = null;
    for (const [wide, level] of tries) {
      const page = await blackOnWhite(sharp(green, screen).resize({ width: wide }), level, lightText);
      await ocr.setParameters({ tessedit_pageseg_mode: "6" as never, tessedit_char_whitelist: "" });
      const text = (await ocr.recognize(page)).data.text.split("\n").filter((l) => l.trim());
      const seenTag = parseTagText(text, "");
      if (!seenTag) continue;
      const known = await firstKnown(seenTag.styleColor, isKnown);
      if (known) {
        tag = { ...seenTag, styleColor: known };
        lines = text;
        break;
      }
      unknown ??= { tag: seenTag, lines: text };
    }
    if (!tag && unknown) ({ tag, lines } = unknown);
    if (!tag || out.has(tag.styleColor)) continue;

    // The big price always sits in the bottom band of the screen: read it alone, twice the same or nothing.
    const bandTop = Math.round(height * 0.72);
    const band = { left: Math.round(width * 0.01), top: bandTop, width: Math.round(width * 0.82), height: height - bandTop };
    const seen = new Map<number, number>();
    for (const [, level] of [...TRIES, [0, 165], [0, 110]]) {
      const big = await blackOnWhite(sharp(green, screen).extract(band).resize({ height: 150, kernel: "cubic" }), level, lightText);
      await ocr.setParameters({ tessedit_pageseg_mode: "7" as never, tessedit_char_whitelist: "CHF0123456789.," });
      const price = parseTagText(lines, (await ocr.recognize(big)).data.text)?.priceChf;
      if (price == null) continue;
      seen.set(price, (seen.get(price) ?? 0) + 1);
      if (seen.get(price) === 2) break;
    }
    const agreed = [...seen].find(([, n]) => n >= 2);
    out.set(tag.styleColor, { ...tag, priceChf: agreed ? agreed[0] : null });
    }
  }
  return [...out.values()];
}

export function readShopTags(photo: Buffer, isKnown: IsKnown = async () => true): Promise<ShopTag[]> {
  const run = queue.then(() => readOne(photo, isKnown));
  queue = run.catch(() => {});
  return run;
}
