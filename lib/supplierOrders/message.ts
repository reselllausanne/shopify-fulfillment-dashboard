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

/** The lines as the supplier reads them: one entry per model, its sizes in order, the same size counted once. */
export function groupForMessage(lines: MessageLine[]): MessageGroup[] {
  const groups = new Map<string, MessageGroup & { bySize: Map<string, MessageSize> }>();
  for (const line of lines) {
    if (line.status === "CANCELLED") continue;
    const quantity = Math.floor(Number(line.quantity));
    // Galaxus writes the size only in the name, "Ugg Classic Ultra Mini (38)": the size goes to its place.
    const split = splitSizeFromName(line.productName, line.sizeLabel);
    const name = split.productName;
    if (!name || !Number.isFinite(quantity) || quantity <= 0) continue;
    const sku = squash(line.sku) || null;
    const key = `${name.toLowerCase()}|${(sku ?? "").toLowerCase()}`;
    let group = groups.get(key);
    if (!group) {
      group = { productName: name, sku, quantity: 0, sizes: [], bySize: new Map() };
      groups.set(key, group);
    }
    const size = split.sizeLabel;
    const sizeKey = (size ?? "").toLowerCase();
    const known = group.bySize.get(sizeKey);
    if (known) known.quantity += quantity;
    else group.bySize.set(sizeKey, { sizeLabel: size, quantity });
    group.quantity += quantity;
  }
  return [...groups.values()]
    .map(({ bySize, ...g }) => ({
      ...g,
      sizes: [...bySize.values()].sort((a, b) => sizeValue(a.sizeLabel) - sizeValue(b.sizeLabel) || (a.sizeLabel ?? "").localeCompare(b.sizeLabel ?? "", "fr")),
    }))
    .sort((a, b) => a.productName.localeCompare(b.productName, "fr", { sensitivity: "base" }) || (a.sku ?? "").localeCompare(b.sku ?? "", "fr"));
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
