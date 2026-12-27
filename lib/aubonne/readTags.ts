/**
 * Read the electronic price tags on a shop photo, on our own server (no paid service):
 * find the red screens, turn their white text into black on white, read it.
 */
import path from "node:path";
import sharp from "sharp";
import type { Worker } from "tesseract.js";
import { parseTagText, type ShopTag } from "./tagText";

/** [width the screen is enlarged to, black/white cut-off]: tried in turn until one reads. */
const TRIES: Array<[number, number]> = [[1400, 130], [1100, 150], [1800, 115], [900, 140], [1600, 170], [1200, 105]];

/** Red screens are searched on a grid of this many pixels. */
const CELL = 8;

type Box = { left: number; top: number; width: number; height: number; cells: number };

function redScreens(rgb: Buffer, W: number, H: number): Box[] {
  const gw = Math.floor(W / CELL);
  const gh = Math.floor(H / CELL);
  const red = new Uint8Array(gw * gh);
  for (let y = 0; y < gh; y++) {
    for (let x = 0; x < gw; x++) {
      const i = ((y * CELL + 4) * W + x * CELL + 4) * 3;
      if (rgb[i] > 130 && rgb[i + 1] < 75 && rgb[i + 2] < 75) red[y * gw + x] = 1;
    }
  }
  const seen = new Uint8Array(gw * gh);
  const boxes: Box[] = [];
  for (let start = 0; start < gw * gh; start++) {
    if (!red[start] || seen[start]) continue;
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
        if (q >= 0 && q < gw * gh && red[q] && !seen[q]) {
          seen[q] = 1;
          stack.push(q);
        }
      }
    }
    const w = x1 - x0 + 1;
    const h = y1 - y0 + 1;
    // A screen is a solid red rectangle a bit wider than high; posters and boxes are read too and hold no code.
    if (w >= 18 && h >= 14 && n / (w * h) > 0.55 && w / h > 0.8 && w / h < 2.4) {
      const left = x0 * CELL + 4;
      const top = y0 * CELL + 4;
      boxes.push({ left, top, width: Math.min(W - left, (x1 - x0) * CELL + CELL / 2), height: Math.min(H - top, (y1 - y0) * CELL + CELL / 2), cells: n });
    }
  }
  return boxes.sort((a, b) => b.cells - a.cells).slice(0, 8);
}

/** Light pixels (the text) become black, the rest white, with a white margin around. */
async function blackOnWhite(image: sharp.Sharp, level: number): Promise<Buffer> {
  const { data, info } = await image.raw().toBuffer({ resolveWithObject: true });
  const out = Buffer.alloc(info.width * info.height);
  for (let i = 0; i < out.length; i++) out[i] = data[i * info.channels] > level ? 0 : 255;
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

/** One reader, one photo at a time. */
let queue: Promise<unknown> = Promise.resolve();

async function readOne(photo: Buffer): Promise<ShopTag[]> {
  const { data, info } = await sharp(photo)
    .rotate()
    .resize({ width: 3200, height: 3200, fit: "inside", withoutEnlargement: true })
    .removeAlpha()
    .toColourspace("srgb")
    .raw()
    .toBuffer({ resolveWithObject: true });
  const ocr = await reader();
  const out = new Map<string, ShopTag>();
  for (const box of redScreens(data, info.width, info.height)) {
    const { left, top, width, height } = box;
    // White text on red: the green channel alone separates them.
    const green = Buffer.alloc(width * height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) green[y * width + x] = data[((top + y) * info.width + left + x) * 3 + 1];
    }
    const screen = { raw: { width, height, channels: 1 as const } };

    // The whole screen: style code, name, recommended price. Enlarge first, then cut to black and white.
    let tag: ShopTag | null = null;
    let lines: string[] = [];
    for (const [wide, level] of TRIES) {
      const page = await blackOnWhite(sharp(green, screen).resize({ width: wide }), level);
      await ocr.setParameters({ tessedit_pageseg_mode: "6" as never, tessedit_char_whitelist: "" });
      lines = (await ocr.recognize(page)).data.text.split("\n").filter((l) => l.trim());
      tag = parseTagText(lines, "");
      if (tag) break;
    }
    if (!tag || out.has(tag.styleColor)) continue;

    // The big price always sits in the bottom band of the screen: read it alone, twice the same or nothing.
    const bandTop = Math.round(height * 0.72);
    const band = { left: Math.round(width * 0.01), top: bandTop, width: Math.round(width * 0.82), height: height - bandTop };
    const seen = new Map<number, number>();
    for (const [, level] of [...TRIES, [0, 165], [0, 110]]) {
      const big = await blackOnWhite(sharp(green, screen).extract(band).resize({ height: 150, kernel: "cubic" }), level);
      await ocr.setParameters({ tessedit_pageseg_mode: "7" as never, tessedit_char_whitelist: "CHF0123456789.," });
      const price = parseTagText(lines, (await ocr.recognize(big)).data.text)?.priceChf;
      if (price == null) continue;
      seen.set(price, (seen.get(price) ?? 0) + 1);
      if (seen.get(price) === 2) break;
    }
    const agreed = [...seen].find(([, n]) => n >= 2);
    out.set(tag.styleColor, { ...tag, priceChf: agreed ? agreed[0] : null });
  }
  return [...out.values()];
}

export function readShopTags(photo: Buffer): Promise<ShopTag[]> {
  const run = queue.then(() => readOne(photo));
  queue = run.catch(() => {});
  return run;
}
