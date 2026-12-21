import { SupplierOrderError, type HeaderField, type LineField } from "./status";
import { CURRENCIES, SUPPLIER_CHANNELS, isCurrency, isSupplierChannel, type Currency, type SupplierChannel } from "./types";

/**
 * What a person typed, read and checked before anything is written. Pure. Every refusal says what to fix,
 * in French, through SupplierOrderError (HTTP 400).
 */

type Body = Record<string, unknown>;

const has = (body: Body, key: string) => Object.prototype.hasOwnProperty.call(body, key);

/** One line of text: spaces squashed, cut to `max`; empty → null. */
export function oneLine(v: unknown, max: number): string | null {
  const s = String(v ?? "").replace(/\s+/g, " ").trim();
  return s ? s.slice(0, max) : null;
}

/** Free text (notes): line breaks kept, cut to `max`; empty → null. */
export function freeText(v: unknown, max: number): string | null {
  const s = String(v ?? "").trim();
  return s ? s.slice(0, max) : null;
}

/** "12.50", "12,5", "1'250", 12.5 → a number with two decimals; empty → null; negative or absurd → refused. */
export function parseMoney(v: unknown, field: string): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Number(String(v).replace(/[\s']/g, "").replace(",", "."));
  if (!Number.isFinite(n) || n < 0 || n > 10_000_000) throw new SupplierOrderError(`${field} : montant invalide.`);
  return Math.round(n * 100) / 100;
}

export function parseQuantity(v: unknown): number {
  const n = typeof v === "number" ? v : Number(String(v ?? "").trim());
  if (!Number.isInteger(n) || n < 1 || n > 10_000) throw new SupplierOrderError("Quantité : un nombre entier de 1 à 10 000.");
  return n;
}

export function parseDate(v: unknown, field: string): Date | null {
  if (v === null || v === undefined || v === "") return null;
  const d = new Date(String(v));
  if (Number.isNaN(d.getTime())) throw new SupplierOrderError(`${field} : date illisible.`);
  return d;
}

/** A barcode as text, digits only (8 to 14); empty → null. */
export function parseGtin(v: unknown): string | null {
  const s = String(v ?? "").replace(/\s+/g, "");
  if (!s) return null;
  if (!/^\d{8,14}$/.test(s)) throw new SupplierOrderError("Code-barres : 8 à 14 chiffres.");
  return s;
}

function parseBool(v: unknown): boolean {
  if (typeof v === "boolean") return v;
  return ["1", "true", "yes", "on", "oui"].includes(String(v ?? "").trim().toLowerCase());
}

function parseImageUrl(v: unknown): string | null {
  const s = oneLine(v, 500);
  if (!s) return null;
  if (!/^https?:\/\/\S+$/i.test(s)) throw new SupplierOrderError("Photo : un lien web (https://…).");
  return s;
}

// ───────────────────────────── Suppliers ─────────────────────────────

export type SupplierInput = {
  name: string;
  channel: SupplierChannel;
  phone: string | null;
  email: string | null;
  website: string | null;
  currency: Currency;
  leadTimeDays: number | null;
  shippingFee: number | null;
  notes: string | null;
  active: boolean;
};

/** A new supplier (`partial` false: every field, defaults for the missing ones) or the fields of a change. */
export function parseSupplierInput(body: Body, partial: boolean): Partial<SupplierInput> {
  const out: Partial<SupplierInput> = {};
  const want = (key: keyof SupplierInput) => !partial || has(body, key);
  if (want("name")) {
    const name = oneLine(body.name, 120);
    if (!name) throw new SupplierOrderError("Nom du fournisseur manquant.");
    out.name = name;
  }
  if (want("channel")) {
    const channel = String(body.channel ?? "WHATSAPP").trim().toUpperCase();
    if (!isSupplierChannel(channel)) throw new SupplierOrderError(`Canal : ${SUPPLIER_CHANNELS.join(", ")}.`);
    out.channel = channel;
  }
  if (want("phone")) {
    const phone = cleanPhone(body.phone);
    if (phone && !/^[+\d\s().-]{4,40}$/.test(phone)) throw new SupplierOrderError("Numéro : chiffres, espaces et + seulement (ex. +86 138 0013 8000).");
    out.phone = phone;
  }
  if (want("email")) {
    const email = oneLine(body.email, 160);
    if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new SupplierOrderError("E-mail invalide.");
    out.email = email;
  }
  if (want("website")) out.website = oneLine(body.website, 300);
  if (want("currency")) {
    const currency = String(body.currency ?? "USD").trim().toUpperCase();
    if (!isCurrency(currency)) throw new SupplierOrderError(`Monnaie : ${CURRENCIES.join(", ")}.`);
    out.currency = currency;
  }
  if (want("leadTimeDays")) {
    const raw = body.leadTimeDays;
    if (raw === null || raw === undefined || raw === "") out.leadTimeDays = null;
    else {
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 0 || n > 365) throw new SupplierOrderError("Délai : un nombre de jours de 0 à 365.");
      out.leadTimeDays = n;
    }
  }
  if (want("shippingFee")) out.shippingFee = parseMoney(body.shippingFee, "Frais de port");
  if (want("notes")) out.notes = freeText(body.notes, 2000);
  if (want("active")) out.active = body.active === undefined ? true : parseBool(body.active);
  return out;
}

// ───────────────────────────── Order header ─────────────────────────────

export type HeaderInput = {
  supplierId?: string;
  currency?: Currency;
  shippingFee?: number | null;
  supplierRef?: string | null;
  carrier?: string | null;
  trackingNumber?: string | null;
  expectedAt?: Date | null;
  notes?: string | null;
};

export const HEADER_LABEL: Record<HeaderField, string> = {
  supplierId: "Fournisseur",
  currency: "Monnaie",
  shippingFee: "Frais de port",
  supplierRef: "Référence du fournisseur",
  carrier: "Transporteur",
  trackingNumber: "Numéro de suivi",
  expectedAt: "Arrivée prévue",
  notes: "Notes",
};

/** Only the fields present in the body. */
export function parseHeaderInput(body: Body): HeaderInput {
  const out: HeaderInput = {};
  if (has(body, "supplierId")) {
    const id = oneLine(body.supplierId, 64);
    if (!id) throw new SupplierOrderError("Choisir le fournisseur.");
    out.supplierId = id;
  }
  if (has(body, "currency")) {
    const currency = String(body.currency ?? "").trim().toUpperCase();
    if (!isCurrency(currency)) throw new SupplierOrderError(`Monnaie : ${CURRENCIES.join(", ")}.`);
    out.currency = currency;
  }
  if (has(body, "shippingFee")) out.shippingFee = parseMoney(body.shippingFee, "Frais de port");
  if (has(body, "supplierRef")) out.supplierRef = oneLine(body.supplierRef, 120);
  if (has(body, "carrier")) out.carrier = oneLine(body.carrier, 80);
  if (has(body, "trackingNumber")) out.trackingNumber = oneLine(body.trackingNumber, 80);
  if (has(body, "expectedAt")) out.expectedAt = parseDate(body.expectedAt, "Arrivée prévue");
  if (has(body, "notes")) out.notes = freeText(body.notes, 2000);
  return out;
}

// ───────────────────────────── Lines ─────────────────────────────

export type LineInput = {
  productName: string;
  sizeLabel: string | null;
  gtin: string | null;
  sku: string | null;
  imageUrl: string | null;
  quantity: number;
  unitPrice: number | null;
  note: string | null;
};

export const LINE_LABEL: Record<LineField, string> = {
  productName: "Modèle",
  sizeLabel: "Taille",
  gtin: "Code-barres",
  sku: "Référence",
  imageUrl: "Photo",
  quantity: "Quantité",
  unitPrice: "Prix",
  note: "Note",
  orderBookUnitId: "Commande client",
};

/** A new line (model required, one pair unless said) or the fields of a change (`orderBookUnitId: null` detaches). */
export function parseLineInput(body: Body, partial: boolean): Partial<LineInput> & { orderBookUnitId?: null } {
  const out: Partial<LineInput> & { orderBookUnitId?: null } = {};
  const want = (key: keyof LineInput) => !partial || has(body, key);
  if (want("productName")) {
    const name = oneLine(body.productName, 200);
    if (!name) throw new SupplierOrderError("Modèle manquant.");
    out.productName = name;
  }
  if (want("sizeLabel")) out.sizeLabel = oneLine(body.sizeLabel, 40);
  if (want("gtin")) out.gtin = parseGtin(body.gtin);
  if (want("sku")) out.sku = oneLine(body.sku, 60);
  if (want("imageUrl")) out.imageUrl = parseImageUrl(body.imageUrl);
  if (want("quantity")) out.quantity = body.quantity === undefined || body.quantity === null || body.quantity === "" ? 1 : parseQuantity(body.quantity);
  if (want("unitPrice")) out.unitPrice = parseMoney(body.unitPrice, "Prix");
  if (want("note")) out.note = freeText(body.note, 500);
  if (partial && has(body, "orderBookUnitId")) {
    if (body.orderBookUnitId !== null) throw new SupplierOrderError("Une ligne se relie à une commande client seulement depuis « Commandes à acheter ».");
    out.orderBookUnitId = null;
  }
  return out;
}


/**
 * A number pasted from WhatsApp or a phone's contact card carries invisible marks (text direction U+202A/U+202C,
 * U+2066–U+2069, zero-width spaces) and typographic spaces or dashes: drop the marks, keep plain spaces and dashes.
 */
export function cleanPhone(v: unknown): string {
  return String(v ?? "")
    .replace(/\p{Cf}/gu, "")
    .replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ")
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 40);
}

/** New lines typed by hand (at most 200 at once); a refusal names the line. */
export function parseLines(v: unknown): LineInput[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new SupplierOrderError("Lignes illisibles.");
  if (v.length > 200) throw new SupplierOrderError("200 lignes au plus à la fois.");
  return v.map((raw, i) => {
    try {
      return parseLineInput(raw && typeof raw === "object" ? (raw as Body) : {}, false) as LineInput;
    } catch (err) {
      if (err instanceof SupplierOrderError) throw new SupplierOrderError(`Ligne ${i + 1} : ${err.message}`);
      throw err;
    }
  });
}

/** Ids of lines or pairs sent by the screen (uuid-like), without duplicates. */
export function parseIds(v: unknown, max = 500): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new SupplierOrderError("Liste illisible.");
  const ids = [...new Set(v.map((x) => String(x ?? "").trim()).filter((x) => /^[A-Za-z0-9-]{8,64}$/.test(x)))];
  if (ids.length > max) throw new SupplierOrderError(`${max} éléments au plus à la fois.`);
  return ids;
}
