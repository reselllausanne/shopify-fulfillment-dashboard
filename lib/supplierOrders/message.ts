import { splitSizeFromName } from "./sizeInName";

/**
 * The message a person pastes into WhatsApp to pass a supplier order, and the wa.me link that opens WhatsApp with
 * it. Pure: the app never sends anything itself; WhatsApp opens with the text and the person presses send.
 */

export type MessageLine = {
  productName: string;
  sizeLabel?: string | null;
  /** The model reference the supplier knows (style code). */
  sku?: string | null;
  /** Joins a line without reference to the model whose barcode it carries. */
  gtin?: string | null;
  quantity: number;
  /** Cancelled lines are left out. */
  status?: string | null;
};

export type MessageSize = { sizeLabel: string | null; quantity: number };
export type MessageGroup = { productName: string; sku: string | null; quantity: number; sizes: MessageSize[] };

const squash = (v: unknown) => String(v ?? "").replace(/\s+/g, " ").trim();
const pairs = (n: number) => `${n} ${n === 1 ? "pair" : "pairs"}`;

const APPAREL = ["XXS", "XS", "S", "M", "L", "XL", "XXL", "XXXL"];

/** Sort key of a size: "40" < "42" < "42.5" < "42 2/3" < "43"; "EU 42" reads as 42; S < M < L for clothes. */
export function sizeValue(label: string | null | undefined): number {
  const s = squash(label);
  if (!s) return Number.POSITIVE_INFINITY;
  const word = APPAREL.indexOf(s.toUpperCase());
  if (word >= 0) return 10_000 + word;
  const m = /(\d+(?:[.,]\d+)?)(?:\s+(\d)\/(\d))?/.exec(s);
  if (!m) return Number.POSITIVE_INFINITY;
  const base = Number(m[1].replace(",", "."));
  const fraction = m[2] && m[3] && Number(m[3]) > 0 ? Number(m[2]) / Number(m[3]) : 0;
  return base + fraction;
}

/**
 * Pure: the model's code without the size some warehouse articles carry in it ("ID2064-36-2-3" for EU 36 2/3,
 * "BQ5453-001-23.5" for 23.5), so every size of one model lands in one card.
 */
export function modelCode(styleCode: string | null | undefined, sizeLabel: string | null | undefined): string | null {
  const s = squash(styleCode).toUpperCase();
  if (!s) return null;
  const size = squash(sizeLabel).toUpperCase().replace(/^(EU|US)\s+/, "");
  if (!size) return s;
  const forms = new Set([size, size.replace(/\s+/g, "-").replace(/\//g, "-"), size.replace(/\s+/g, ""), size.replace(/[.,]/g, "-")]);
  for (const f of forms) if (f && s.length > f.length + 1 && s.endsWith(`-${f}`)) return s.slice(0, -(f.length + 1));
  return s;
}

/** "EU 40.5" and "40.5" are one size. */
const sizeKeyOf = (label: string | null) => (label ?? "").toLowerCase().replace(/^eu\s*(?=\d)/, "").replace(",", ".");

/** A manufacturer reference ("IM6687-262", "1016223-CHE"): precise enough to tell a model whatever its name. */
const isStyle = (sku: string | null): sku is string => Boolean(sku && sku.length >= 6 && /\d{3}/.test(sku));

export type ModelLines<T> = { key: string; productName: string; sku: string | null; quantity: number; sizes: { sizeLabel: string | null; quantity: number; lines: T[] }[] };

/**
 * The lines of an order by model, then by size. Théo 28.12: the same Dunk came once from the customer orders
 * ("Nike Dunk Low Retro", IM6687-262, 39) and once from the stock ("… Khaki Team Red Pearl White", IM6687-262-39,
 * 39), and the supplier read eight models. The reference without its size tells the model; without reference, the
 * barcode another line shares, else the name.
 */
export function groupLines<T extends MessageLine>(lines: T[]): ModelLines<T>[] {
  const read = lines
    .map((line) => {
      // Galaxus writes the size only in the name, "Ugg Classic Ultra Mini (38)": the size goes to its place.
      const split = splitSizeFromName(line.productName, line.sizeLabel);
      const sku = modelCode(line.sku, split.sizeLabel);
      return { line, name: split.productName, size: split.sizeLabel, sku, gtin: String(line.gtin ?? "").replace(/\D/g, "").replace(/^0+/, ""), quantity: Math.floor(Number(line.quantity)) };
    })
    .filter((r) => r.name && Number.isFinite(r.quantity) && r.quantity > 0);
  const styleOfGtin = new Map<string, string>();
  for (const r of read) if (r.gtin && isStyle(r.sku) && !styleOfGtin.has(r.gtin)) styleOfGtin.set(r.gtin, r.sku);

  const groups = new Map<string, ModelLines<T> & { bySize: Map<string, ModelLines<T>["sizes"][number]> }>();
  for (const r of read) {
    const sku = r.sku ?? (r.gtin ? (styleOfGtin.get(r.gtin) ?? null) : null);
    const key = isStyle(sku) ? `ref|${sku}` : `${r.name.toLowerCase()}|${(sku ?? "").toLowerCase()}`;
    let group = groups.get(key);
    if (!group) {
      group = { key, productName: r.name, sku, quantity: 0, sizes: [], bySize: new Map() };
      groups.set(key, group);
    }
    // The fullest name says the colour.
    if (r.name.length > group.productName.length) group.productName = r.name;
    const sizeKey = sizeKeyOf(r.size);
    let size = group.bySize.get(sizeKey);
    if (!size) {
      size = { sizeLabel: r.size, quantity: 0, lines: [] };
      group.bySize.set(sizeKey, size);
    }
    size.quantity += r.quantity;
    size.lines.push(r.line);
    group.quantity += r.quantity;
  }
  return [...groups.values()]
    .map(({ bySize, ...g }) => {
      const sizes = [...bySize.values()];
      // "39" next to "EU 40.5": one way of writing for the whole model.
      const mixed = new Set(sizes.filter((s) => /\d/.test(s.sizeLabel ?? "")).map((s) => /^eu/i.test(s.sizeLabel ?? ""))).size > 1;
      return {
        ...g,
        sizes: sizes
          .map((s) => (mixed ? { ...s, sizeLabel: s.sizeLabel?.replace(/^eu\s*(?=\d)/i, "") ?? null } : s))
          .sort((a, b) => sizeValue(a.sizeLabel) - sizeValue(b.sizeLabel) || (a.sizeLabel ?? "").localeCompare(b.sizeLabel ?? "", "fr")),
      };
    })
    .sort((a, b) => a.productName.localeCompare(b.productName, "fr", { sensitivity: "base" }) || (a.sku ?? "").localeCompare(b.sku ?? "", "fr"));
}

/** The lines as the supplier reads them: one entry per model, its sizes in order, the same size counted once. */
export function groupForMessage(lines: MessageLine[]): MessageGroup[] {
  return groupLines(lines.filter((l) => l.status !== "CANCELLED")).map((g) => ({
    productName: g.productName,
    sku: g.sku,
    quantity: g.quantity,
    sizes: g.sizes.map(({ sizeLabel, quantity }) => ({ sizeLabel, quantity })),
  }));
}

/**
 * Ready to paste, in English (the supplier is abroad; the admin screens stay in French): the order reference, then each model with its sizes and quantities, the total, and
 * the question the supplier answers (availability, price, delay).
 */
export function buildWhatsAppMessage(input: { reference: string; lines: MessageLine[] }): string {
  const groups = groupForMessage(input.lines);
  const total = groups.reduce((n, g) => n + g.quantity, 0);
  const out: string[] = ["Hello,", "", `Here is our order ${squash(input.reference)}:`, ""];
  groups.forEach((g, i) => {
    out.push(`${i + 1}. ${g.productName}${g.sku ? ` (ref. ${g.sku})` : ""}`);
    for (const s of g.sizes) out.push(`   - ${s.sizeLabel ? `Size ${s.sizeLabel}` : "Size not specified"}: ${pairs(s.quantity)}`);
    out.push("");
  });
  out.push(`Total: ${pairs(total)}.`, "", "Please confirm availability, price and shipping time. Thank you.");
  return out.join("\n");
}

/**
 * The number as wa.me wants it: country code and digits only ("+86 138 0013 8000" → "8613800138000").
 * Null when it cannot be used: empty, or written the national way (leading 0: the country is unknown).
 */
export function whatsappNumber(raw: string | null | undefined): string | null {
  // "+41 (0)79 …": the (0) is the national trunk prefix, never dialled from abroad.
  const s = String(raw ?? "").replace(/\(0\)/g, "").trim();
  if (!s) return null;
  let digits: string;
  if (s.startsWith("+")) digits = s.slice(1).replace(/\D/g, "");
  else {
    const plain = s.replace(/\D/g, "");
    if (plain.startsWith("00")) digits = plain.slice(2);
    else if (plain.startsWith("0")) return null;
    else digits = plain;
  }
  return /^[1-9]\d{7,14}$/.test(digits) ? digits : null;
}

/**
 * The link that opens WhatsApp with the message written (wa.me, documented by WhatsApp). With a usable number the
 * chat with the supplier opens; without one, WhatsApp asks whom to send it to. Nothing is sent by opening it.
 */
export function whatsappLink(phone: string | null | undefined, text: string): { url: string; direct: boolean } {
  const number = whatsappNumber(phone);
  const query = `text=${encodeURIComponent(text)}`;
  return number ? { url: `https://wa.me/${number}?${query}`, direct: true } : { url: `https://wa.me/?${query}`, direct: false };
}
