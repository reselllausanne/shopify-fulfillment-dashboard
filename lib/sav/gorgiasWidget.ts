import { prisma } from "@/app/lib/prisma";
import { CHANNEL_LABEL, OPEN_STATES, STATE_LABEL, type Channel, type UnitState } from "@/lib/orderbook/types";
import type { BookUnit } from "@/lib/orderbook/book";
import { galaxusRefsInText, loadGalaxusFiles, loadGalaxusFilesByEmail, type GalaxusFile } from "./galaxusFile";
import { getTicketDetail } from "./gorgias";
import { LATE_HANDLED_DAYS, LATE_HANDLED_KIND } from "./late";
import { loadOrderFiles, type OrderFile } from "./orderFile";
import { listSavRequests, type SavRequestRow } from "./requests";
import { stageLabel, type Decision } from "./rules";
import { listSavTasks, type SavTaskRow } from "./tasks";
import { lateOf } from "./today";

/**
 * The card Gorgias shows beside a ticket (Settings → HTTP integration → GET …/api/gorgias/widget?email={{ticket.customer.email}}).
 * Gorgias renders any JSON and lets the agent pick fields, so the shape is flat, in French, one row per order,
 * every value a short sentence. Arrays are addressable from the card's buttons as {{commandes[$listIndex].numero}}.
 * Everything here is read-only; the buttons call /api/gorgias/widget/action.
 *
 * Budget: Gorgias cuts the request after 5 s. The shop is asked once (5 orders at most), the rest is our database.
 */

export type WidgetOrder = {
  numero: string;
  canal: string;
  date: string;
  montant: string;
  etat: string;
  articles: string;
  livraison: string;
  colis: string;
  suivi_lien: string;
  retour: string;
  question_theo: string;
  retard: string;
  /** What the SAV may do now on this order, by the rules (lib/sav/rules.ts): « Avec Théo : » when it needs his agreement. */
  a_faire: string;
  /** The reply template that fits the order's state (docs/sav/modeles.json). */
  modele: string;
  fiche_lien: string;
  ouvrir_retour_lien: string;
};

export type GorgiasWidget = {
  client: string;
  resume: string;
  alerte: string;
  /** What the card's buttons are prefilled with: the newest order, and the late one (or the newest). */
  derniere_commande: string;
  commande_en_retard: string;
  commandes: WidgetOrder[];
  liens: { fiche_client: string; nouveau_retour: string; demandes: string; sav: string };
  /** Why a part is missing, in one sentence each; empty when everything was read. */
  avertissements: string[];
  lu_a: string;
};

const DAY = 86_400_000;
const TZ = "Europe/Zurich";
const day = (iso: string | Date | null | undefined) => (iso ? new Date(iso).toLocaleDateString("fr-CH", { day: "2-digit", month: "2-digit", year: "numeric", timeZone: TZ }) : "");
const chf = (n: number, currency = "CHF") => `${currency} ${n.toFixed(2)}`;
const NONE = "—";

/** The app's public address, for the links in the card (NEXT_PUBLIC_BASE_URL on the server, written there without "https://"). */
export function widgetBaseUrl(env: Record<string, string | undefined> = process.env): string {
  const raw = String(env.NEXT_PUBLIC_BASE_URL ?? "").trim().replace(/\/$/, "");
  return !raw || /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
}

function orderLinks(base: string, orderName: string) {
  const q = encodeURIComponent(orderName);
  return { fiche: `${base}/sav/commande?q=${q}`, retour: `${base}/ops/retours/nouveau?numero=${encodeURIComponent(orderName.replace(/^#/, ""))}` };
}

const RETURN_WORD: Record<string, string> = {
  pending_receipt: "ouvert, colis pas encore arrivé (l'entrepôt le scanne à l'arrivée)",
  received: "reçu à l'entrepôt, contrôle en cours",
  inspected: "contrôlé, remboursement à faire par le SAV",
  completed: "terminé, remboursé",
  rejected: "refusé",
  canceled: "annulé",
  canceled_on_shopify: "annulé sur Shopify, dossier à remettre à plat",
  closed_on_shopify: "fermé sur Shopify, dossier à remettre à plat",
  missing_on_shopify: "introuvable sur Shopify, à vérifier",
};
const returnWord = (status: string) => RETURN_WORD[status] ?? status;
const CONDITION_WORD: Record<string, string> = { ok: "paire en bon état, remise en stock", damaged: "paire abîmée", worn: "paire portée", wrong_item: "mauvais article renvoyé", incomplete: "retour incomplet" };
const METHOD_WORD: Record<string, string> = { store_credit: "en bon d'achat", original: "sur le moyen de paiement", original_payment: "sur le moyen de paiement", manual: "à la main" };

/**
 * One return file in a sentence the agent reads at a glance: where it stands, the label, what the warehouse found
 * at the check, what was given back. Every step a date, so "has it been scanned?" is answered without leaving Gorgias.
 */
export function returnFileWord(r: { name: string | null; localStatus: string; createdAt: string | null; label: string | null; inspection: { condition: string; restocked: boolean; note: string | null } | null; refund: { method: string; amount: number } | null; currency?: string; items?: Array<{ title: string; size: string | null }>; resent?: { trackingNumber: string } | null }): string {
  if (r.resent) return `Colis revenu (adresse), renvoyé au client : ${r.resent.trackingNumber}`;
  const what = (r.items ?? []).map((i) => `${i.title}${i.size ? ` (${i.size})` : ""}`).join(", ");
  const bits = [`${r.name ?? "Retour"}${what ? ` (${what})` : ""} : ${returnWord(r.localStatus)}`];
  if (r.createdAt) bits.push(`ouvert le ${day(r.createdAt)}`);
  if (r.label) bits.push(`étiquette ${r.label}`);
  if (r.inspection) bits.push(`contrôle à l'entrepôt : ${CONDITION_WORD[r.inspection.condition] ?? r.inspection.condition}${r.inspection.note ? ` (${r.inspection.note})` : ""}`);
  if (r.refund) bits.push(`remboursé ${chf(r.refund.amount, r.currency ?? "CHF")} ${METHOD_WORD[r.refund.method] ?? r.refund.method}`);
  return bits.join(", ");
}

const PAYMENT_WORD: Record<string, string> = { PAID: "payée", PARTIALLY_REFUNDED: "partiellement remboursée", REFUNDED: "remboursée", PENDING: "paiement en attente", AUTHORIZED: "paiement autorisé", VOIDED: "paiement annulé", PARTIALLY_PAID: "partiellement payée" };
const paymentWord = (status: string) => PAYMENT_WORD[status.toUpperCase()] ?? status.toLowerCase();

function requestWord(r: SavRequestRow): string {
  const head = r.status === "OPEN" ? `En attente depuis le ${day(r.createdAt)}` : r.status === "APPROVED" ? `Accordée le ${day(r.answeredAt)}` : r.status === "REFUSED" ? `Refusée le ${day(r.answeredAt)}` : `Retirée`;
  const answer = r.answer ? ` · réponse : ${r.answer}` : "";
  return `${head} : ${r.text}${answer}`;
}

/** Decisions worth showing in the card: what can be done, never the always-there goodwill ceiling or address form. */
const CARD_ACTIONS = new Set(["CANCEL", "REFUND_SHIPPING", "GESTURE", "RETURN", "REBUY", "LOST_PARCEL", "WRONG_ITEM"]);

/** Pure: « Annuler et rembourser : Dunk (CHF 150.00) · Avec Théo : Racheter … », at most four. */
export function cardActions(decisions: Pick<Decision, "action" | "verdict" | "title" | "amount">[], currency = "CHF"): string {
  const words = decisions
    .filter((d) => d.verdict !== "NO" && CARD_ACTIONS.has(d.action) && (d.action !== "GESTURE" || d.title === "Geste pour retard"))
    .map((d) => `${d.verdict === "ASK" ? "Avec Théo : " : ""}${d.title}${d.amount !== null && d.amount > 0 ? ` (${chf(d.amount, currency)})` : ""}`);
  return words.slice(0, 4).join(" · ") || NONE;
}

/** Pure: the reply template that fits where the order stands. */
export function suggestedTemplate(input: { late: boolean; cancelled: boolean; stages: string[]; returnStatuses: string[]; lostParcel: boolean }): string {
  if (input.lostParcel) return "SAV 4. Colis sans mouvement / perdu";
  if (input.returnStatuses.includes("completed")) return "SAV 7. Remboursement effectué";
  if (input.returnStatuses.length) return "SAV 5. Retour accepté";
  if (input.cancelled) return "SAV 7. Remboursement effectué";
  if (input.late) return "SAV 17. Commande en retard";
  const live = input.stages.filter((s) => s !== "REMOVED");
  if (live.length && live.every((s) => s === "SHIPPED")) return "SAV 3. Colis expédié / lien de suivi";
  if (live.some((s) => s === "BOUGHT" || s === "ARRIVED")) return "SAV 2. En route vers notre centre de vérification";
  if (live.some((s) => s === "NOT_BOUGHT" || s === "IN_STOCK")) return "SAV 1. Commande en cours, dans les délais";
  return NONE;
}

/** One sentence on where each pair of the order is, from the order book (supplier, promise, state). */
function unitsWord(units: BookUnit[], now: Date): { livraison: string; retard: string } {
  if (units.length === 0) return { livraison: "", retard: "" };
  const parts: string[] = [];
  const lateParts: string[] = [];
  for (const u of units) {
    const state = STATE_LABEL[u.state as UnitState] ?? u.state;
    const bits = [state.toLowerCase()];
    if (u.supplierName) bits.push(`fournisseur ${u.supplierName}`);
    if (u.purchasedAt) bits.push(`acheté le ${day(u.purchasedAt)}`);
    if (u.eta && OPEN_STATES.includes(u.state as UnitState)) bits.push(`promis le ${day(u.eta)}`);
    parts.push(`${u.productName}${u.sizeLabel ? ` (${u.sizeLabel})` : ""} : ${bits.join(", ")}`);
    const late = lateOf(u, now);
    if (late) lateParts.push(`${u.productName}${u.sizeLabel ? ` (${u.sizeLabel})` : ""} : ${late.text}`);
  }
  return { livraison: parts.join(" · "), retard: lateParts.join(" · ") };
}

/** Shopify order (the sheet already read) → one row. */
function shopifyRow(f: OrderFile, units: BookUnit[], requests: SavRequestRow[], tasks: SavTaskRow[], handled: Set<string | null>, base: string, now: Date): WidgetOrder {
  const o = f.order;
  const links = orderLinks(base, o.name);
  const shipped = o.lines.filter((l) => l.trackingNumber);
  const colis = shipped.map((l) => `${l.trackingNumber}${l.shippedAt ? ` (parti le ${day(l.shippedAt)})` : ""}`).filter((v, i, a) => a.indexOf(v) === i);
  const retours = f.returns.map(returnFileWord);
  const taskWords = tasks.filter((t) => t.status === "OPEN").map((t) => (t.kind === "LOST_PARCEL" ? `Colis bloqué chez La Poste (tâche SAV ouverte le ${day(t.createdAt)})` : `Paire revenue, décision SAV à écrire (${day(t.createdAt)})`));
  const fromBook = unitsWord(units.filter((u) => !handled.has(u.id)), now);
  const lineWords = o.lines.map((l) => `${l.quantity > 1 ? `${l.quantity} × ` : ""}${l.title}${l.size ? ` (${l.size})` : ""} : ${stageLabel(l.stage)}`);
  const etat = o.cancelledAt ? `Annulée le ${day(o.cancelledAt)}` : `${f.fulfillmentStatus === "FULFILLED" ? "Expédiée" : f.fulfillmentStatus === "PARTIALLY_FULFILLED" ? "Partiellement expédiée" : "À expédier"} · ${paymentWord(o.financialStatus)}${o.totalRefunded > 0 ? ` · remboursé ${chf(o.totalRefunded, o.currency)}` : ""}`;
  const lateWord = [f.assessment.late && !fromBook.retard ? f.assessment.headline : "", fromBook.retard].filter(Boolean).join(" · ");
  return {
    numero: o.name,
    canal: `Shopify${o.express ? " · Express" : ""}`,
    date: day(o.createdAt),
    montant: chf(o.totalPaid, o.currency),
    etat,
    articles: lineWords.join(" · ") || NONE,
    livraison: fromBook.livraison || f.assessment.headline || NONE,
    colis: colis.join(" · ") || NONE,
    suivi_lien: shipped.find((l) => l.trackingUrl)?.trackingUrl ?? "",
    retour: [...retours, ...taskWords].join(" · ") || NONE,
    question_theo: requests.map(requestWord).join(" · ") || NONE,
    retard: lateWord || NONE,
    a_faire: cardActions(f.assessment.decisions, o.currency),
    modele: suggestedTemplate({
      late: f.assessment.late,
      cancelled: Boolean(o.cancelledAt),
      stages: o.lines.map((l) => l.stage),
      returnStatuses: f.returns.map((r) => r.localStatus),
      lostParcel: tasks.some((t) => t.status === "OPEN" && t.kind === "LOST_PARCEL"),
    }),
    fiche_lien: links.fiche,
    // A return needs a shipped article: nothing to open before that.
    ouvrir_retour_lien: o.lines.some((l) => l.stage === "SHIPPED") ? links.retour : "",
  };
}

/** Galaxus's customer service, accounting and portal write from these domains: their mails are about Galaxus orders. */
export function isGalaxusSender(email: string): boolean {
  return /@(?:[\w-]+\.)*(?:galaxus\.(?:ch|de|at|fr|it|nl|be|com|eu)|digitec\.ch|digitecgalaxus\.ch)$/i.test(String(email ?? "").trim());
}

const CANCEL_WORD = { OK: "déjà annulée, le confirmer", ASK: "possible avec Théo (rien n'est acheté)", NO: "refuser" } as const;

/** Pure: one Galaxus order (lib/sav/galaxusFile.ts) → one row of the card, numbered as Galaxus's support quotes it. */
export function galaxusRow(f: GalaxusFile, base: string): WidgetOrder {
  const a = f.assessment;
  const parcels = f.shipments.filter((s) => s.tracking);
  const cancel = a.answers.find((x) => x.topic === "CANCEL");
  const status = a.answers.find((x) => x.topic === "STATUS");
  const promised = f.lines.map((l) => l.promisedBy).filter((v): v is string => Boolean(v)).sort().pop() ?? null;
  const toDo = [
    cancel ? `Si annulation demandée : ${CANCEL_WORD[cancel.verdict]}${cancel.template && cancel.verdict === "NO" ? ` (${cancel.template.replace(/\. .*$/, "")})` : ""}` : "",
    a.creditNote ? `Note de crédit ${chf(a.creditNote.gross)} à faire dans la fiche` : "",
  ].filter(Boolean);
  return {
    numero: f.galaxusOrderId,
    canal: `Galaxus ${f.direct ? "direct" : "entrepôt"}${f.express ? " · Express" : ""}`,
    date: day(f.orderedAt),
    montant: chf(f.lines.reduce((n, l) => n + l.unitGross * l.quantity, 0)),
    etat: a.headline,
    articles: f.lines.map((l) => `${l.quantity > 1 ? `${l.quantity} × ` : ""}${l.title}${l.size ? ` (${l.size})` : ""}`).join(" · ") || NONE,
    livraison: a.unitWords.join(" · ") || NONE,
    colis: parcels.map((s) => `${s.tracking}${s.shippedAt ? ` (parti le ${day(s.shippedAt)})` : ""}`).join(" · ") || NONE,
    suivi_lien: parcels.find((s) => s.trackingUrl)?.trackingUrl ?? "",
    retour: f.returns.map((r) => `${r.kind === "UNDELIVERABLE" ? "Colis revenu chez nous" : "Retour"} le ${day(r.at)}`).join(" · ") || NONE,
    question_theo: f.requests.map(requestWord).join(" · ") || NONE,
    retard: a.late ? `Promise au client pour le ${day(promised)}` : NONE,
    a_faire: toDo.join(" · ") || NONE,
    modele: status?.template ?? NONE,
    fiche_lien: `${base}/sav/commande?q=${encodeURIComponent(f.galaxusOrderId)}`,
    ouvrir_retour_lien: "",
  };
}

/** Galaxus or Decathlon order known by e-mail: the book says where the pairs are; the money stays on the portal. */
function channelRow(input: { numero: string; canal: Channel; date: Date; montant: string | null; etat: string }, units: BookUnit[], requests: SavRequestRow[], handled: Set<string | null>, now: Date): WidgetOrder {
  const fromBook = unitsWord(units.filter((u) => !handled.has(u.id)), now);
  const articles = units.map((u) => `${u.productName}${u.sizeLabel ? ` (${u.sizeLabel})` : ""}`).join(" · ");
  return {
    numero: input.numero,
    canal: CHANNEL_LABEL[input.canal],
    date: day(input.date),
    montant: input.montant ?? NONE,
    etat: input.etat,
    articles: articles || NONE,
    livraison: fromBook.livraison || NONE,
    colis: units.map((u) => u.outTracking).filter(Boolean).join(" · ") || NONE,
    suivi_lien: "",
    retour: "Retour ouvert par la plateforme, pas par nous.",
    question_theo: requests.map(requestWord).join(" · ") || NONE,
    retard: fromBook.retard || NONE,
    a_faire: NONE,
    modele: NONE,
    // The order sheet reads Shopify only.
    fiche_lien: "",
    ouvrir_retour_lien: "",
  };
}

async function withBudget<T>(label: string, ms: number, run: () => Promise<T>, fallback: T, warnings: string[]): Promise<T> {
  let timer: NodeJS.Timeout | null = null;
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => {
      warnings.push(`${label} : pas de réponse en ${Math.round(ms / 1000)} s.`);
      resolve(fallback);
    }, ms);
  });
  try {
    return await Promise.race([run(), timeout]);
  } catch (err) {
    warnings.push(`${label} : ${(err as Error)?.message ?? String(err)}`);
    return fallback;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * A mail from Galaxus (support, accounting): no customer of ours behind the address, the order numbers are in the
 * mail. They are read from the ticket (subject and messages) and looked up in our Galaxus orders.
 */
async function galaxusTicketWidget(email: string, ticketId: string | null, base: string, now: Date, liens: GorgiasWidget["liens"]): Promise<GorgiasWidget> {
  const warnings: string[] = [];
  const empty = (resume: string): GorgiasWidget => ({ client: `Galaxus · ${email}`, resume, alerte: "", derniere_commande: "", commande_en_retard: "", commandes: [], liens: { ...liens, fiche_client: `${base}/sav/commande` }, avertissements: warnings, lu_a: now.toISOString() });
  if (!ticketId) return empty("Mail de Galaxus : chercher la commande par son numéro Galaxus (9 chiffres) dans la fiche commande.");
  const ticket = await withBudget("Ticket Gorgias", 1_800, () => getTicketDetail(ticketId), null, warnings);
  if (ticket && !ticket.ok) warnings.push(`Ticket Gorgias : ${ticket.error}`);
  const refs = ticket?.ok ? galaxusRefsInText([ticket.data.subject ?? "", ...ticket.data.messages.map((m) => m.text ?? "")].join("\n")) : [];
  if (!refs.length) return empty("Aucun numéro de commande Galaxus trouvé dans le mail : le chercher dans la fiche commande (9 chiffres).");
  const files = await withBudget("Commandes Galaxus", 2_400, () => loadGalaxusFiles(refs, { now }), [] as GalaxusFile[], warnings);
  if (!files.length) return empty(`Numéros du mail (${refs.slice(0, 3).join(", ")}) inconnus chez nous : vérifier dans la fiche commande.`);
  const commandes = files.map((f) => galaxusRow(f, base));
  const late = commandes.filter((c) => c.retard !== NONE);
  const credits = files.filter((f) => f.assessment.creditNote);
  return {
    client: `Galaxus · ${email}`,
    resume: `Mail de Galaxus : ${commandes.length} commande${commandes.length > 1 ? "s" : ""} citée${commandes.length > 1 ? "s" : ""} · répondre à Galaxus, jamais au client final`,
    alerte: [late.length ? `Retard : ${late.map((c) => c.numero).join(", ")}` : "", credits.length ? `Note de crédit due : ${credits.map((f) => f.galaxusOrderId).join(", ")}` : ""].filter(Boolean).join(" · "),
    derniere_commande: commandes[0].numero,
    commande_en_retard: late[0]?.numero ?? commandes[0].numero,
    commandes,
    liens: { ...liens, fiche_client: commandes[0].fiche_lien },
    avertissements: warnings,
    lu_a: now.toISOString(),
  };
}

export async function buildGorgiasWidget(emailRaw: string, opts: { now?: Date; base?: string; shopBudgetMs?: number; ticketId?: string | null } = {}): Promise<GorgiasWidget> {
  const now = opts.now ?? new Date();
  const base = opts.base ?? widgetBaseUrl();
  const email = String(emailRaw ?? "").trim().toLowerCase();
  const warnings: string[] = [];
  const liens = { fiche_client: `${base}/sav/commande?q=${encodeURIComponent(email)}`, nouveau_retour: `${base}/ops/retours/nouveau`, demandes: `${base}/sav/demandes`, sav: `${base}/sav` };
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return { client: email || NONE, resume: "Pas d'adresse e-mail sur ce ticket : chercher la commande par son numéro.", alerte: "", derniere_commande: "", commande_en_retard: "", commandes: [], liens, avertissements: [], lu_a: now.toISOString() };
  }
  if (isGalaxusSender(email)) return galaxusTicketWidget(email, opts.ticketId ? String(opts.ticketId).trim() : null, base, now, liens);

  // The shop (slowest) and the channels in parallel, each inside the Gorgias budget.
  const [files, galaxus, decathlon] = await Promise.all([
    withBudget("Boutique Shopify", opts.shopBudgetMs ?? 3_500, () => loadOrderFiles(email, { now }), [] as OrderFile[], warnings),
    withBudget("Commandes Galaxus", 2_500, () => loadGalaxusFilesByEmail(email, { now }), [] as GalaxusFile[], warnings),
    withBudget("Commandes Decathlon", 2_000, () => prisma.decathlonOrder.findMany({ where: { customerEmail: { equals: email, mode: "insensitive" } }, orderBy: { orderDate: "desc" }, take: 5, select: { orderId: true, orderNumber: true, orderDate: true, orderState: true, totalPrice: true } }), [], warnings),
  ]);

  const shopifyNames = files.map((f) => f.order.name);
  const decathlonRefs = decathlon.flatMap((d) => [d.orderId, d.orderNumber]).filter((v): v is string => Boolean(v));
  const allRefs = [...shopifyNames, ...decathlonRefs];

  const [units, requests, tasks, handledMarks] = allRefs.length
    ? await Promise.all([
        withBudget("Carnet de commandes", 2_000, () => prisma.orderBookUnit.findMany({ where: { orderRef: { in: allRefs } }, orderBy: { orderedAt: "asc" } }), [] as BookUnit[], warnings),
        withBudget("Demandes à Théo", 1_500, () => listSavRequests({ orderNames: allRefs, limit: 50 }), [] as SavRequestRow[], warnings),
        withBudget("Tâches SAV", 1_500, () => listSavTasks({ status: "OPEN", orderNames: allRefs, limit: 50 }), [] as SavTaskRow[], warnings),
        withBudget("Retards suivis", 1_500, () => prisma.savTask.findMany({ where: { kind: LATE_HANDLED_KIND, orderName: { in: allRefs }, createdAt: { gte: new Date(now.getTime() - LATE_HANDLED_DAYS * DAY) } }, select: { unitId: true, orderName: true, createdAt: true } }), [] as { unitId: string | null; orderName: string; createdAt: Date }[], warnings),
      ])
    : [[], [], [], []];
  const handled = new Set(handledMarks.map((m) => m.unitId));
  // A mark on the order itself (no pair in the order book): its delay shows as already handled.
  const informed = new Map(handledMarks.filter((m) => !m.unitId).map((m) => [m.orderName, m.createdAt]));
  const unitsOf = (refs: string[]) => units.filter((u) => refs.includes(u.orderRef));
  // Questions are stored under "#<number>" (normalizeOrderName), whatever was typed.
  const bare = (s: string) => s.replace(/^#/, "");
  const requestsOf = (refs: string[]) => requests.filter((r) => refs.some((x) => x && bare(x) === bare(r.orderName)));
  const tasksOf = (refs: string[]) => tasks.filter((t) => refs.includes(t.orderName));

  const commandes: WidgetOrder[] = [
    ...files.map((f) => shopifyRow(f, unitsOf([f.order.name]), requestsOf([f.order.name]), tasksOf([f.order.name]), handled, base, now)),
    ...galaxus.map((g) => galaxusRow(g, base)),
    ...decathlon.map((d) =>
      channelRow(
        { numero: d.orderNumber ?? d.orderId, canal: "DECATHLON", date: d.orderDate, montant: d.totalPrice ? chf(Number(d.totalPrice.toString())) : null, etat: d.orderState ?? "Ouverte" },
        unitsOf([d.orderId, d.orderNumber ?? ""]),
        requestsOf([d.orderId, d.orderNumber ?? ""]),
        handled,
        now
      )
    ),
  ].sort((a, b) => b.date.split(".").reverse().join("").localeCompare(a.date.split(".").reverse().join("")));
  for (const c of commandes) {
    const at = informed.get(c.numero);
    if (at) c.retard = NONE;
    if (at) c.livraison = `${c.livraison} · client prévenu du retard le ${day(at)}`;
  }

  const openReturns = commandes.filter((c) => c.retour !== NONE && !c.retour.startsWith("Retour ouvert par la plateforme")).length;
  const openQuestions = requests.filter((r) => r.status === "OPEN").length;
  const lateOrders = commandes.filter((c) => c.retard !== NONE);
  const resume = commandes.length === 0 ? "Aucune commande trouvée pour cette adresse." : [`${commandes.length} commande${commandes.length > 1 ? "s" : ""}`, openReturns ? `${openReturns} retour${openReturns > 1 ? "s" : ""} en cours` : "", openQuestions ? `${openQuestions} question${openQuestions > 1 ? "s" : ""} à Théo en attente` : ""].filter(Boolean).join(" · ");
  const alerte = lateOrders.length ? `Retard : ${lateOrders.map((c) => `${c.numero} (${c.retard})`).join(" · ")}` : "";
  const name = files[0]?.customer ? [files[0].customer.firstName, files[0].customer.lastName].filter(Boolean).join(" ") : "";
  const latest = commandes[0]?.numero ?? "";
  return { client: name ? `${name} · ${email}` : email, resume, alerte, derniere_commande: latest, commande_en_retard: lateOrders[0]?.numero ?? latest, commandes, liens, avertissements: warnings, lu_a: now.toISOString() };
}
