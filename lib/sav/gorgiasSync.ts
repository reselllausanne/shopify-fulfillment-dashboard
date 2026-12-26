import { prisma } from "@/app/lib/prisma";
import {
  addInternalNote,
  canWriteGorgias,
  createNoteTicket,
  findTicketByExternalId,
  getTicketState,
  gorgiasConfig,
  reopenTicket,
  type GorgiasDeps,
  type TicketState,
} from "./gorgias";
import { customerEmailForOrder, shopifyOrderEmail } from "./gorgiasLinks";
import { widgetBaseUrl } from "./gorgiasWidget";
import { LATE_HANDLED_DAYS, LATE_HANDLED_KIND, markLateInformed } from "./late";
import type { SavRequestRow } from "./requests";
import type { SavTaskDetails } from "./tasks";
import type { LateUnit } from "./today";

/**
 * Everything the SAV must act on becomes a Gorgias ticket, so the team works from one inbox (docs/sav/CADRE-SAV.md):
 *
 *   a returned pair checked at the warehouse (task RETURN_DECISION)  → ticket « Retour reçu », tags sav-appli + sav-retour-recu
 *   a parcel without carrier news (task LOST_PARCEL)                  → ticket « Colis bloqué », tags sav-appli + sav-colis-bloque
 *   a late Shopify order (order book)                                 → ticket « Retard », tags sav-appli + sav-retard
 *
 * Each ticket sits on the customer's profile (the card beside it shows the order), starts with an internal note that
 * says what happened and what to do, and carries the event as its external id: one event never opens two tickets.
 * Nothing is sent to the customer: the SAV answers from the ticket.
 *
 * Back the other way: a ticket closed in Gorgias closes its task in the app (a late order counts as « client
 * prévenu »); a task the app closes by itself (parcel delivered) leaves a note on its ticket; Théo's answer to a
 * question asked from a ticket lands on that ticket as a note and reopens it (noteOwnerAnswer).
 *
 * Writes need SAV_ACTIONS_ENABLED and the Gorgias variables. The pass runs from the background worker when
 * SAV_GORGIAS_TICKETS=1 (gorgiasSyncLoop.ts); scripts/sav/gorgias-sync.ts runs one by hand, dry by default.
 */

export const APP_TAG = "sav-appli";
/** New tickets per pass at most: a backlog is opened over several passes, never as one flood. */
export const MAX_NEW_TICKETS_PER_PASS = 15;
/** Decided tasks still looked at (to leave their closing note on the ticket). */
const RECENT_DECIDED_DAYS = 14;
const DAY = 86_400_000;
const TZ = "Europe/Zurich";

export const taskTicketRef = (taskId: string): string => `savtask:${taskId}`;
export const lateTicketRef = (orderName: string): string => `sav-retard:${orderName}`;

type TaskForTicket = {
  id: string;
  kind: string;
  orderName: string;
  title: string;
  details: SavTaskDetails | null;
  createdAt: Date | string;
};

export type TicketDraft = { subject: string; note: string; tags: string[] };

const day = (iso: string | Date | null | undefined) =>
  iso ? new Date(iso).toLocaleDateString("fr-CH", { day: "2-digit", month: "2-digit", year: "numeric", timeZone: TZ }) : "";
const ficheLink = (base: string, orderName: string) => (base ? `${base}/sav/commande?q=${encodeURIComponent(orderName)}` : "");

/** Pure: the ticket a task opens. Null for a kind that never opens one. */
export function ticketForTask(task: TaskForTicket, base: string): TicketDraft | null {
  const d = task.details ?? null;
  const fiche = ficheLink(base, task.orderName);
  if (task.kind === "RETURN_DECISION") {
    const pair = [d?.productName, d?.sizeLabel ? `taille ${d.sizeLabel}` : null].filter(Boolean).join(", ");
    return {
      subject: `Retour reçu : commande ${task.orderName}${pair ? ` (${pair})` : ""}`,
      tags: [APP_TAG, "sav-retour-recu"],
      note: [
        `Ouvert par l'appli le ${day(task.createdAt)}. ${task.title}`,
        d?.stockWord ? `État : ${d.stockWord}.` : null,
        "",
        "À faire :",
        "1. Ouvrir la fiche commande, bouton « Rembourser le retour » : carte en entier ou avoir +10 CHF. L'appli calcule le montant. Paire portée ou abîmée : c'est toi qui décides (montant complet, réduit, ou refus avec la raison).",
        "2. Répondre au client depuis ce ticket : modèle « SAV 7. Remboursement effectué ».",
        "3. Fermer le ticket : la tâche se ferme dans l'appli.",
        fiche ? `Fiche commande : ${fiche}` : null,
      ]
        .filter((l) => l !== null)
        .join("\n"),
    };
  }
  if (task.kind === "LOST_PARCEL") {
    const p = d?.parcel;
    return {
      subject: `Colis bloqué : commande ${task.orderName}${p?.trackingNumber ? ` (${p.carrier ?? "colis"} ${p.trackingNumber})` : ""}`,
      tags: [APP_TAG, "sav-colis-bloque"],
      note: [
        `Ouvert par l'appli le ${day(task.createdAt)}. ${task.title}`,
        p?.trackingUrl ? `Suivi : ${p.trackingUrl}` : null,
        "",
        "À faire :",
        "1. Prévenir le client que nous enquêtons : modèle « SAV 4. Colis sans mouvement ».",
        "2. Lancer la recherche à La Poste (post.ch → « Détérioration ou perte d'un envoi ») avec le n° d'envoi.",
        "3. Si le colis reste perdu : renvoi ou remboursement depuis la fiche commande. Si le transporteur le livre, l'appli l'écrit ici.",
        fiche ? `Fiche commande : ${fiche}` : null,
      ]
        .filter((l) => l !== null)
        .join("\n"),
    };
  }
  return null;
}

/** Pure: the ticket a late order opens. `units` are its late pairs. */
export function ticketForLateOrder(orderName: string, units: Pick<LateUnit, "productName" | "sizeLabel" | "text" | "stateLabel" | "express" | "orderedAt" | "ageDays">[], base: string): TicketDraft {
  const fiche = ficheLink(base, orderName);
  const first = units[0];
  const express = units.some((u) => u.express);
  return {
    subject: `Retard : commande ${orderName}${express ? " (express)" : ""}`,
    tags: [APP_TAG, "sav-retard"],
    note: [
      `Ouvert par l'appli : commande du ${day(first?.orderedAt)} (${first?.ageDays ?? "?"} jours), en retard.`,
      ...units.map((u) => `• ${u.productName}${u.sizeLabel ? ` (${u.sizeLabel})` : ""} : ${u.stateLabel}. ${u.text}`),
      "",
      "À faire :",
      "1. Fiche commande, bouton « Geste pour retard » : le montant est calculé (prix express payé − prix standard, sinon 20 CHF fixes), sans accord à demander.",
      "2. Écrire au client depuis ce ticket : modèle « SAV 17. Commande en retard ». S'il préfère annuler : remboursement intégral.",
      `3. Fermer le ticket : la commande compte comme « client prévenu » ${LATE_HANDLED_DAYS} jours, puis le ticket se rouvre si rien n'est arrivé.`,
      fiche ? `Fiche commande : ${fiche}` : null,
    ]
      .filter((l) => l !== null)
      .join("\n"),
  };
}

/** Pure: the Gorgias ticket a question names (« (ticket Gorgias 123) », written by the card's button). */
export function ticketIdInQuestion(text: string | null | undefined): number | null {
  const m = /\(ticket Gorgias (\d{1,12})\)/.exec(String(text ?? ""));
  const n = m ? Number(m[1]) : Number.NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Pure: true when a late order's closed ticket is old enough to be reopened (the order is still late). */
export function lateTicketDueAgain(ticket: Pick<TicketState, "status" | "closedAt">, now: Date): boolean {
  if (ticket.status !== "closed" || !ticket.closedAt) return false;
  return now.getTime() - new Date(ticket.closedAt).getTime() >= LATE_HANDLED_DAYS * DAY;
}

export type SyncReport = {
  apply: boolean;
  opened: string[];
  linked: string[];
  tasksClosed: string[];
  notes: string[];
  lateInformed: string[];
  reopened: string[];
  wouldOpen: string[];
  skipped: string[];
  errors: string[];
};

const emptyReport = (apply: boolean): SyncReport => ({ apply, opened: [], linked: [], tasksClosed: [], notes: [], lateInformed: [], reopened: [], wouldOpen: [], skipped: [], errors: [] });

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** One pass. Dry (apply=false): reads Gorgias, writes nothing, says what it would do. */
export async function runSavGorgiasPass(opts: { apply: boolean; now?: Date; maxNew?: number; paceMs?: number; deps?: GorgiasDeps } = { apply: false }): Promise<SyncReport> {
  const now = opts.now ?? new Date();
  const deps = opts.deps ?? {};
  const pace = opts.paceMs ?? 600;
  const report = emptyReport(opts.apply);
  const cfg = gorgiasConfig(deps.env ?? process.env);
  if (!cfg) {
    report.errors.push("Gorgias pas configuré.");
    return report;
  }
  if (opts.apply && !canWriteGorgias(deps.env ?? process.env)) {
    report.errors.push("Écriture Gorgias coupée (SAV_ACTIONS_ENABLED).");
    return report;
  }
  const base = widgetBaseUrl(deps.env ?? process.env);
  let budget = opts.maxNew ?? MAX_NEW_TICKETS_PER_PASS;

  const open = async (ref: string, label: string, email: string, draft: TicketDraft): Promise<number | null> => {
    if (budget <= 0) {
      report.skipped.push(`${label} : plafond de ${opts.maxNew ?? MAX_NEW_TICKETS_PER_PASS} nouveaux tickets atteint, au prochain passage`);
      return null;
    }
    budget -= 1;
    if (!opts.apply) {
      report.wouldOpen.push(`${label} → « ${draft.subject} » (${email === cfg.email ? "ticket interne" : "profil du client"})`);
      return null;
    }
    const res = await createNoteTicket({ customerEmail: email, subject: draft.subject, note: draft.note, tags: draft.tags, externalId: ref }, deps);
    await pause(pace);
    if (!res.ok) {
      report.errors.push(`${label} : ${res.error}`);
      return null;
    }
    report.opened.push(`${label} → ticket ${res.data.id}`);
    return res.data.id;
  };

  // 1. Tasks of the app: returns received, parcels without news.
  const tasks = await prisma.savTask.findMany({
    where: { kind: { in: ["RETURN_DECISION", "LOST_PARCEL"] }, OR: [{ status: "OPEN" }, { decidedAt: { gte: new Date(now.getTime() - RECENT_DECIDED_DAYS * DAY) } }] },
    orderBy: { createdAt: "asc" },
    take: 500,
  });
  for (const t of tasks) {
    const details = (t.details as SavTaskDetails | null) ?? null;
    const label = `${t.kind === "LOST_PARCEL" ? "Colis bloqué" : "Retour reçu"} ${t.orderName}`;
    let ticketId = details?.gorgiasTicketId ?? null;
    try {
      if (!ticketId) {
        if (t.status !== "OPEN") continue;
        const found = await findTicketByExternalId(taskTicketRef(t.id), deps);
        await pause(pace);
        if (!found.ok) {
          report.errors.push(`${label} : ${found.error}`);
          continue;
        }
        let opened = false;
        if (found.data) ticketId = found.data.id;
        else {
          const draft = ticketForTask({ ...t, details }, base);
          if (!draft) continue;
          const email = (await customerEmailForOrder(t.channel, t.orderRef ?? t.orderName)) ?? cfg.email;
          ticketId = await open(taskTicketRef(t.id), label, email, draft);
          if (!ticketId) continue;
          opened = true;
        }
        if (!opened) report.linked.push(`${label} → ticket ${ticketId} (déjà ouvert)`);
        if (opts.apply) await prisma.savTask.update({ where: { id: t.id }, data: { details: { ...(details ?? {}), gorgiasTicketId: ticketId } as object } });
        continue;
      }
      if (t.status === "OPEN") {
        const state = await getTicketState(ticketId, deps);
        await pause(pace);
        if (!state.ok) {
          report.errors.push(`${label} : ${state.error}`);
          continue;
        }
        if (state.data?.status === "closed") {
          report.tasksClosed.push(`${label} (ticket ${ticketId} fermé)`);
          if (opts.apply) {
            await prisma.savTask.updateMany({
              where: { id: t.id, status: "OPEN" },
              data: { status: "DONE", decision: "Traité dans Gorgias (ticket fermé).", decidedBy: "gorgias", decidedAt: now },
            });
          }
        }
        continue;
      }
      // Decided in the app (parcel delivered, decision taken on the screen): say it on the ticket, once.
      if (t.decidedBy !== "gorgias" && !details?.gorgiasClosedNoted) {
        report.notes.push(`${label} : tâche close dans l'appli, note sur le ticket ${ticketId}`);
        if (opts.apply) {
          const res = await addInternalNote(ticketId, `L'appli a clos cette tâche : ${t.decision ?? "sans précision"}${t.decidedBy ? ` (${t.decidedBy})` : ""}.`, deps, { externalId: `${taskTicketRef(t.id)}:clos` });
          await pause(pace);
          if (!res.ok) {
            report.errors.push(`${label} : ${res.error}`);
            continue;
          }
          await prisma.savTask.update({ where: { id: t.id }, data: { details: { ...(details ?? {}), gorgiasClosedNoted: true } as object } });
        }
      }
    } catch (err) {
      report.errors.push(`${label} : ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 2. Late Shopify orders not marked « client prévenu » in the last days.
  try {
    const { lateUnits } = await import("./today");
    const [units, marks] = await Promise.all([
      lateUnits(now),
      prisma.savTask.findMany({ where: { kind: LATE_HANDLED_KIND, createdAt: { gte: new Date(now.getTime() - LATE_HANDLED_DAYS * DAY) } }, select: { unitId: true, orderName: true } }),
    ]);
    const handled: { unitId: string | null; orderName: string }[] = marks;
    const handledUnits = new Set(handled.map((m) => m.unitId).filter(Boolean));
    const handledOrders = new Set(handled.filter((m) => !m.unitId).map((m) => m.orderName));
    const byOrder = new Map<string, LateUnit[]>();
    for (const u of units) {
      if (u.channel !== "SHOPIFY" || handledUnits.has(u.id) || handledOrders.has(u.orderName)) continue;
      byOrder.set(u.orderName, [...(byOrder.get(u.orderName) ?? []), u]);
    }
    for (const [orderName, list] of byOrder) {
      const label = `Retard ${orderName}`;
      const found = await findTicketByExternalId(lateTicketRef(orderName), deps);
      await pause(pace);
      if (!found.ok) {
        report.errors.push(`${label} : ${found.error}`);
        continue;
      }
      const ticket = found.data;
      if (!ticket) {
        const email = (await customerEmailForOrder("SHOPIFY", list[0].orderRef)) ?? (await shopifyOrderEmail(orderName).catch(() => null));
        if (!email) {
          report.skipped.push(`${label} : pas d'e-mail client (ni nos tables ni la boutique)`);
          continue;
        }
        await open(lateTicketRef(orderName), label, email, ticketForLateOrder(orderName, list, base));
        continue;
      }
      if (ticket.status !== "closed") continue;
      if (lateTicketDueAgain(ticket, now)) {
        report.reopened.push(`${label} : toujours en retard, ticket ${ticket.id} rouvert`);
        if (opts.apply) {
          const note = await addInternalNote(ticket.id, `Toujours en retard après ${LATE_HANDLED_DAYS} jours :\n${list.map((u) => `• ${u.productName} : ${u.stateLabel}. ${u.text}`).join("\n")}\nRecontacter le client (modèle SAV 17) ou proposer l'annulation.`, deps);
          if (note.ok) await reopenTicket(ticket.id, deps);
          else report.errors.push(`${label} : ${note.error}`);
          await pause(pace);
        }
        continue;
      }
      // Closed recently: the SAV handled it. The app's list agrees (« client prévenu »).
      report.lateInformed.push(`${label} (ticket ${ticket.id} fermé)`);
      if (opts.apply) await markLateInformed(prisma, { orderName }, "gorgias");
    }
  } catch (err) {
    report.errors.push(`Retards : ${err instanceof Error ? err.message : String(err)}`);
  }
  return report;
}

/**
 * Théo answered a question asked from a Gorgias ticket: the answer goes on that ticket as an internal note and the
 * ticket comes back to the open queue. Never throws (the answer itself is already saved); returns what happened.
 */
export async function noteOwnerAnswer(item: Pick<SavRequestRow, "id" | "text" | "status" | "answer" | "orderName" | "amount">, deps: GorgiasDeps = {}): Promise<string | null> {
  const ticketId = ticketIdInQuestion(item.text);
  if (!ticketId || !["APPROVED", "REFUSED"].includes(item.status)) return null;
  if (!canWriteGorgias(deps.env ?? process.env)) return "écriture Gorgias coupée";
  const verdict = item.status === "APPROVED" ? "Accord de Théo" : "Refus de Théo";
  const amount = item.amount !== null && item.amount !== undefined ? ` (jusqu'à ${Number(item.amount).toFixed(2)} CHF)` : "";
  const body = `${verdict}${amount} pour ${item.orderName}.${item.answer ? `\n« ${item.answer} »` : ""}\nQuestion : ${item.text.replace(/\s*\(ticket Gorgias \d+\)\s*$/, "")}`;
  try {
    const note = await addInternalNote(ticketId, body, deps, { externalId: `savrequest:${item.id}:${item.status}` });
    if (!note.ok) return note.error;
    const reopened = await reopenTicket(ticketId, deps);
    return reopened.ok ? null : reopened.error;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}
