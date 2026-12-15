import { prisma } from "@/app/lib/prisma";
import { normalizeOrderName } from "./orderFacts";

export { normalizeOrderName };

/**
 * "Demander à Théo": a question about one order, kept until it is answered. The person who asked sees the
 * answer on the order file; the owner sees what is waiting. Nothing here touches the order itself.
 */

export type SavRequestStatus = "OPEN" | "APPROVED" | "REFUSED" | "WITHDRAWN";

export type SavRequestRow = {
  id: string;
  orderName: string;
  lineId: string | null;
  action: string | null;
  text: string;
  /** Amount the agreement covers, when the question is about money. */
  amount: number | null;
  urgent: boolean;
  status: SavRequestStatus;
  answer: string | null;
  askedBy: string;
  answeredBy: string | null;
  answeredAt: string | null;
  createdAt: string;
};

export class SavRequestError extends Error {
  constructor(
    message: string,
    public status = 400
  ) {
    super(message);
  }
}

const toRow = (r: {
  id: string;
  orderName: string;
  lineId: string | null;
  action: string | null;
  text: string;
  amount: { toString(): string } | null;
  urgent: boolean;
  status: string;
  answer: string | null;
  askedBy: string;
  answeredBy: string | null;
  answeredAt: Date | null;
  createdAt: Date;
}): SavRequestRow => ({
  ...r,
  amount: r.amount === null ? null : Number(r.amount.toString()),
  status: r.status as SavRequestStatus,
  answeredAt: r.answeredAt ? r.answeredAt.toISOString() : null,
  createdAt: r.createdAt.toISOString(),
});

/** An idea for the tools sent from the Gorgias card (« Proposer une amélioration »): a question without an order. */
export const SUGGESTION_ACTION = "AMELIORATION";
export const SUGGESTION_ORDER = "Amélioration";

export async function createSavRequest(input: { orderName: string; lineId?: string | null; action?: string | null; text: string; amount?: number | null; urgent?: boolean; askedBy: string }): Promise<SavRequestRow> {
  const orderName = input.action === SUGGESTION_ACTION ? SUGGESTION_ORDER : normalizeOrderName(input.orderName);
  const text = String(input.text ?? "").trim().slice(0, 800);
  if (!orderName) throw new SavRequestError("Numéro de commande invalide.");
  if (text.length < 5) throw new SavRequestError("Écrire la question (5 caractères au moins).");
  const amount = input.amount === null || input.amount === undefined ? null : Number(input.amount);
  if (amount !== null && (!Number.isFinite(amount) || amount <= 0 || amount > 100_000)) throw new SavRequestError("Montant illisible.");
  const row = await prisma.savRequest.create({
    data: {
      orderName,
      lineId: input.lineId ? String(input.lineId).slice(0, 60) : null,
      action: input.action ? String(input.action).slice(0, 40) : null,
      text,
      amount: amount === null ? null : Math.round(amount * 100) / 100,
      urgent: input.urgent === true,
      askedBy: String(input.askedBy || "sav").slice(0, 40),
    },
  });
  return toRow(row);
}

export async function listSavRequests(filter: { status?: "OPEN" | "ALL"; orderNames?: string[]; limit?: number } = {}): Promise<SavRequestRow[]> {
  const names = filter.orderNames?.map(normalizeOrderName).filter((n): n is string => Boolean(n));
  if (filter.orderNames && !names?.length) return [];
  const rows = await prisma.savRequest.findMany({
    where: { ...(filter.status === "OPEN" ? { status: "OPEN" } : {}), ...(names ? { orderName: { in: names } } : {}) },
    orderBy: [{ createdAt: "desc" }],
    take: Math.min(Math.max(filter.limit ?? 100, 1), 300),
  });
  return rows.map(toRow);
}

export async function countOpenSavRequests(): Promise<number> {
  return prisma.savRequest.count({ where: { status: "OPEN" } });
}

/**
 * approve / refuse: the owner answers an open question. withdraw: the question no longer stands.
 * reopen: an answer or a withdrawal is taken back. Each change is checked against the current state in
 * the same statement, so two people answering at once cannot both win.
 */
export async function changeSavRequest(id: string, change: { action: "approve" | "refuse" | "withdraw" | "reopen"; answer?: string | null; by: string }): Promise<SavRequestRow> {
  const answer = String(change.answer ?? "").trim().slice(0, 800) || null;
  if (change.action === "refuse" && !answer) throw new SavRequestError("Un refus s'explique : écrire la réponse.");
  const by = String(change.by || "admin").slice(0, 40);
  const now = new Date();
  const from: SavRequestStatus[] = change.action === "reopen" ? ["APPROVED", "REFUSED", "WITHDRAWN"] : ["OPEN"];
  const data =
    change.action === "reopen"
      ? { status: "OPEN", answer: null, answeredBy: null, answeredAt: null }
      : change.action === "withdraw"
        ? { status: "WITHDRAWN", answer, answeredBy: by, answeredAt: now }
        : { status: change.action === "approve" ? "APPROVED" : "REFUSED", answer, answeredBy: by, answeredAt: now };
  const done = await prisma.savRequest.updateMany({ where: { id, status: { in: from } }, data });
  const row = await prisma.savRequest.findUnique({ where: { id } });
  if (!row) throw new SavRequestError("Demande introuvable.", 404);
  if (done.count === 0) {
    throw new SavRequestError(change.action === "reopen" ? "Cette demande est déjà ouverte." : "Cette demande a déjà reçu une réponse : recharger la page.", 409);
  }
  return toRow(row);
}
