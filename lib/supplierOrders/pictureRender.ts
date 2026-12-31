import "server-only";
import type { PrismaClient } from "@prisma/client";
import sharp from "sharp";
import { MODELS_PER_PICTURE, photoUrlAllowed, pictureGroups, pictureLayout, picturePages, type PhotoSlot, type PictureLine } from "./picture";
import { SupplierOrderError } from "./status";

/**
 * Draws the WhatsApp picture of a supplier order (layout: picture.ts): the SVG becomes a PNG and each model's
 * photo is fetched, fitted on white and laid on its slot. A photo that does not load leaves « No photo ».
 */

const PHOTO_TIMEOUT_MS = 6000;
const PHOTO_MAX_BYTES = 8 * 1024 * 1024;

async function fetchPhoto(slot: PhotoSlot): Promise<Buffer | null> {
  if (!slot.imageUrl || !photoUrlAllowed(slot.imageUrl)) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), PHOTO_TIMEOUT_MS);
  try {
    const res = await fetch(slot.imageUrl, { signal: ctrl.signal, headers: { Accept: "image/*" }, redirect: "follow" });
    if (!res.ok) return null;
    const length = Number(res.headers.get("content-length") ?? 0);
    if (length > PHOTO_MAX_BYTES) return null;
    const body = Buffer.from(await res.arrayBuffer());
    if (body.length > PHOTO_MAX_BYTES) return null;
    const inner = slot.size - 16;
    const fitted = await sharp(body).resize(inner, inner, { fit: "contain", background: "#ffffff" }).flatten({ background: "#ffffff" }).png().toBuffer();
    // A white tile with rounded corners under the photo, so a product shot on white reads as a card.
    const tile = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${slot.size}" height="${slot.size}"><rect width="${slot.size}" height="${slot.size}" rx="16" fill="#ffffff" stroke="#e2e8f0" stroke-width="2"/></svg>`);
    return await sharp(tile).composite([{ input: fitted, left: 8, top: 8 }]).png().toBuffer();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export type OrderPicture = { png: Buffer; page: number; pages: number; reference: string };

export async function renderOrderPicture(db: PrismaClient, id: string, page: number): Promise<OrderPicture> {
  const order = await db.supplierPurchaseOrder.findUnique({
    where: { id },
    select: { reference: true, orderedAt: true, createdAt: true, lines: { orderBy: { lineNo: "asc" }, select: { productName: true, sizeLabel: true, sku: true, gtin: true, quantity: true, status: true, imageUrl: true } } },
  });
  if (!order) throw new SupplierOrderError("Commande fournisseur introuvable.", 404);
  return drawOrderPicture({ reference: order.reference, when: order.orderedAt ?? order.createdAt, lines: order.lines, page });
}

/** The picture of one page from the lines themselves (no database). */
export async function drawOrderPicture(input: { reference: string; when: Date; lines: PictureLine[]; page: number }): Promise<OrderPicture> {
  const groups = pictureGroups(input.lines);
  if (!groups.length) throw new SupplierOrderError("Aucune ligne à montrer.", 409);
  const pages = picturePages(groups.length);
  const p = Math.min(Math.max(1, Math.floor(input.page) || 1), pages);
  const shown = groups.slice((p - 1) * MODELS_PER_PICTURE, p * MODELS_PER_PICTURE);
  const layout = pictureLayout({
    reference: input.reference,
    dateText: input.when.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "Europe/Zurich" }),
    page: p,
    pages,
    groups: shown,
    totalModels: groups.length,
    totalPairs: groups.reduce((n, g) => n + g.quantity, 0),
  });
  const photos = await Promise.all(layout.photos.map(async (slot) => ({ slot, png: await fetchPhoto(slot) })));
  const png = await sharp(Buffer.from(layout.svg))
    .composite(photos.filter((x) => x.png).map((x) => ({ input: x.png as Buffer, left: x.slot.left, top: x.slot.top })))
    .png({ compressionLevel: 9 })
    .toBuffer();
  return { png, page: p, pages, reference: input.reference };
}
