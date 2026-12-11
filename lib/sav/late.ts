import type { PrismaClient } from "@prisma/client";
import { OPEN_STATES } from "@/lib/orderbook/types";

/** A late delivery marked "customer informed" is hidden this long. Stored as a closed SavTask of this kind. */
export const LATE_HANDLED_KIND = "LATE_HANDLED";
export const LATE_HANDLED_DAYS = 7;

/**
 * "Client prévenu": the late pairs leave the SAV list for LATE_HANDLED_DAYS and come back if they still have not
 * arrived. Nothing is sent to anyone. By unit, or every open pair of an order (the Gorgias card works by order).
 */
export async function markLateInformed(db: PrismaClient, target: { unitId: string } | { orderName: string }, by: string): Promise<{ marked: number }> {
  const units =
    "unitId" in target
      ? await db.orderBookUnit.findMany({ where: { id: target.unitId } })
      : await db.orderBookUnit.findMany({ where: { orderRef: { in: [target.orderName, target.orderName.replace(/^#/, ""), `#${target.orderName.replace(/^#/, "")}`] }, state: { in: [...OPEN_STATES] }, closedAt: null } });
  if (units.length === 0) return { marked: 0 };
  const now = new Date();
  await db.savTask.createMany({
    data: units.map((unit) => ({
      kind: LATE_HANDLED_KIND,
      orderName: unit.orderRef,
      channel: unit.channel,
      orderRef: unit.orderRef,
      unitId: unit.id,
      title: `Retard suivi : ${unit.productName}`,
      status: "DONE",
      decision: `Client prévenu. La ligne revient dans ${LATE_HANDLED_DAYS} jours si la paire n'est pas arrivée.`,
      decidedBy: by,
      decidedAt: now,
      createdBy: by,
    })),
  });
  return { marked: units.length };
}
