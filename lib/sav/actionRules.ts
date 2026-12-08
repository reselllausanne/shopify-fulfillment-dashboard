import type { Decision, SavOrder } from "./rules";

/**
 * Who may press which SAV button, and how a refund is laid out. Pure: no database, no network.
 * The verdicts come from lib/sav/rules.ts; this file only turns "possible / owner agreement / not possible"
 * into yes or no for one person, one action, one amount.
 */

export type SavActionKind = "CANCEL" | "GESTURE" | "REFUND_SHIPPING" | "ADDRESS_CHANGE";
export const SAV_ACTION_KINDS: readonly SavActionKind[] = ["CANCEL", "GESTURE", "REFUND_SHIPPING", "ADDRESS_CHANGE"];

export type ActorRole = "admin" | "sav" | "logistics";

/** An owner agreement that has not been used yet. */
export type Agreement = { id: string; action: string | null; lineId: string | null; amount: number | null };

export type Authorization = { ok: true; requestId: string | null } | { ok: false; reason: string };

const round2 = (n: number) => Math.round(n * 100) / 100;
const sameLine = (a: string | null | undefined, b: string | null | undefined) => (a ?? null) === (b ?? null);

export function authorizeAction(input: {
  kind: SavActionKind;
  lineId: string | null;
  /** Amount asked (goodwill refund). */
  amount: number | null;
  role: ActorRole;
  decisions: Decision[];
  agreements: Agreement[];
  /** Goodwill refunds already made on this order from the order file. */
  gesturesDone: number;
  currency: string;
}): Authorization {
  const { kind, lineId, role } = input;
  if (role !== "admin" && role !== "sav") return { ok: false, reason: "Cette action est réservée au SAV et à Théo." };
  const decision = input.decisions.find((d) => d.action === kind && sameLine(d.lineId, lineId));
  if (!decision) return { ok: false, reason: "Cette action ne s'applique pas à cette commande dans son état actuel." };
  if (decision.verdict === "NO") return { ok: false, reason: decision.reason };
  const agreement = input.agreements.find((a) => a.action === kind && sameLine(a.lineId, lineId)) ?? null;

  if (decision.verdict === "ASK") {
    if (role === "admin") return { ok: true, requestId: agreement?.id ?? null };
    if (!agreement) return { ok: false, reason: "Il faut l'accord de Théo : utiliser « Demander à Théo », puis revenir ici une fois l'accord donné." };
    if (kind !== "GESTURE") return { ok: true, requestId: agreement.id };
  }

  if (kind === "GESTURE") {
    const amount = input.amount;
    if (amount === null || !Number.isFinite(amount) || amount <= 0) return { ok: false, reason: "Indiquer le montant du geste." };
    const ceiling = decision.amount ?? 0;
    const total = round2(input.gesturesDone + amount);
    if (total <= ceiling) return { ok: true, requestId: null };
    if (role === "admin") return { ok: true, requestId: agreement?.id ?? null };
    if (agreement && agreement.amount !== null && amount <= agreement.amount) return { ok: true, requestId: agreement.id };
    const done = input.gesturesDone > 0 ? ` (déjà fait sur cette commande : ${input.gesturesDone.toFixed(2)} ${input.currency})` : "";
    return {
      ok: false,
      reason: agreement
        ? `L'accord de Théo couvre ${(agreement.amount ?? 0).toFixed(2)} ${input.currency} : le montant demandé le dépasse.`
        : `Sans accord, un geste va jusqu'à ${ceiling.toFixed(2)} ${input.currency}${done}. Au-delà : demander à Théo, avec le montant.`,
    };
  }
  return { ok: true, requestId: agreement?.id ?? null };
}

/**
 * Cancelling the last article still on an order that has shipped nothing cancels the whole order (delivery
 * fee and services are refunded too). Otherwise only the line is removed and refunded.
 */
export function cancelMode(order: Pick<SavOrder, "lines">, lineId: string): "CANCEL_ORDER" | "CANCEL_LINE" {
  const live = order.lines.filter((l) => l.stage !== "REMOVED");
  const nothingShipped = order.lines.every((l) => l.stage !== "SHIPPED");
  return nothingShipped && live.length === 1 && live[0].id === lineId ? "CANCEL_ORDER" : "CANCEL_LINE";
}

export type RefundSource = { parentId: string; gateway: string; label: string; max: number };
export type RefundPart = { parentId: string; gateway: string; label: string; amount: number };

/** Lay an amount over the payments it can go back to, in order. Null when it does not fit. */
export function splitRefund(amount: number, sources: RefundSource[]): RefundPart[] | null {
  let left = Math.round(amount * 100);
  if (!Number.isFinite(left) || left <= 0) return null;
  const parts: RefundPart[] = [];
  for (const s of sources) {
    if (left <= 0) break;
    const take = Math.min(left, Math.round(s.max * 100));
    if (take <= 0) continue;
    parts.push({ parentId: s.parentId, gateway: s.gateway, label: s.label, amount: take / 100 });
    left -= take;
  }
  return left > 0 ? null : parts;
}

export type AddressFields = {
  firstName: string;
  lastName: string;
  company: string;
  address1: string;
  address2: string;
  zip: string;
  city: string;
  countryCode: string;
  phone: string;
};

export const EMPTY_ADDRESS: AddressFields = { firstName: "", lastName: "", company: "", address1: "", address2: "", zip: "", city: "", countryCode: "CH", phone: "" };

/** Trimmed copy, or the sentence saying what is missing. */
export function checkAddress(raw: Partial<Record<keyof AddressFields, unknown>> | null | undefined): { ok: true; address: AddressFields } | { ok: false; reason: string } {
  const s = (k: keyof AddressFields, max: number) => String(raw?.[k] ?? "").trim().slice(0, max);
  const address: AddressFields = {
    firstName: s("firstName", 60),
    lastName: s("lastName", 60),
    company: s("company", 80),
    address1: s("address1", 120),
    address2: s("address2", 120),
    zip: s("zip", 12),
    city: s("city", 80),
    // Not cut to two letters: "Suisse" must be refused, not read as "SU".
    countryCode: s("countryCode", 20).toUpperCase(),
    phone: s("phone", 30),
  };
  if (!address.lastName && !address.company) return { ok: false, reason: "Il manque le nom du destinataire." };
  if (!address.address1) return { ok: false, reason: "Il manque la rue et le numéro." };
  if (!address.zip || !address.city) return { ok: false, reason: "Il manque le code postal ou la localité." };
  if (!/^[A-Z]{2}$/.test(address.countryCode)) return { ok: false, reason: "Le pays s'écrit en deux lettres (CH, FR, DE…)." };
  if (address.countryCode === "CH" && !/^\d{4}$/.test(address.zip)) return { ok: false, reason: "Un code postal suisse a quatre chiffres." };
  return { ok: true, address };
}

export const addressOneLine = (a: AddressFields): string =>
  [[a.firstName, a.lastName].filter(Boolean).join(" "), a.company, a.address1, a.address2, [a.zip, a.city].filter(Boolean).join(" "), a.countryCode].filter(Boolean).join(", ");
