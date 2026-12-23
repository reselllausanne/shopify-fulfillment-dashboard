import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { buildSwissPostPayloadToHome, extractSwissPostLabelPayload } from "@/lib/swissPostHomeLabel";
import { requestSwissPostLabel } from "@/lib/swissPost";
import { createS3Storage } from "@/galaxus/storage/s3Storage";
import { buildSwissPostTrackingUrl } from "@/app/lib/swissPostCustomerTracking";
import { resolveFulfillmentHomeAddress, type FulfillmentHomeAddress } from "@/app/lib/fulfillmentHomeAddress";
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from "pdf-lib";

const DEFAULT_LABEL_DIR = path.join(process.cwd(), ".data", "shopify-return-labels");
const LABEL_STORAGE_PREFIX = "return-labels";

function normalizeBaseUrl(value: string) {
  return String(value || "").trim().replace(/\/+$/, "");
}

function extensionToMimeType(extension: string) {
  const ext = String(extension || "").trim().toLowerCase();
  if (ext === "pdf") return "application/pdf";
  if (ext === "png") return "image/png";
  if (ext === "jpg" || ext === "jpeg") return "image/jpeg";
  return "application/octet-stream";
}

function resolveTrackingUrl(identCode: string | null) {
  if (!identCode) return null;
  return buildSwissPostTrackingUrl(identCode);
}

function sanitizeLabelKey(labelKey: string) {
  return labelKey.replace(/[^a-zA-Z0-9._-]/g, "").slice(0, 120);
}

function resolveLabelDirectory() {
  const fromEnv = String(process.env.SHOPIFY_RETURN_LABEL_DIR || "").trim();
  return fromEnv || DEFAULT_LABEL_DIR;
}

export function resolveShopifyReturnLabelPath(labelKey: string) {
  const key = sanitizeLabelKey(labelKey);
  if (!key) {
    throw new Error("Invalid label key");
  }
  const dir = resolveLabelDirectory();
  return path.join(dir, key);
}

export async function readShopifyReturnLabelFile(labelKey: string) {
  const cleanKey = sanitizeLabelKey(labelKey);
  if (!cleanKey) {
    throw new Error("Invalid label key");
  }
  const extension = path.extname(cleanKey).replace(/^\./, "") || "pdf";
  const mimeType = extensionToMimeType(extension);

  // Primary: fetch from Supabase via the stored s3 URL (durable, survives container rebuilds).
  try {
    const storageUrl = await resolveLabelStorageUrl(cleanKey);
    if (storageUrl) {
      const storage = createS3Storage();
      const { content } = await storage.getPdf(storageUrl);
      return { content, filePath: storageUrl, mimeType };
    }
  } catch (supabaseError) {
    console.warn("[RETURN_LABEL] Supabase fetch failed, falling back to local disk", {
      labelKey: cleanKey,
      error: supabaseError instanceof Error ? supabaseError.message : supabaseError,
    });
  }

  // Fallback: local filesystem (labels generated before the Supabase migration).
  const filePath = resolveShopifyReturnLabelPath(cleanKey);
  const content = await fs.readFile(filePath);
  return {
    content,
    filePath,
    mimeType,
  };
}

/**
 * Look up the s3 storage URL for a label key from the DB.
 * Returns null when the label was generated before the Supabase migration
 * (so the caller falls back to the local filesystem).
 */
async function resolveLabelStorageUrl(labelKey: string): Promise<string | null> {
  try {
    const { prisma } = await import("@/app/lib/prisma");
    const row = await (prisma as any).marketplaceReturn.findFirst({
      where: { labelKey },
      select: { labelStorageUrl: true },
    });
    return row?.labelStorageUrl ?? null;
  } catch {
    return null;
  }
}

type GenerateShopifyReturnLabelInput = {
  reference: string;
  publicBaseUrl: string;
  frankingLicenseOverride?: string;
};

export function resolveShopifyReturnFrankingLicense(inputOverride?: string) {
  const override = String(inputOverride || "").trim();
  if (override) return override;
  const returnLicense = String(process.env.SWISS_POST_RETURN_FRANKING_LICENSE || "").trim();
  if (returnLicense) return returnLicense;
  return String(process.env.SWISS_POST_FRANKING_LICENSE || "").trim();
}

export async function generateShopifyReturnLabel(input: GenerateShopifyReturnLabelInput) {
  const baseUrl = normalizeBaseUrl(input.publicBaseUrl);
  if (!baseUrl) {
    throw new Error("Missing public base URL for return label");
  }

  const frankingLicense = resolveShopifyReturnFrankingLicense(input.frankingLicenseOverride);
  const payload = buildSwissPostPayloadToHome({
    reference: input.reference,
    frankingLicenseOverride: frankingLicense,
  });
  const swissResult = await requestSwissPostLabel(payload);
  if (!swissResult.ok) {
    throw new Error(`Swiss Post label generation failed: HTTP ${swissResult.status}`);
  }

  const labelPayload = extractSwissPostLabelPayload(swissResult.data);
  if (!labelPayload?.base64) {
    throw new Error("Swiss Post response missing label content");
  }

  const stored = await storeReturnLabelFile(Buffer.from(labelPayload.base64, "base64"), labelPayload.extension, baseUrl);
  const trackingNumber = labelPayload.identCode || null;
  return {
    ...stored,
    trackingNumber,
    trackingUrl: resolveTrackingUrl(trackingNumber),
    swissResponse: swissResult.data,
  };
}

/** Stores a label file (Supabase first, local disk as fallback) and gives the public URL Shopify links to. */
async function storeReturnLabelFile(labelBuffer: Buffer, extension: string, baseUrl: string) {
  const key = `${crypto.randomUUID().replace(/-/g, "")}.${extension}`;
  const labelKey = sanitizeLabelKey(key);

  // Primary store: Supabase (private bucket, return-labels/ prefix). Durable across
  // container rebuilds and gives a single source of truth for the download URL.
  let labelStorageUrl: string | null = null;
  try {
    const storage = createS3Storage();
    const s3Key = `${LABEL_STORAGE_PREFIX}/${labelKey}`;
    const stored = await storage.uploadPdf(s3Key, labelBuffer);
    labelStorageUrl = stored.storageUrl;
  } catch (supabaseError) {
    console.error("[RETURN_LABEL] Supabase upload failed, falling back to local disk", {
      labelKey,
      error: supabaseError instanceof Error ? supabaseError.message : supabaseError,
    });
  }

  // Fallback store: local filesystem (so the flow still works if Supabase is unavailable).
  const filePath = resolveShopifyReturnLabelPath(labelKey);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, labelBuffer);

  const labelPublicUrl = `${baseUrl}/api/shopify/returns/label/${encodeURIComponent(labelKey)}`;
  return { labelKey, labelPublicUrl, labelStorageUrl, filePath, mimeType: extensionToMimeType(extension) };
}

/** Keeps what the standard PDF fonts can draw (WinAnsi: accents and umlauts are fine). */
function winAnsi(value: string): string {
  return String(value ?? "")
    .normalize("NFC")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[^\x20-\x7E\u00A0-\u00FF\u2013\u2014\u20AC]/g, "");
}

function drawWrapped(page: PDFPage, text: string, opts: { x: number; y: number; width: number; size: number; font: PDFFont; lineGap?: number }): number {
  const words = winAnsi(text).split(/\s+/).filter(Boolean);
  let line = "";
  let y = opts.y;
  const step = opts.size + (opts.lineGap ?? 2);
  for (const word of words) {
    const next = line ? `${line} ${word}` : word;
    if (line && opts.font.widthOfTextAtSize(next, opts.size) > opts.width) {
      page.drawText(line, { x: opts.x, y, size: opts.size, font: opts.font });
      y -= step;
      line = word;
    } else {
      line = next;
    }
  }
  if (line) {
    page.drawText(line, { x: opts.x, y, size: opts.size, font: opts.font });
    y -= step;
  }
  return y;
}

/**
 * The label of a return the customer pays for (card refund, rule of 2026-12-20): our address, the return
 * reference, no postage. The customer sticks it on the parcel and pays at the Post counter. A6, in FR/DE/EN.
 */
export async function buildUnpaidReturnLabelPdf(input: { reference: string; address: FulfillmentHomeAddress }): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([297.64, 419.53]); // A6 portrait
  const regular = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const left = 18;
  const width = 297.64 - 2 * left;
  let y = 395;

  page.drawRectangle({ x: left - 6, y: y - 46, width: width + 12, height: 58, borderColor: rgb(0, 0, 0), borderWidth: 1.5 });
  y = drawWrapped(page, "NON AFFRANCHI – à affranchir à la Poste", { x: left, y, width, size: 11, font: bold });
  y = drawWrapped(page, "Nicht frankiert – bitte an der Post frankieren", { x: left, y, width, size: 9, font: regular });
  y = drawWrapped(page, "Not prepaid – pay the postage at the Post Office", { x: left, y, width, size: 9, font: regular });

  y -= 22;
  page.drawText("Expéditeur / Absender / Sender", { x: left, y, size: 7.5, font: regular });
  for (let i = 0; i < 3; i += 1) {
    y -= 16;
    page.drawLine({ start: { x: left, y }, end: { x: left + width, y }, thickness: 0.5, color: rgb(0.5, 0.5, 0.5) });
  }

  y -= 26;
  page.drawText("Destinataire / Empfänger / To", { x: left, y, size: 7.5, font: regular });
  y -= 18;
  const a = input.address;
  const country = String(a.country || "CH").toUpperCase() === "CH" ? "SUISSE / SCHWEIZ / SWITZERLAND" : a.country;
  for (const line of [a.name1, a.name2, a.street, `${a.zip} ${a.city}`, country]) {
    if (!line) continue;
    y = drawWrapped(page, line, { x: left + 10, y, width: width - 10, size: line === country ? 9 : 13, font: line === country ? regular : bold });
  }

  y -= 16;
  page.drawText("Retour / Rücksendung / Return", { x: left, y, size: 7.5, font: regular });
  y -= 22;
  y = drawWrapped(page, input.reference, { x: left, y, width, size: 20, font: bold });

  y -= 8;
  y = drawWrapped(page, "Collez cette étiquette sur le colis, payez l'envoi au guichet et gardez le récépissé.", { x: left, y, width, size: 7, font: regular, lineGap: 1.5 });
  y = drawWrapped(page, "Etikett aufs Paket kleben, Porto am Schalter bezahlen, Quittung aufbewahren.", { x: left, y, width, size: 7, font: regular, lineGap: 1.5 });
  drawWrapped(page, "Stick this label on the parcel, pay at the counter and keep the receipt.", { x: left, y, width, size: 7, font: regular, lineGap: 1.5 });

  return doc.save();
}

/** Builds and stores the label of a return the customer pays for (no tracking: he gets his own at the Post). */
export async function generateUnpaidReturnLabel(input: { reference: string; publicBaseUrl: string }) {
  const baseUrl = normalizeBaseUrl(input.publicBaseUrl);
  if (!baseUrl) {
    throw new Error("Missing public base URL for return label");
  }
  const pdf = await buildUnpaidReturnLabelPdf({ reference: input.reference, address: resolveFulfillmentHomeAddress() });
  return storeReturnLabelFile(Buffer.from(pdf), "pdf", baseUrl);
}
