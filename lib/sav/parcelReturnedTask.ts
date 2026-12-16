import { prisma } from "@/app/lib/prisma";
import { ddmm } from "@/lib/alerts/time";
import { SavTaskError, toSavTaskRow, type ParcelReturnedFacts, type SavTaskDetails, type SavTaskRow } from "./tasks";

/**
 * Task kind PARCEL_RETURNED: a parcel we sent is coming back to us, undelivered (address wrong, never collected
 * at the post office, refused). Opened by the outbound parcel watch (lib/outboundTracking) as soon as Swiss Post
 * says "returned", before the parcel is back: the customer-service person can already write to the customer.
 * One task per parcel, ever. Nothing here refunds or writes to a customer or to a marketplace.
 *
 * What the person does, by channel (Théo, 2026-12-16): the logistics team scans the parcel when it arrives (the
 * pair goes back to stock through the return file); the SAV decides: re-ship, or refund from the order sheet
 * (Shopify), or handle it on the marketplace (Galaxus, Decathlon).
 */

export const PARCEL_RETURNED_KIND = "PARCEL_RETURNED" as const;
/** Who opens these tasks by itself. */
export const PARCEL_RETURNED_ACTOR = "suivi-colis";

const isShopify = (channel: string | null | undefined) => String(channel ?? "").toUpperCase().startsWith("SHOPIFY");
const isGalaxus = (channel: string | null | undefined) => String(channel ?? "").toUpperCase().startsWith("GALAXUS");
const isDecathlon = (channel: string | null | undefined) => String(channel ?? "").toUpperCase().startsWith("DECATHLON");

/** Pure: what the customer-service person does with a parcel coming back, in words, channel by channel. */
export function parcelReturnedGuidance(channel: string | null | undefined): string {
  if (isShopify(channel)) {
    return "Écrire au client : confirmer l'adresse. Si l'adresse est bonne, réexpédier depuis /scan quand le colis est revenu. Sinon, rembourser depuis la fiche commande SAV (seule porte).";
  }
  if (isGalaxus(channel)) {
    return "Le client passe par Galaxus, pas par nous. Adresse valable : réexpédier quand le colis est revenu. Adresse fausse ou colis refusé : annuler la ligne et note de crédit, avec l'accord de Théo.";
  }
  if (isDecathlon(channel)) {
    return "Le client passe par Decathlon (Mirakl). Adresse valable : réexpédier quand le colis est revenu. Sinon : rembourser et clore la ligne dans Mirakl.";
  }
  return "Vérifier l'adresse avec le client ; réexpédier quand le colis est revenu, sinon rembourser depuis la fiche commande SAV.";
}

/** Pure: the one line the list shows. */
export function parcelReturnedTaskTitle(p: Pick<ParcelReturnedFacts, "carrier" | "trackingNumber" | "returnedAt" | "carrierStatusText">, orderName: string): string {
  const words = p.carrierStatusText ? ` (« ${p.carrierStatusText} »)` : "";
  return `Colis revenu : commande ${orderName}, ${p.carrier} ${p.trackingNumber}, retour vers nous annoncé le ${ddmm(new Date(p.returnedAt))}${words}. Réexpédier ou rembourser ?`;
}

const clean = (v: unknown, max = 200) => {
  const s = String(v ?? "").trim();
  return s ? s.slice(0, max) : null;
};

/**
 * One task per parcel, ever: an open task takes the fresh facts (the return file id once it exists), a decided
 * one stays as the person left it. `created` says whether this call opened it.
 */
export async function openParcelReturnedTask(input: {
  channel: string | null;
  orderRef: string | null;
  orderName: string;
  parcel: Omit<ParcelReturnedFacts, "guidance"> & { guidance?: string };
}): Promise<{ task: SavTaskRow; created: boolean }> {
  const orderName = clean(input.orderName, 80);
  const key = clean(input.parcel.key, 60);
  if (!orderName || !key) throw new SavTaskError("Colis sans commande ou sans numéro : impossible d'ouvrir la tâche.");
  const parcelReturn: ParcelReturnedFacts = { ...input.parcel, key, guidance: input.parcel.guidance ?? parcelReturnedGuidance(input.channel) };
  const title = parcelReturnedTaskTitle(parcelReturn, orderName);
  const existing = await prisma.savTask.findFirst({ where: { kind: PARCEL_RETURNED_KIND, details: { path: ["parcelReturn", "key"], equals: key } }, orderBy: { createdAt: "desc" } });
  if (existing) {
    if (existing.status !== "OPEN") return { task: toSavTaskRow(existing), created: false };
    const details: SavTaskDetails = { ...((existing.details as SavTaskDetails | null) ?? {}), parcelReturn, returnRef: parcelReturn.returnFileId ?? undefined };
    const fileId = clean(parcelReturn.returnFileId, 60);
    const row = await prisma.savTask.update({ where: { id: existing.id }, data: { title, details: details as object, ...(fileId ? { marketplaceReturnId: fileId } : {}) } });
    return { task: toSavTaskRow(row), created: false };
  }
  const details: SavTaskDetails = { parcelReturn, returnRef: parcelReturn.returnFileId ?? undefined, stockWord: "colis en route vers nous : la paire rentre en stock au scan de l'entrepôt" };
  const row = await prisma.savTask.create({
    data: {
      kind: PARCEL_RETURNED_KIND,
      orderName,
      channel: clean(input.channel, 40),
      orderRef: clean(input.orderRef, 80),
      // The return file link: the warehouse scan finds this task through it and completes it instead of opening a second one.
      marketplaceReturnId: clean(parcelReturn.returnFileId, 60),
      title,
      details: details as object,
      createdBy: PARCEL_RETURNED_ACTOR,
    },
  });
  return { task: toSavTaskRow(row), created: true };
}
