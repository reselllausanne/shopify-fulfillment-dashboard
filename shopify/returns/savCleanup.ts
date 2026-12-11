/**
 * « À remettre à plat » : the return files that are stale or disagree with Shopify, why in one French line, what
 * the facts suggest, and the SAV actions that put them flat (close, close without refund, reopen, mark received,
 * cancel). Pure where it can be: the classification and the suggestion take plain rows; the actions take their
 * database and Shopify through `deps`, so the tests run them without either.
 *
 * Rules kept here:
 * - Every action needs a short reason and is journaled on the row (auditLogJson, step "sav_cleanup").
 * - By default only our database changes. A Shopify write (returnClose / returnCancel / returnReopen) is sent only
 *   when asked, when SAV_ACTIONS_ENABLED is on, and after the preview said exactly what it does.
 * - Never a refund from here: refunds stay on the refund button of the return.
 * - Idempotent: the same opKey twice, or an action whose result is already there, changes nothing.
 */

export const TERMINAL_STATUSES = ["completed", "rejected", "canceled"] as const;
export const BUSY_STATUSES = ["inspecting", "refunding"] as const;
export const ENDED_ON_SHOPIFY = ["canceled_on_shopify", "closed_on_shopify", "declined_on_shopify", "missing_on_shopify"] as const;
export const STALE_PENDING_DAYS = 21;
const BUSY_STUCK_MS = 30 * 60_000;

const DAY = 86_400_000;
const isIn = (list: readonly string[], v: string | null | undefined) => list.includes(String(v ?? ""));
const obj = (v: unknown): Record<string, any> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : {});
const days = (from: Date | string, now: Date) => Math.floor((now.getTime() - new Date(from).getTime()) / DAY);
const frDate = (iso: string | Date | null | undefined) => {
  if (!iso) return "?";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "?" : d.toLocaleDateString("fr-CH", { timeZone: "Europe/Zurich", day: "2-digit", month: "2-digit", year: "numeric" });
};
const money = (n: number, currency = "CHF") => `${n.toFixed(2)} ${currency}`;

export type CleanupRow = {
  id: string;
  platform: string;
  localStatus: string;
  /** Last status read from the marketplace (Shopify return status for Shopify rows). */
  miraklStatus: string | null;
  externalOrderId: string;
  createdAt: Date | string;
  updatedAt?: Date | string | null;
  receivedAt?: Date | string | null;
  failureMessage?: string | null;
  returnLabelNumber?: string | null;
  rawJson?: unknown;
};

export type CleanupReasonCode =
  | "canceled_on_shopify"
  | "closed_on_shopify"
  | "declined_on_shopify"
  | "missing_on_shopify"
  | "failed"
  | "stale_no_label"
  | "stale"
  | "disagree"
  | "duplicate"
  | "open_error"
  | "stuck";

export type CleanupReason = { code: CleanupReasonCode; text: string };

const SHOPIFY_WORD: Record<string, string> = {
  OPEN: "ouvert",
  REQUESTED: "demandé",
  CLOSED: "fermé",
  CANCELED: "annulé",
  DECLINED: "refusé",
};
const MARKETPLACE_ENDED = ["CLOSED", "CANCELED", "DECLINED", "REFUSED", "RECEIVED", "REFUNDED"];
const LOCAL_WAITING = ["pending_receipt", "failed"];

function hasLabel(row: CleanupRow): boolean {
  const raw = obj(row.rawJson);
  return Boolean(row.returnLabelNumber || raw.reverseDelivery?.trackingNumber || raw.generatedLabel?.url);
}

/** A SAV decision taken after the last Shopify status we know: a disagreement the SAV already settled. */
function settledBySav(row: CleanupRow): boolean {
  return Boolean(obj(row.rawJson).savCleanup?.at);
}

/**
 * Why a return file needs to be put flat, in plain French, or [] when it is fine. `openOrders` counts the
 * non-terminal files per order (externalOrderId) among the rows the caller has, for the duplicate check.
 */
export function classifyReturnForCleanup(row: CleanupRow, now: Date = new Date(), openOrders?: Map<string, number>): CleanupReason[] {
  const out: CleanupReason[] = [];
  const s = row.localStatus;
  const shop = String(row.miraklStatus ?? "").toUpperCase();
  const isShopify = row.platform === "shopify";
  const age = days(row.createdAt, now);

  if (s === "canceled_on_shopify") out.push({ code: s, text: "Annulé sur Shopify mais encore ouvert chez nous : vérifier qu'aucun colis n'est arrivé, puis clore." });
  if (s === "closed_on_shopify") out.push({ code: s, text: "Fermé sur Shopify hors de l'app : vérifier si le client a été remboursé, puis clore." });
  if (s === "declined_on_shopify") out.push({ code: s, text: "Refusé sur Shopify mais encore ouvert chez nous." });
  if (s === "missing_on_shopify") out.push({ code: s, text: "Introuvable sur Shopify (supprimé ?) : vérifier la commande, puis clore." });
  if (s === "failed") out.push({ code: "failed", text: `Une réception a échoué${row.failureMessage ? ` : ${row.failureMessage}` : ""}.` });
  if (s === "pending_receipt" && age > STALE_PENDING_DAYS) {
    out.push(
      hasLabel(row)
        ? { code: "stale", text: `En attente du colis depuis ${age} jours.` }
        : { code: "stale_no_label", text: `Aucune étiquette retour depuis ${age} jours : le client n'a jamais pu envoyer le colis.` },
    );
  }
  if (s === "pending_receipt" && row.failureMessage) {
    out.push({ code: "open_error", text: `Erreur gardée sur le dossier : ${row.failureMessage}` });
  }
  if (isIn(BUSY_STATUSES, s) && row.updatedAt && now.getTime() - new Date(row.updatedAt).getTime() > BUSY_STUCK_MS) {
    out.push({ code: "stuck", text: "Une action est restée « en cours » : elle a été coupée, vérifier sur Shopify ce qui est passé." });
  }

  // The marketplace says the return ended while we still wait, or Shopify still has it open while we closed it.
  if (shop && !isIn(ENDED_ON_SHOPIFY, s)) {
    if (isIn(LOCAL_WAITING, s) || s === "inspected") {
      if (isShopify && ["CLOSED", "CANCELED", "DECLINED"].includes(shop)) {
        out.push({ code: "disagree", text: `Shopify dit « ${SHOPIFY_WORD[shop] ?? shop} », chez nous encore « ${s === "inspected" ? "contrôlé, à rembourser" : "en attente du colis"} ».` });
      } else if (!isShopify && MARKETPLACE_ENDED.includes(shop) && isIn(LOCAL_WAITING, s)) {
        out.push({ code: "disagree", text: `${row.platform === "decathlon" ? "Decathlon" : row.platform} dit « ${shop} », chez nous encore en attente du colis.` });
      }
    } else if (isShopify && isIn(TERMINAL_STATUSES, s) && (shop === "OPEN" || shop === "REQUESTED") && !settledBySav(row)) {
      out.push({ code: "disagree", text: `Terminé chez nous, mais encore « ${SHOPIFY_WORD[shop]} » sur Shopify.` });
    }
  }

  const sameOrder = openOrders?.get(row.externalOrderId) ?? 0;
  if (sameOrder > 1 && !isIn(TERMINAL_STATUSES, s)) {
    out.push({ code: "duplicate", text: `${sameOrder} retours ouverts pour la même commande ${row.externalOrderId} : un seul doit rester.` });
  }
  return out;
}

/** Non-terminal files per order, for the duplicate check. */
export function countOpenByOrder(rows: CleanupRow[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const r of rows) if (!isIn(TERMINAL_STATUSES, r.localStatus)) m.set(r.externalOrderId, (m.get(r.externalOrderId) ?? 0) + 1);
  return m;
}

// ---------------------------------------------------------------------------------------------------------------
// Facts of the « Vérifier » panel and the suggested decision.

export type ShopifyRefundFact = { at: string; amount: number; currency: string; method: string; note: string | null };

export type CheckFacts = {
  localStatus: string;
  platform: string;
  createdAt: string;
  ageDays: number;
  hasLabel: boolean;
  /** The pair was seen here: receipt recorded on the file, or a warehouse return scan for the order. */
  receivedHere: { at: string | null; how: string } | null;
  inspected: boolean;
  refundedByApp: boolean;
  shopify: {
    found: boolean;
    status: string | null;
    closedAt: string | null;
    orderCancelledAt: string | null;
    financialStatus: string | null;
    /** Refunds on the order made after the return was opened. */
    refundsSinceReturn: ShopifyRefundFact[];
    storeCreditsSinceReturn: Array<{ at: string; amount: number; currency: string }>;
  } | null;
  /** Swiss Post reading of the return label. */
  parcel: { status: string | null; text: string | null; lastScanAt: string | null } | null;
};

export type SavCleanupAction = "close_done" | "close_no_refund" | "reopen" | "mark_received" | "cancel";

export type Suggestion = { text: string; action: SavCleanupAction | "refund" | "wait" | "ask_theo" | null };

const PARCEL_MOVING = ["ON_GOING_DELIVERY", "IN_TRANSIT", "CUSTOMS", "WAITING_FOR_PICKUP", "SORTING"];

export function suggestDecision(f: CheckFacts): Suggestion {
  const sh = f.shopify;
  const refunds = sh?.refundsSinceReturn ?? [];
  const credits = sh?.storeCreditsSinceReturn ?? [];
  if (isIn(TERMINAL_STATUSES, f.localStatus)) {
    if (sh?.status === "OPEN") return { text: "Terminé chez nous mais encore ouvert sur Shopify → le fermer sur Shopify (case « aussi sur Shopify »).", action: null };
    return { text: "Dossier terminé, rien à faire.", action: null };
  }
  if (f.localStatus === "inspected") {
    if (refunds.length || credits.length) {
      const r = refunds[0];
      return r
        ? { text: `Paire contrôlée, mais déjà remboursé sur Shopify le ${frDate(r.at)} (${money(r.amount, r.currency)}, ${r.method}) → fermer (déjà traité), ne pas rembourser une 2e fois.`, action: "close_done" }
        : { text: `Paire contrôlée, avoir déjà crédité le ${frDate(credits[0].at)} (${money(credits[0].amount, credits[0].currency)}) → fermer (déjà traité).`, action: "close_done" };
    }
    return { text: "Paire contrôlée → rembourser avec le bouton « Rembourser ».", action: "refund" };
  }
  if (refunds.length) {
    const r = refunds[0];
    const extra = refunds.length > 1 ? ` (+${refunds.length - 1} autre${refunds.length > 2 ? "s" : ""})` : "";
    return { text: `Déjà remboursé sur Shopify le ${frDate(r.at)} : ${money(r.amount, r.currency)}, ${r.method}${extra} → fermer (déjà traité).`, action: "close_done" };
  }
  if (credits.length) {
    const c = credits[0];
    return { text: `Avoir crédité le ${frDate(c.at)} (${money(c.amount, c.currency)}) → fermer (déjà traité).`, action: "close_done" };
  }
  if (f.receivedHere) {
    return { text: `Colis reçu chez nous (${f.receivedHere.how}${f.receivedHere.at ? `, ${frDate(f.receivedHere.at)}` : ""}), pas contrôlé → à contrôler (« Marquer reçu/contrôlé »).`, action: "mark_received" };
  }
  const p = String(f.parcel?.status ?? "").toUpperCase();
  if (p === "DELIVERED") {
    return { text: `La Poste dit le colis livré${f.parcel?.lastScanAt ? ` le ${frDate(f.parcel.lastScanAt)}` : ""}, mais personne ne l'a scanné ici → le chercher à l'entrepôt, puis contrôler. Introuvable : demander à Théo.`, action: "ask_theo" };
  }
  if (p === "RETURNED") return { text: "La Poste a renvoyé le colis au client → voir avec le client (Gorgias), sinon fermer sans remboursement.", action: "close_no_refund" };
  if (PARCEL_MOVING.includes(p)) return { text: `Colis en route (${f.parcel?.text ?? p}) → attendre son arrivée.`, action: "wait" };
  if (sh && !sh.found) return { text: "Retour introuvable sur Shopify et aucun colis → vérifier la commande, puis « Annuler le retour ».", action: "cancel" };
  if (sh?.status === "CANCELED" || sh?.status === "DECLINED") return { text: "Annulé sur Shopify, aucun colis ni remboursement → « Annuler le retour » chez nous.", action: "cancel" };
  if (sh?.status === "CLOSED") return { text: "Fermé sur Shopify sans remboursement trouvé, aucun colis → fermer sans remboursement (vérifier dans Gorgias s'il y a eu un échange).", action: "close_no_refund" };
  if (sh?.orderCancelledAt) return { text: `Commande annulée sur Shopify le ${frDate(sh.orderCancelledAt)} → « Annuler le retour ».`, action: "cancel" };
  if (!f.hasLabel && f.ageDays > STALE_PENDING_DAYS) return { text: `Aucune étiquette, rien envoyé depuis ${f.ageDays} j → fermer sans remboursement.`, action: "close_no_refund" };
  if (f.ageDays > STALE_PENDING_DAYS) {
    return { text: `Colis jamais envoyé depuis ${f.ageDays} j${p ? ` (La Poste : ${f.parcel?.text ?? p})` : ""} → fermer sans remboursement.`, action: "close_no_refund" };
  }
  return { text: "Rien d'anormal : attendre le colis.", action: "wait" };
}

// ---------------------------------------------------------------------------------------------------------------
// Actions.

export const SAV_CLEANUP_LABEL: Record<SavCleanupAction, string> = {
  close_done: "Fermer (déjà traité)",
  close_no_refund: "Fermer sans remboursement",
  reopen: "Rouvrir",
  mark_received: "Marquer reçu/contrôlé",
  cancel: "Annuler le retour",
};

export type InspectionCondition = "ok" | "worn" | "damaged" | "wrong_item";
const CONDITIONS: InspectionCondition[] = ["ok", "worn", "damaged", "wrong_item"];

export class SavCleanupError extends Error {
  constructor(
    message: string,
    public status = 400,
  ) {
    super(message);
  }
}

/** Where an action takes the file, or why it cannot. */
export function targetOf(action: SavCleanupAction, row: Pick<CleanupRow, "localStatus" | "rawJson" | "platform">): { to: string } | { refused: string } {
  const s = row.localStatus;
  const raw = obj(row.rawJson);
  if (isIn(BUSY_STATUSES, s)) return { refused: "Une action est en cours sur ce retour : recharger dans une minute." };
  const terminal = isIn(TERMINAL_STATUSES, s);
  switch (action) {
    case "close_done":
      return terminal ? { refused: "Ce retour est déjà clos." } : { to: "completed" };
    case "close_no_refund":
      return terminal ? { refused: "Ce retour est déjà clos." } : { to: "rejected" };
    case "cancel":
      if (terminal) return { refused: "Ce retour est déjà clos." };
      if (s === "inspected") return { refused: "La paire est déjà ici et contrôlée : rembourser, ou fermer sans remboursement." };
      return { to: "canceled" };
    case "mark_received":
      if (s === "pending_receipt" || s === "failed" || isIn(ENDED_ON_SHOPIFY, s)) return { to: "inspected" };
      return { refused: s === "inspected" ? "Déjà contrôlé." : "Ce retour est clos : le rouvrir d'abord." };
    case "reopen":
      if (!terminal && !isIn(ENDED_ON_SHOPIFY, s)) return { refused: "Ce retour est déjà ouvert." };
      if (raw.opsRefund || raw.storeCredit) {
        return { refused: "Déjà remboursé par l'app : le rouvrir risquerait un 2e remboursement. Demande à Théo." };
      }
      return { to: raw.opsInspection ? "inspected" : "pending_receipt" };
  }
}

/** Which actions the file offers now (the screen shows only those). */
export function availableActions(row: Pick<CleanupRow, "localStatus" | "rawJson" | "platform">): SavCleanupAction[] {
  return (Object.keys(SAV_CLEANUP_LABEL) as SavCleanupAction[]).filter((a) => "to" in targetOf(a, row));
}

export type ShopifyReturnWrite = { mutation: "returnClose" | "returnCancel" | "returnReopen"; description: string };

/** The Shopify write that would mirror the action, given Shopify's live status; null when there is none to make. */
export function shopifyWriteFor(action: SavCleanupAction, platform: string, liveStatus: string | null): { write: ShopifyReturnWrite | null; note: string } {
  if (platform !== "shopify") return { write: null, note: "Pas un retour Shopify : rien n'est changé ailleurs que chez nous." };
  const st = String(liveStatus ?? "").toUpperCase();
  if (!st) return { write: null, note: "Retour introuvable sur Shopify : rien à y changer." };
  if (action === "close_done" || action === "close_no_refund") {
    if (st === "OPEN") return { write: { mutation: "returnClose", description: "Fermer le retour sur Shopify (returnClose). Aucun remboursement, aucun e-mail au client." }, note: "" };
    return { write: null, note: `Sur Shopify le retour est « ${SHOPIFY_WORD[st] ?? st} » : rien à y fermer.` };
  }
  if (action === "cancel") {
    if (st === "OPEN" || st === "REQUESTED") return { write: { mutation: "returnCancel", description: "Annuler le retour sur Shopify (returnCancel). Aucun remboursement." }, note: "" };
    return { write: null, note: `Sur Shopify le retour est « ${SHOPIFY_WORD[st] ?? st} » : rien à y annuler.` };
  }
  if (action === "reopen") {
    if (st === "CLOSED") return { write: { mutation: "returnReopen", description: "Rouvrir le retour sur Shopify (returnReopen)." }, note: "" };
    if (st === "CANCELED") return { write: null, note: "Un retour annulé sur Shopify ne se rouvre pas : rouvert chez nous seulement (ouvrir un nouveau retour si le client doit renvoyer)." };
    return { write: null, note: `Sur Shopify le retour est « ${SHOPIFY_WORD[st] ?? st} » : rien à y rouvrir.` };
  }
  return { write: null, note: "Le contrôle ne change rien sur Shopify." };
}

export type SavCleanupInput = {
  id: string;
  action: SavCleanupAction;
  reason: string;
  by: string;
  /** Also mirror on Shopify (only with SAV_ACTIONS_ENABLED). */
  withShopify?: boolean;
  /** false: preview only, nothing changes. */
  confirm?: boolean;
  /** The same key twice = the same action, done once. */
  opKey?: string | null;
  condition?: InspectionCondition | null;
  boxOk?: boolean;
};

export type SavCleanupPlan = {
  action: SavCleanupAction;
  label: string;
  from: string;
  to: string;
  local: string;
  shopify: ShopifyReturnWrite | null;
  shopifyNote: string;
  shopifyEnabled: boolean;
  withShopify: boolean;
};

export type SavCleanupRowFull = CleanupRow & { externalReturnId: string; auditLogJson?: unknown; staffNote?: string | null; completedAt?: Date | string | null };

export type SavCleanupDeps = {
  findRow: (id: string) => Promise<SavCleanupRowFull | null>;
  /** Writes `data` only if the row is still in `from`; returns how many rows changed. */
  updateIfStatus: (id: string, from: string, data: Record<string, unknown>) => Promise<number>;
  /** Shopify's live return status (null: not found). */
  liveStatus: (externalReturnId: string) => Promise<string | null>;
  /** Proof that the parcel is physically here, or null. */
  evidenceHere: (row: SavCleanupRowFull) => Promise<{ how: string; at: string | null } | null>;
  shopifyWrite: (mutation: ShopifyReturnWrite["mutation"], externalReturnId: string) => Promise<{ status: string | null }>;
  shopifyEnabled: () => boolean;
  now?: () => Date;
};

const LOCAL_WORD: Record<string, string> = {
  pending_receipt: "en attente du colis",
  failed: "réception en erreur",
  inspected: "contrôlé, à rembourser",
  completed: "terminé",
  rejected: "fermé sans remboursement",
  canceled: "annulé",
  canceled_on_shopify: "annulé sur Shopify (à remettre à plat)",
  closed_on_shopify: "fermé sur Shopify (à remettre à plat)",
  declined_on_shopify: "refusé sur Shopify (à remettre à plat)",
  missing_on_shopify: "introuvable sur Shopify (à remettre à plat)",
};
export const localWord = (s: string) => LOCAL_WORD[s] ?? s;

export function createSavCleanupActions(deps: SavCleanupDeps) {
  const now = () => (deps.now ? deps.now() : new Date());

  async function run(input: SavCleanupInput): Promise<{ ok: true; plan: SavCleanupPlan; done: boolean; repeated?: boolean }> {
    const reason = String(input.reason ?? "").trim();
    if (!SAV_CLEANUP_LABEL[input.action]) throw new SavCleanupError("Action inconnue");
    if (reason.length < 3) throw new SavCleanupError("Indique une raison courte (ce que tu as vérifié).");
    const row = await deps.findRow(input.id);
    if (!row) throw new SavCleanupError("Retour introuvable", 404);

    const audit = Array.isArray(row.auditLogJson) ? (row.auditLogJson as any[]) : [];
    const opKey = String(input.opKey ?? "").trim() || null;
    if (opKey && audit.some((e) => e?.step === "sav_cleanup" && e?.opKey === opKey)) {
      const prev = audit.find((e) => e?.opKey === opKey);
      return { ok: true, done: true, repeated: true, plan: planOf(input.action, String(prev?.fromLocalStatus ?? row.localStatus), row.localStatus, null, "Déjà fait.", false) };
    }

    const target = targetOf(input.action, row);
    if ("refused" in target) throw new SavCleanupError(target.refused, 409);

    let condition: InspectionCondition | null = null;
    if (input.action === "mark_received") {
      condition = (input.condition ?? null) as InspectionCondition | null;
      if (!condition || !CONDITIONS.includes(condition)) throw new SavCleanupError("Choisis l'état de la paire.");
    }

    const enabled = deps.shopifyEnabled();
    const live = row.platform === "shopify" ? await deps.liveStatus(row.externalReturnId) : null;
    const { write, note } = shopifyWriteFor(input.action, row.platform, live);
    const withShopify = Boolean(input.withShopify) && write !== null;
    if (withShopify && !enabled) {
      throw new SavCleanupError("Les actions Shopify sont coupées sur le serveur (SAV_ACTIONS_ENABLED) : décoche « aussi sur Shopify », ou fais-le dans Shopify.", 409);
    }
    const plan = planOf(input.action, row.localStatus, target.to, write, note, enabled, withShopify);

    let evidence: { how: string; at: string | null } | null = null;
    if (input.action === "mark_received") {
      evidence = await deps.evidenceHere(row);
      if (!evidence) {
        throw new SavCleanupError("Rien ne prouve que le colis est chez nous (pas de scan entrepôt, La Poste ne le dit pas livré) : demande à Théo avant de le marquer reçu.", 409);
      }
    }
    if (!input.confirm) return { ok: true, plan, done: false };

    let shopifyResult: { mutation: string; ok: boolean; status: string | null } | null = null;
    if (withShopify && write) {
      const res = await deps.shopifyWrite(write.mutation, row.externalReturnId);
      shopifyResult = { mutation: write.mutation, ok: true, status: res.status };
    }

    const at = now();
    const iso = at.toISOString();
    const raw = obj(row.rawJson);
    const entry = {
      at: iso,
      step: "sav_cleanup",
      ok: true,
      action: input.action,
      reason,
      by: input.by,
      fromLocalStatus: row.localStatus,
      toLocalStatus: target.to,
      shopifyLiveStatus: live,
      shopify: shopifyResult,
      opKey,
      ...(evidence ? { evidence } : {}),
    };
    const data: Record<string, unknown> = {
      localStatus: target.to,
      failureMessage: null,
      auditLogJson: [...audit, entry],
      rawJson: { ...raw, savCleanup: { action: input.action, reason, by: input.by, at: iso } },
    };
    if (shopifyResult?.status) data.miraklStatus = shopifyResult.status;
    if (target.to === "completed" || target.to === "rejected" || target.to === "canceled") {
      data.processStep = "close_done";
      data.completedAt = at;
      if (target.to !== "completed") data.staffNote = reason;
    }
    if (input.action === "reopen") {
      data.completedAt = null;
      data.processStep = target.to === "inspected" ? "awaiting_refund" : "pending";
    }
    if (input.action === "mark_received") {
      const inspection = { condition, boxOk: input.boxOk !== false, note: reason, restocked: false, by: input.by, at: iso, bySav: true, evidence };
      data.processStep = "awaiting_refund";
      data.receivedAt = row.receivedAt ?? at;
      data.rawJson = { ...(data.rawJson as object), opsInspection: inspection };
    }
    const changed = await deps.updateIfStatus(row.id, row.localStatus, data);
    if (changed !== 1) throw new SavCleanupError("Ce retour a changé d'état entre-temps. Recharge la page.", 409);
    return { ok: true, plan, done: true };
  }

  return { run };
}

function planOf(action: SavCleanupAction, from: string, to: string, write: ShopifyReturnWrite | null, note: string, enabled: boolean, withShopify = false): SavCleanupPlan {
  return {
    action,
    label: SAV_CLEANUP_LABEL[action],
    from,
    to,
    local: `Chez nous : « ${localWord(from)} » → « ${localWord(to)} ». Raison et auteur gardés dans l'historique.${action === "mark_received" ? " La paire reste de côté (pas remise en stock) ; le remboursement se fait ensuite avec le bouton « Rembourser »." : ""}`,
    shopify: write,
    shopifyNote: write
      ? withShopify
        ? `Sur Shopify : ${write.description}`
        : enabled
          ? `Possible sur Shopify : ${write.description} Coche « aussi sur Shopify » pour le faire.`
          : `Sur Shopify il faudrait : ${write.description} Actions Shopify coupées (SAV_ACTIONS_ENABLED) : à faire dans Shopify si besoin.`
      : note,
    shopifyEnabled: enabled,
    withShopify,
  };
}
