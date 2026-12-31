/**
 * Galaxus SAV rules: where a Galaxus order stands and what to answer Galaxus's customer service, by topic.
 * Pure: no database, no network (facts from lib/sav/galaxusFile.ts).
 *
 * Galaxus is a marketplace: its customer service writes, never the customer. Rules (Théo, 2026-12-16):
 * - cancellation asked by mail, pair already shipped: impossible, the customer refuses the parcel or returns it
 *   through Galaxus (template 15b); not shipped yet: « en cours de traitement » (template 15), accept only with Théo;
 * - cancellations that come through the EDI flow are answered by the system, not by the SAV;
 * - a credit note is owed only for units that were invoiced and will not be delivered (cancelled, closed, parcel
 *   back to us, returned). Nothing invoiced: nothing to credit. Never sent without Théo (some may already be settled).
 */

/** The action of a credit note agreement (SavRequest) and of its journal row (SavAction). */
export const CREDIT_NOTE_ACTION = "GALAXUS_CREDIT_NOTE";
/** Journal mode of a credit note that was noted as already settled outside this tool (no document made). */
export const SETTLED_MODE = "SETTLED";
/** Where Galaxus wants credit notes: a PDF by mail, deducted from a later payment (no EDI document for it). */
export const GALAXUS_ACCOUNTING_EMAIL = "accounting@digitecgalaxus.ch";

export type GalaxusUnitFacts = {
  index: number;
  /** Order book state (lib/orderbook/types.ts). */
  state: string;
  since: string;
  supplier: string | null;
  purchasedAt: string | null;
  /** Arrival at our place, when bought. */
  eta: string | null;
  inboundTracking: string | null;
  outTracking: string | null;
};

export type GalaxusLineFacts = {
  id: string;
  lineNumber: number;
  title: string;
  size: string | null;
  gtin: string | null;
  quantity: number;
  /** As invoiced: from the order's tax per unit when the stored rate is 0 (the invoice does the same). */
  vatRate: number;
  unitNet: number;
  /** VAT of one unit in CHF, as on the invoice. */
  unitVat: number;
  unitGross: number;
  /** Arrival Galaxus promised its customer for this line. */
  promisedBy: string | null;
  /** Galaxus no longer expects the position. */
  closedAt: string | null;
  closedReason: string | null;
  shipped: number;
  invoiced: number;
  units: GalaxusUnitFacts[];
};

export type GalaxusFacts = {
  id: string;
  /** The customer's sales order number (Galaxus's support quotes it now and then). */
  orderNumber: string;
  /** The purchase order: what Galaxus's support quotes ("Order", "Auftrag", "Purchase order"), the EDI files and the portal. */
  galaxusOrderId: string;
  /** Sent by us to the end customer; otherwise to Galaxus's warehouse. */
  direct: boolean;
  express: boolean;
  orderedAt: string;
  customer: string;
  language: string | null;
  cancelledAt: string | null;
  cancelReason: string | null;
  lines: GalaxusLineFacts[];
  shipments: { tracking: string | null; carrier: string | null; trackingUrl: string | null; shippedAt: string | null; toldGalaxusAt: string | null }[];
  invoices: { number: string | null; at: string; lineIds: string[]; shipping: number }[];
  invoicedShipping: number;
  cancelRequests: { at: string; answeredAt: string | null; accepted: boolean | null }[];
  supplierCancelsSentAt: string[];
  returns: { kind: "UNDELIVERABLE" | "RETURN"; status: string; at: string; parcel: string | null }[];
  /** Credit notes already made from the SAV file (journal), with what each one credited. */
  /** `settled`: noted as already settled outside this tool (no document made here). */
  creditNotes: { number: string; at: string; amount: number; lines: { lineId: string; quantity: number }[]; shipping: boolean; requestId: string | null; settled?: boolean }[];
};

export type GalaxusSituation = "CANCELLED" | "NOT_BOUGHT" | "ON_THE_WAY" | "HERE" | "PARTLY_SHIPPED" | "SHIPPED" | "CAME_BACK";

export type Verdict = "OK" | "ASK" | "NO";

export type GalaxusTopic = "STATUS" | "CANCEL" | "NOT_RECEIVED" | "WRONG_ITEM" | "ADDRESS" | "CREDIT";

export type GalaxusAnswer = {
  topic: GalaxusTopic;
  verdict: Verdict;
  /** What to do, in one or two sentences. */
  todo: string;
  /** The reply template to start from (docs/sav/modeles.json), or null. */
  template: string | null;
};

export type CreditNoteLine = { lineId: string; title: string; size: string | null; quantity: number; unitNet: number; vatRate: number; net: number; vat: number; invoice: string | null; why: string };

export type CreditNoteQuote = {
  lines: CreditNoteLine[];
  shipping: { net: number; vat: number } | null;
  net: number;
  vat: number;
  gross: number;
  invoices: string[];
};

export type GalaxusAssessment = {
  situation: GalaxusSituation;
  /** One sentence: where the order is. */
  headline: string;
  /** Per unit, what to tell Galaxus. */
  unitWords: string[];
  /** The latest date the customer should have it, when it can be said; null when nothing is bought yet. */
  expectedBy: string | null;
  late: boolean;
  invoiced: boolean;
  answers: GalaxusAnswer[];
  /** What a credit note would contain now (units invoiced that will not be delivered), or null. */
  creditNote: CreditNoteQuote | null;
};

const DAY = 86_400_000;
/** Order book states of a unit that left us (labelled or later). */
export const UNIT_LEFT_STATES: ReadonlySet<string> = new Set(["LABELLED", "HANDED_OVER", "CONFIRMED", "DELIVERED"]);
const LEFT = UNIT_LEFT_STATES;
const HERE = new Set(["ARRIVED", "IN_STOCK", "PICKED", "PACKED"]);
const COMING = new Set(["BOUGHT", "IN_TRANSIT"]);
const DEAD = new Set(["CANCELLED"]);
const r2 = (n: number) => Math.round(n * 100) / 100;
const day = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleDateString("fr-CH", { day: "2-digit", month: "2-digit", year: "numeric", timeZone: "Europe/Zurich" }) : "");

/** Monday to Friday, n days after the date. */
export function addWorkingDays(from: Date, n: number): Date {
  const d = new Date(from.getTime());
  let left = n;
  while (left > 0) {
    d.setUTCDate(d.getUTCDate() + 1);
    const wd = d.getUTCDay();
    if (wd !== 0 && wd !== 6) left--;
  }
  return d;
}

/** From the moment a pair is here to the customer's door: our shipping day plus the Post. */
const HERE_TO_DOOR_WORKING_DAYS = 3;

type UnitView = { line: GalaxusLineFacts; unit: GalaxusUnitFacts | null; status: "SHIPPED" | "HERE" | "COMING" | "NOT_BOUGHT" | "CANCELLED" };

function unitViews(f: GalaxusFacts): UnitView[] {
  const out: UnitView[] = [];
  for (const line of f.lines) {
    // Galaxus' count says how many left, the order book says which: a unit it saw leaving is in that count already.
    let uncounted = line.shipped - line.units.filter((u) => LEFT.has(u.state)).length;
    for (let i = 0; i < Math.max(1, line.quantity); i++) {
      const unit = line.units.find((u) => u.index === i) ?? null;
      let status: UnitView["status"];
      if (unit && LEFT.has(unit.state)) status = "SHIPPED";
      else if (uncounted-- > 0) status = "SHIPPED";
      else if (f.cancelledAt || line.closedAt || (unit && DEAD.has(unit.state))) status = "CANCELLED";
      else if (unit && HERE.has(unit.state)) status = "HERE";
      else if (unit && COMING.has(unit.state)) status = "COMING";
      else status = "NOT_BOUGHT";
      out.push({ line, unit, status });
    }
  }
  return out;
}

const label = (l: GalaxusLineFacts) => `${l.title}${l.size ? ` (${l.size})` : ""}`;

/** What one unit is, in the words the SAV repeats to Galaxus. */
function unitWord(v: UnitView, f: GalaxusFacts): string {
  const name = label(v.line);
  switch (v.status) {
    case "SHIPPED": {
      const s = f.shipments.find((x) => x.tracking && (!v.unit?.outTracking || x.tracking === v.unit.outTracking)) ?? f.shipments[0];
      const parcel = v.unit?.outTracking ?? s?.tracking ?? null;
      return `${name} : expédiée${s?.shippedAt ? ` le ${day(s.shippedAt)}` : ""}${parcel ? `, colis ${parcel}${s?.carrier ? ` (${s.carrier})` : ""}` : ""}.`;
    }
    case "HERE":
      return `${name} : chez nous, part sous 1 jour ouvrable.`;
    case "COMING":
      return `${name} : achetée${v.unit?.purchasedAt ? ` le ${day(v.unit.purchasedAt)}` : ""}, en route vers notre centre de contrôle${v.unit?.eta ? `, arrivée prévue le ${day(v.unit.eta)}` : ""}.`;
    case "CANCELLED":
      return `${name} : annulée${v.line.closedAt ? ` (position fermée chez Galaxus le ${day(v.line.closedAt)})` : f.cancelledAt ? ` le ${day(f.cancelledAt)}` : ""}.`;
    default:
      return `${name} : pas encore achetée.`;
  }
}

/** Units invoiced to Galaxus that will never reach the customer: what a credit note gives back. Pure. */
export function creditNoteQuote(f: GalaxusFacts): CreditNoteQuote | null {
  const views = unitViews(f);
  const back = f.returns.length > 0;
  const lines: CreditNoteLine[] = [];
  const credited = (lineId: string) => f.creditNotes.reduce((n, c) => n + c.lines.filter((l) => l.lineId === lineId).reduce((m, l) => m + l.quantity, 0), 0);
  for (const line of f.lines) {
    if (line.invoiced <= 0) continue;
    const mine = views.filter((v) => v.line.id === line.id);
    const cancelled = mine.filter((v) => v.status === "CANCELLED").length;
    // A parcel that came back: its units were invoiced and shipped, and will not be delivered.
    const returned = back ? mine.filter((v) => v.status === "SHIPPED").length : 0;
    // What an earlier credit note already gave back is not owed twice.
    const qty = Math.min(line.invoiced, cancelled + returned) - credited(line.id);
    if (qty <= 0) continue;
    const net = r2(qty * line.unitNet);
    const invoice = f.invoices.find((i) => i.lineIds.includes(line.id))?.number ?? null;
    lines.push({ lineId: line.id, title: line.title, size: line.size, quantity: qty, unitNet: line.unitNet, vatRate: line.vatRate, net, vat: r2(qty * line.unitVat), invoice, why: returned ? "colis revenu chez nous" : "annulée, jamais livrée" });
  }
  if (!lines.length) return null;
  // The delivery charge goes back only when nothing of the order reaches the customer.
  const allGone = views.every((v) => v.status === "CANCELLED") || (back && views.every((v) => v.status !== "HERE" && v.status !== "COMING" && v.status !== "NOT_BOUGHT"));
  const shippingVatRate = f.lines.find((l) => l.vatRate > 0)?.vatRate ?? 8.1;
  const shipping = allGone && f.invoicedShipping > 0 && !f.creditNotes.some((c) => c.shipping) ? { net: f.invoicedShipping, vat: r2((f.invoicedShipping * shippingVatRate) / 100) } : null;
  const net = r2(lines.reduce((n, l) => n + l.net, 0) + (shipping?.net ?? 0));
  const vat = r2(lines.reduce((n, l) => n + l.vat, 0) + (shipping?.vat ?? 0));
  const invoices = Array.from(new Set(lines.map((l) => l.invoice).filter((v): v is string => Boolean(v))));
  return { lines, shipping, net, vat, gross: r2(net + vat), invoices };
}

export function assessGalaxusOrder(f: GalaxusFacts, now: Date): GalaxusAssessment {
  const views = unitViews(f);
  const count = (s: UnitView["status"]) => views.filter((v) => v.status === s).length;
  const shipped = count("SHIPPED");
  const live = views.filter((v) => v.status !== "CANCELLED");
  const back = f.returns.length > 0;
  let situation: GalaxusSituation;
  if (back) situation = "CAME_BACK";
  else if (live.length === 0) situation = "CANCELLED";
  else if (shipped === live.length) situation = "SHIPPED";
  else if (shipped > 0) situation = "PARTLY_SHIPPED";
  else if (live.every((v) => v.status === "HERE")) situation = "HERE";
  else if (live.some((v) => v.status === "NOT_BOUGHT")) situation = "NOT_BOUGHT";
  else situation = "ON_THE_WAY";

  // When the customer should have the last open unit: arrival here + our shipping and the Post.
  const open = live.filter((v) => v.status === "HERE" || v.status === "COMING");
  let expected: Date | null = null;
  if (open.length && !live.some((v) => v.status === "NOT_BOUGHT")) {
    for (const v of open) {
      const base = v.status === "HERE" ? now : v.unit?.eta ? new Date(Math.max(new Date(v.unit.eta).getTime(), now.getTime())) : null;
      if (!base) continue;
      const by = addWorkingDays(base, HERE_TO_DOOR_WORKING_DAYS);
      if (!expected || by > expected) expected = by;
    }
  }
  const promised = f.lines.map((l) => (l.promisedBy ? new Date(l.promisedBy).getTime() : 0)).filter(Boolean);
  const promisedBy = promised.length ? Math.max(...promised) : null;
  const late = situation !== "SHIPPED" && situation !== "CANCELLED" && situation !== "CAME_BACK" && promisedBy !== null && promisedBy < now.getTime() - DAY;
  const invoiced = f.lines.some((l) => l.invoiced > 0);
  const credit = creditNoteQuote(f);
  const firstParcel = f.shipments.find((s) => s.tracking);

  const HEAD: Record<GalaxusSituation, string> = {
    CANCELLED: `Annulée${f.cancelledAt ? ` le ${day(f.cancelledAt)}` : ""} : rien ne part.`,
    NOT_BOUGHT: "Pas encore achetée en entier : pas de date précise à donner.",
    ON_THE_WAY: `Achetée, en route vers notre centre de contrôle${expected ? ` : chez le client au plus tard le ${day(expected.toISOString())}` : ""}.`,
    HERE: `Chez nous, part sous 1 jour ouvrable${expected ? ` : chez le client au plus tard le ${day(expected.toISOString())}` : ""}.`,
    PARTLY_SHIPPED: `Expédiée en partie (${shipped} sur ${live.length})${firstParcel?.tracking ? `, colis ${firstParcel.tracking}` : ""}.`,
    SHIPPED: `Expédiée${firstParcel?.shippedAt ? ` le ${day(firstParcel.shippedAt)}` : ""}${firstParcel?.tracking ? `, colis ${firstParcel.tracking}${firstParcel.carrier ? ` (${firstParcel.carrier})` : ""}` : ""}.`,
    CAME_BACK: "Colis revenu chez nous (non distribuable ou retourné).",
  };

  const answers: GalaxusAnswer[] = [];
  const cameBack = f.returns.some((r) => r.kind === "UNDELIVERABLE");
  // « Où en est la commande ? » — Galaxus also asks for a delivery note or a proof of delivery: the Post tracking is enough.
  const promisedWord = promisedBy ? ` (date promise au client : ${day(new Date(promisedBy).toISOString())})` : "";
  if (situation === "SHIPPED" || situation === "PARTLY_SHIPPED") {
    const rest = situation === "PARTLY_SHIPPED" ? (expected ? ` Le reste : chez le client au plus tard le ${day(expected.toISOString())}.` : " Le reste est en cours de traitement, sans date.") : "";
    answers.push({ topic: "STATUS", verdict: "OK", todo: `Donner la date d'envoi et le numéro de suivi${f.direct ? "" : " (livré à l'entrepôt Galaxus)"}. Si Galaxus demande un bon ou une preuve de livraison : le lien de suivi La Poste suffit.${rest}`, template: "SAV G1. Galaxus : commande expédiée, suivi" });
  } else if (situation === "CANCELLED") {
    answers.push({ topic: "STATUS", verdict: "OK", todo: "Dire à Galaxus que la commande est annulée chez nous.", template: "SAV G5. Galaxus : annulation confirmée" });
  } else if (situation === "CAME_BACK") {
    answers.push({ topic: "STATUS", verdict: "OK", todo: "Le colis nous est revenu : voir « Colis revenu ».", template: "SAV G7. Galaxus : colis revenu chez nous" });
  } else if (expected) {
    answers.push({ topic: "STATUS", verdict: "OK", todo: `Donner la date : chez le client au plus tard le ${day(expected.toISOString())}.${late ? ` En retard sur la date promise${promisedWord} : Théo met la nouvelle date à jour sur le portail Galaxus, le prévenir.` : ""}`, template: "SAV G2. Galaxus : commande en cours, date de livraison" });
  } else {
    const what = situation === "NOT_BOUGHT" ? "Pas encore achetée en entier" : "Achetée, date d'arrivée chez nous inconnue";
    answers.push({ topic: "STATUS", verdict: "OK", todo: `${what} : répondre « en cours de traitement », sans date.${late ? ` En retard sur la date promise${promisedWord} : s'excuser du retard, ne promettre aucune date.` : ""}`, template: "SAV G2b. Galaxus : commande en cours, sans date" });
  }
  // Cancellation asked by mail (the ones of the EDI flow are answered by the system).
  if (situation === "CANCELLED") {
    answers.push({ topic: "CANCEL", verdict: "OK", todo: "Déjà annulée : le confirmer à Galaxus.", template: "SAV G5. Galaxus : annulation confirmée" });
  } else if (shipped > 0 || situation === "CAME_BACK") {
    answers.push({ topic: "CANCEL", verdict: "NO", todo: "Déjà expédiée : annulation impossible, le client refuse le colis ou fait un retour via Galaxus.", template: "SAV 15b. Galaxus : annulation impossible, paire déjà expédiée" });
  } else if (live.some((v) => v.status === "COMING" || v.status === "HERE")) {
    answers.push({ topic: "CANCEL", verdict: "NO", todo: "Paire déjà achetée : refuser, la commande est en cours de traitement. Si Galaxus insiste : Demander à Théo.", template: "SAV 15. Galaxus : refus d'annulation (paire en cours de traitement)" });
  } else {
    answers.push({ topic: "CANCEL", verdict: "ASK", todo: "Rien n'est acheté : l'annulation est possible, mais c'est Théo qui annule chez Galaxus. Demander à Théo, puis confirmer à Galaxus.", template: "SAV G5. Galaxus : annulation confirmée" });
  }
  // Parcel not received.
  if (cameBack) {
    answers.push({ topic: "NOT_RECEIVED", verdict: "ASK", todo: "Le colis nous est revenu (non distribuable). Demander à Galaxus l'adresse exacte du client, puis Demander à Théo pour le renvoi. Sans réponse ou si Galaxus préfère : annulation et note de crédit.", template: "SAV G7. Galaxus : colis revenu chez nous" });
  } else if (shipped > 0) {
    answers.push({ topic: "NOT_RECEIVED", verdict: "OK", todo: "Ouvrir le suivi. « Distribué » mais pas reçu, ou plus de mouvement depuis 3 jours ouvrables : lancer la recherche La Poste (section 9) et donner le numéro de dossier à Galaxus. Revenu chez nous : voir ci-dessus.", template: "SAV G4. Galaxus : colis non reçu, recherche ouverte" });
  } else {
    answers.push({ topic: "NOT_RECEIVED", verdict: "NO", todo: "Rien n'est encore parti : répondre comme pour « Où en est la commande ? ».", template: null });
  }
  // Wrong item, missing or extra item: Galaxus takes the wrong article back to its own warehouse.
  if (shipped > 0) {
    answers.push({ topic: "WRONG_ITEM", verdict: "ASK", todo: "Comparer l'article commandé et l'EAN cité par Galaxus avec ce qui est parti. Répondre sous 24 h que nous vérifions, puis Demander à Théo : renvoi du bon article, facture de l'article gardé par Galaxus ou note de crédit.", template: "SAV G6. Galaxus : mauvais article, nous vérifions" });
  } else {
    answers.push({ topic: "WRONG_ITEM", verdict: "NO", todo: "Rien n'est encore parti pour cette commande : vérifier le numéro cité par Galaxus.", template: null });
  }
  // Address change.
  if (shipped > 0 || situation === "CANCELLED") {
    answers.push({ topic: "ADDRESS", verdict: "NO", todo: "Déjà expédiée (ou annulée) : l'adresse ne peut plus changer.", template: null });
  } else {
    answers.push({ topic: "ADDRESS", verdict: "ASK", todo: "Pas encore partie : possible tant que l'étiquette n'est pas faite. Demander à Théo avec la nouvelle adresse.", template: null });
  }
  // Credit note.
  const done = f.creditNotes.map((c) => (c.settled ? `déjà réglée (${c.amount.toFixed(2)} CHF, notée le ${day(c.at)})` : `${c.number} (${c.amount.toFixed(2)} CHF, le ${day(c.at)})`)).join(", ");
  if (credit && back) {
    answers.push({ topic: "CREDIT", verdict: "OK", todo: `Colis revenu chez nous : si Galaxus ne demande pas de renvoi, faire la note de crédit de ${credit.gross.toFixed(2)} CHF TTC (${credit.lines.map((l) => `${l.quantity} × ${l.title}`).join(", ")}). Si Galaxus veut le renvoi : pas de note de crédit, demander l'adresse exacte.`, template: "SAV G3. Galaxus : note de crédit (réponse au support)" });
  } else if (credit) {
    answers.push({ topic: "CREDIT", verdict: "OK", todo: `Note de crédit due : ${credit.gross.toFixed(2)} CHF TTC (${credit.lines.map((l) => `${l.quantity} × ${l.title}`).join(", ")}). La faire ici (PDF), l'envoyer à la comptabilité Galaxus, puis répondre au support.`, template: "SAV G3. Galaxus : note de crédit (réponse au support)" });
  } else if (!invoiced) {
    answers.push({ topic: "CREDIT", verdict: "NO", todo: "Rien n'a été facturé à Galaxus pour cette commande : pas de note de crédit à faire, seulement l'annulation.", template: null });
  } else {
    answers.push({ topic: "CREDIT", verdict: "NO", todo: done ? `Note de crédit déjà faite : ${done}. Rien d'autre à créditer.` : "Tout ce qui a été facturé est parti chez le client : pas de note de crédit tant que l'article n'est pas annulé ou revenu.", template: null });
  }

  return {
    situation,
    headline: HEAD[situation],
    unitWords: views.map((v) => unitWord(v, f)),
    expectedBy: expected ? expected.toISOString() : null,
    late,
    invoiced,
    answers,
    creditNote: credit,
  };
}
