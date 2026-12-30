import { Prisma } from "@prisma/client";
import { withTx, type WarehouseConn, type WarehouseDb } from "./db";
import { assertWritesEnabled } from "./operations";
import { reconcileLocationCounters, type CounterDrift } from "./locations";
import { expireReservations, proposeDestinations } from "./putaway";
import { ensurePutawayTaskTx } from "./units";

/**
 * W-50 — self-healing of the putaway flow: nothing may stay stuck because a case was not thought of.
 *
 * `findPutawayIssues` lists every active putaway task (or box left on a cart) that no longer makes sense:
 *
 *   UNIT_GONE        the pair is not present any more (sold, out, missing, in transit) but its task is still open
 *   UNIT_QUARANTINE  the pair is in quarantine: it is not put away until released
 *   ALREADY_SHELVED  the pair is already on a level / storage zone
 *   WRONG_SITE       the task belongs to another site than the pair's
 *   TARGET_UNUSABLE  the reserved place is on a blocked / retired / non-storage position
 *   BAD_RESERVATION  RESERVED without a place, or PENDING still holding one
 *   EXPIRED          reservation past its time
 *   MISSING_TASK     a box waits on a cart / receiving zone with no putaway task at all (nobody would ever see it)
 *
 * `healSite` repairs them (cancel / back to PENDING / create the missing task), recounts the occupancy
 * counters from the pairs and tasks, then proposes a place to every box that can have one.
 * Identities and movements are never touched.
 */

export type PutawayIssueType =
  | "UNIT_GONE"
  | "UNIT_QUARANTINE"
  | "ALREADY_SHELVED"
  | "WRONG_SITE"
  | "TARGET_UNUSABLE"
  | "BAD_RESERVATION"
  | "EXPIRED"
  | "MISSING_TASK";

export type PutawayIssue = { type: PutawayIssueType; taskId: string | null; unitId: string; detail: string };

const CANCEL_TYPES: PutawayIssueType[] = ["UNIT_GONE", "UNIT_QUARANTINE", "ALREADY_SHELVED", "WRONG_SITE"];

export async function findPutawayIssues(conn: WarehouseConn, siteId: string): Promise<PutawayIssue[]> {
  const tasks = await conn.$queryRaw<
    {
      taskId: string;
      status: string;
      taskSiteId: string;
      proposedLocationId: string | null;
      expired: boolean;
      unitId: string;
      presence: string;
      qcState: string;
      boxProfile: string;
      unitSiteId: string | null;
      unitLocationKind: string | null;
      targetStatus: string | null;
      targetKind: string | null;
      targetProfile: string | null;
    }[]
  >(Prisma.sql`
    SELECT t."id" AS "taskId", t."status", t."siteId" AS "taskSiteId", t."proposedLocationId",
           (t."status" = 'RESERVED' AND t."reservationExpiresAt" IS NOT NULL AND t."reservationExpiresAt" < now()) AS "expired",
           u."id" AS "unitId", u."presence", u."qcState", u."boxProfile", u."currentSiteId" AS "unitSiteId",
           ul."kind" AS "unitLocationKind", pl."status" AS "targetStatus", pl."kind" AS "targetKind", pl."sizeProfile" AS "targetProfile"
    FROM "WarehousePutawayTask" t
    JOIN "WarehouseUnit" u ON u."id" = t."unitId"
    LEFT JOIN "WarehouseLocation" ul ON ul."id" = u."currentLocationId"
    LEFT JOIN "WarehouseLocation" pl ON pl."id" = t."proposedLocationId"
    WHERE t."siteId" = ${siteId} AND t."status" IN ('PENDING', 'RESERVED')
    ORDER BY t."createdAt", t."id"`);
  const issues: PutawayIssue[] = [];
  for (const t of tasks) {
    const add = (type: PutawayIssueType, detail: string) => issues.push({ type, taskId: t.taskId, unitId: t.unitId, detail });
    if (t.presence !== "PRESENT") add("UNIT_GONE", `paire ${t.presence}`);
    else if (t.unitSiteId !== t.taskSiteId) add("WRONG_SITE", "tâche d'un autre site que la paire");
    else if (t.qcState === "QUARANTINE") add("UNIT_QUARANTINE", "paire en quarantaine");
    else if (t.unitLocationKind === "LEVEL" || t.unitLocationKind === "STORAGE") add("ALREADY_SHELVED", "paire déjà en rayon");
    else if (t.status === "RESERVED" && !t.proposedLocationId) add("BAD_RESERVATION", "place réservée sans niveau");
    else if (t.status === "PENDING" && t.proposedLocationId) add("BAD_RESERVATION", "niveau proposé alors que la tâche est en attente");
    else if (t.status === "RESERVED" && (t.targetStatus !== "ACTIVE" || (t.targetKind !== "LEVEL" && t.targetKind !== "STORAGE"))) add("TARGET_UNUSABLE", "niveau bloqué, retiré ou plus un rayon");
    else if (t.expired) add("EXPIRED", "réservation périmée");
  }
  const lost = await conn.$queryRaw<{ unitId: string }[]>(Prisma.sql`
    SELECT u."id" AS "unitId" FROM "WarehouseUnit" u
    JOIN "WarehouseLocation" l ON l."id" = u."currentLocationId"
    WHERE u."currentSiteId" = ${siteId} AND u."presence" = 'PRESENT' AND u."qcState" <> 'QUARANTINE' AND l."kind" IN ('RECEIVING', 'CART')
      AND NOT EXISTS (SELECT 1 FROM "WarehousePutawayTask" t WHERE t."unitId" = u."id" AND t."status" IN ('PENDING', 'RESERVED'))
      -- A box waits as ONE: its task is carried by one piece. The other pieces are not lost, and a task (then a
      -- reserved place) for each of them would fill the levels with places nothing will take.
      AND NOT EXISTS (
        SELECT 1 FROM "WarehouseCase" c
        JOIN "WarehouseUnit" o ON o."caseId" = c."id" AND o."presence" = 'PRESENT' AND o."currentLocationId" = c."locationId"
        JOIN "WarehousePutawayTask" t ON t."unitId" = o."id" AND t."status" IN ('PENDING', 'RESERVED')
        WHERE c."id" = u."caseId" AND c."status" = 'ACTIVE' AND c."locationId" = u."currentLocationId")
    ORDER BY u."receivedAt" LIMIT 1000`);
  for (const l of lost) issues.push({ type: "MISSING_TASK", taskId: null, unitId: l.unitId, detail: "boîte en zone temporaire sans rangement" });
  return issues;
}

export type HealResult = {
  issues: PutawayIssue[];
  byType: Partial<Record<PutawayIssueType, number>>;
  /** Number of issues repaired (0 in a dry run). */
  fixed: number;
  counters: { checked: number; drifts: CounterDrift[]; fixed: number };
  /** Places proposed to waiting boxes after the repair. */
  proposed: { reserved: number; noSlot: number; remainingPending: number } | null;
};

/**
 * Check (dry run) or repair (`fix`) one site. Safe to call at any time and as often as wanted: it is the same
 * rule set the putaway screen runs when it opens.
 */
export async function healSite(db: WarehouseDb, input: { siteId: string; fix?: boolean; propose?: boolean }, ctx: { operatorId?: string | null; role: any; stationId?: string | null }): Promise<HealResult> {
  if (input.fix) assertWritesEnabled();
  if (input.fix) await expireReservations(db, input.siteId);
  const issues = await findPutawayIssues(db, input.siteId);
  const byType: HealResult["byType"] = {};
  for (const i of issues) byType[i.type] = (byType[i.type] ?? 0) + 1;
  let fixed = 0;
  if (input.fix && issues.length > 0) {
    await withTx(db, async (tx) => {
      const ofType = (types: PutawayIssueType[]) => issues.filter((i) => types.includes(i.type) && i.taskId).map((i) => i.taskId as string);
      const cancel = ofType(CANCEL_TYPES);
      if (cancel.length) {
        await tx.$executeRaw(Prisma.sql`
          UPDATE "WarehousePutawayTask" SET "status" = 'CANCELLED', "cancelReason" = 'HEAL', "updatedAt" = now()
          WHERE "id" IN (${Prisma.join(cancel)}) AND "status" IN ('PENDING', 'RESERVED')`);
      }
      const back = ofType(["TARGET_UNUSABLE", "BAD_RESERVATION", "EXPIRED"]);
      if (back.length) {
        await tx.$executeRaw(Prisma.sql`
          UPDATE "WarehousePutawayTask" SET "status" = 'PENDING', "proposedLocationId" = NULL, "reservedAt" = NULL, "reservationExpiresAt" = NULL,
            "holdReason" = 'HEALED', "updatedAt" = now()
          WHERE "id" IN (${Prisma.join(back)}) AND "status" IN ('PENDING', 'RESERVED')`);
      }
      for (const i of issues.filter((x) => x.type === "MISSING_TASK")) {
        const u = await tx.$queryRaw<{ siteId: string; batchId: string | null; locationId: string; kind: any }[]>(Prisma.sql`
          SELECT u."currentSiteId" AS "siteId", u."originBatchId" AS "batchId", l."id" AS "locationId", l."kind"
          FROM "WarehouseUnit" u JOIN "WarehouseLocation" l ON l."id" = u."currentLocationId"
          WHERE u."id" = ${i.unitId} AND u."presence" = 'PRESENT' AND u."qcState" <> 'QUARANTINE' FOR UPDATE OF u`);
        if (u[0]) await ensurePutawayTaskTx(tx, { unitId: i.unitId, siteId: u[0].siteId, batchId: u[0].batchId, fromLocationId: u[0].locationId, fromKind: u[0].kind }, ctx as any);
      }
    });
    fixed = issues.length;
  }
  // The recount comes after the repairs: reservedCount follows the RESERVED tasks that are really left.
  const counters = await reconcileLocationCounters(db, { siteId: input.siteId, fix: Boolean(input.fix) });
  let proposed: HealResult["proposed"] = null;
  if (input.fix && input.propose !== false) proposed = await proposeDestinations(db, { siteId: input.siteId, limit: 500 }, ctx as any);
  return { issues, byType, fixed, counters, proposed };
}
