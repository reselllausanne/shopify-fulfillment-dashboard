import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import {
  buildLevelCode,
  buildLevelShortCode,
  buildRackCode,
  buildRowCode,
  buildSectorCode,
  computeWalkSequence,
  isLocationCode,
  isSiteCode,
} from "./codes";
import { BOX_PROFILE_LABEL, parseProfile } from "./boxProfiles";
import { releaseWrongFamilyReservationsTx } from "./familyFilter";
import { levelCapacitySql } from "./levelRoom";
import { LEVEL_FAMILY_LABEL, isLevelFamily, type LevelFamily } from "./productFamily";
import { withTx, type WarehouseConn, type WarehouseDb, type WarehouseTx } from "./db";
import { WarehouseError, conflict, invalid, isUniqueViolation, notFound } from "./errors";
import { assertWritesEnabled } from "./operations";
import {
  UNIT_HOLDING_KINDS,
  type ActorContext,
  type LocationKind,
  type LocationStatus,
  type LocationSummary,
} from "./types";

// ───────────────────────────── Sites ─────────────────────────────

export type SiteRow = {
  id: string;
  code: string;
  name: string;
  countryCode: string;
  timezone: string;
  status: string;
  isTest: boolean;
};

export async function listSites(conn: WarehouseConn, opts: { includeRetired?: boolean } = {}): Promise<SiteRow[]> {
  return conn.$queryRaw<SiteRow[]>(Prisma.sql`
    SELECT "id", "code", "name", "countryCode", "timezone", "status", "isTest"
    FROM "WarehouseSite"
    ${opts.includeRetired ? Prisma.empty : Prisma.sql`WHERE "status" = 'ACTIVE'`}
    ORDER BY "code"`);
}

export async function getSite(conn: WarehouseConn, idOrCode: string): Promise<SiteRow> {
  const rows = await conn.$queryRaw<SiteRow[]>(Prisma.sql`
    SELECT "id", "code", "name", "countryCode", "timezone", "status", "isTest"
    FROM "WarehouseSite" WHERE "id" = ${idOrCode} OR "code" = ${idOrCode.toUpperCase()} LIMIT 1`);
  if (!rows[0]) throw notFound("Site", { site: idOrCode });
  return rows[0];
}

/**
 * Adding a warehouse = one site row + addresses + access. Existing units are untouched.
 * The code is printed inside pair QR codes, so it can never change afterwards (DB trigger).
 */
export async function createSite(
  db: WarehouseDb,
  input: { code: string; name: string; countryCode: string; timezone?: string; isTest?: boolean }
): Promise<SiteRow> {
  assertWritesEnabled();
  const code = String(input.code ?? "").trim().toUpperCase();
  if (!isSiteCode(code)) throw invalid("Code site attendu : 2 lettres + 2 chiffres (ex. CH01).");
  const name = String(input.name ?? "").trim();
  if (!name) throw invalid("Nom du site requis.");
  const countryCode = String(input.countryCode ?? "").trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(countryCode)) throw invalid("Pays attendu : code ISO à 2 lettres.");
  try {
    const rows = await db.$queryRaw<SiteRow[]>(Prisma.sql`
      INSERT INTO "WarehouseSite" ("id", "code", "name", "countryCode", "timezone", "isTest")
      VALUES (${randomUUID()}, ${code}, ${name}, ${countryCode}, ${input.timezone?.trim() || "Europe/Zurich"}, ${Boolean(input.isTest)})
      RETURNING "id", "code", "name", "countryCode", "timezone", "status", "isTest"`);
    return rows[0];
  } catch (err) {
    if (isUniqueViolation(err)) throw conflict("CONFLICT", `Le site ${code} existe déjà.`);
    throw err;
  }
}

/** Retire a site from new operations; its issued codes keep resolving (C05). */
export async function setSiteStatus(db: WarehouseDb, siteId: string, status: "ACTIVE" | "RETIRED"): Promise<SiteRow> {
  assertWritesEnabled();
  const rows = await db.$queryRaw<SiteRow[]>(Prisma.sql`
    UPDATE "WarehouseSite" SET "status" = ${status}, "updatedAt" = now() WHERE "id" = ${siteId}
    RETURNING "id", "code", "name", "countryCode", "timezone", "status", "isTest"`);
  if (!rows[0]) throw notFound("Site");
  return rows[0];
}

// ───────────────────────────── Locations ─────────────────────────────

type LocationDbRow = Omit<LocationSummary, "freeCount" | "fullSetAt"> & { fullSetAt: Date | string | null };

// "capacity" is the room the level is taken to have (what putaway uses, levelRoom.ts); "storedCapacity" the number kept.
const LOCATION_COLUMNS = Prisma.sql`
  l."id", l."siteId", s."code" AS "siteCode", l."code", l."shortCode", l."kind", l."holdsUnits",
  l."sector", l."rowNo", l."rackNo", l."levelNo", l."walkSequence", ${levelCapacitySql("l")} AS "capacity", l."capacity" AS "storedCapacity",
  l."capacityConfirmed", l."sizeProfile", l."productFamily",
  l."status", l."statusReason", l."manuallyFull", l."fullSetAt", l."fullReason", l."occupiedCount", l."reservedCount"`;

export function toLocationSummary(row: LocationDbRow): LocationSummary {
  return {
    ...row,
    fullSetAt: row.fullSetAt ? new Date(row.fullSetAt).toISOString() : null,
    freeCount: row.capacity === null ? null : Math.max(0, row.capacity - row.occupiedCount - row.reservedCount),
  };
}

export async function getLocation(conn: WarehouseConn, id: string): Promise<LocationSummary> {
  const rows = await conn.$queryRaw<LocationDbRow[]>(Prisma.sql`
    SELECT ${LOCATION_COLUMNS} FROM "WarehouseLocation" l JOIN "WarehouseSite" s ON s."id" = l."siteId"
    WHERE l."id" = ${id}`);
  if (!rows[0]) throw notFound("Emplacement", { locationId: id });
  return toLocationSummary(rows[0]);
}

/**
 * Resolve a scanned location code through the code registry (current code or historic alias).
 * `viaAlias` tells the operator the shelf label is outdated.
 */
export async function resolveLocationCode(
  conn: WarehouseConn,
  code: string
): Promise<(LocationSummary & { viaAlias: boolean; scannedCode: string }) | null> {
  const normalized = String(code ?? "").trim().toUpperCase();
  if (!normalized) return null;
  const rows = await conn.$queryRaw<(LocationDbRow & { isPrimary: boolean })[]>(Prisma.sql`
    SELECT ${LOCATION_COLUMNS}, c."isPrimary"
    FROM "WarehouseLocationCode" c
    JOIN "WarehouseLocation" l ON l."id" = c."locationId"
    JOIN "WarehouseSite" s ON s."id" = l."siteId"
    WHERE c."code" = ${normalized}`);
  if (!rows[0]) return null;
  const { isPrimary, ...row } = rows[0];
  return { ...toLocationSummary(row), viaAlias: !isPrimary || row.code !== normalized, scannedCode: normalized };
}

type NewLocation = {
  siteId: string;
  parentId: string | null;
  code: string;
  shortCode: string;
  kind: LocationKind;
  sector?: string | null;
  rowNo?: number | null;
  rackNo?: number | null;
  levelNo?: number | null;
  walkSequence?: number;
  capacity?: number | null;
  sizeProfile?: string;
  productFamily?: string;
};

/** W-50: format a level accepts: STANDARD | LARGE | SMALL | OTHER | ANY. Empty = STANDARD; anything else is refused. */
export function normalizeLevelProfile(value: string | null | undefined): string {
  const raw = String(value ?? "").trim();
  if (!raw) return "STANDARD";
  const p = parseProfile(raw, true);
  if (!p) throw invalid(`Format de niveau : ${Object.values(BOX_PROFILE_LABEL).join(", ")}.`);
  return p;
}

/** W-54: family a level is dedicated to. Empty = SHOES (general); anything else is refused. */
export function normalizeFamily(value: string | null | undefined): LevelFamily {
  const raw = String(value ?? "").trim().toUpperCase();
  if (!raw) return "SHOES";
  if (!isLevelFamily(raw)) throw invalid(`Type de rack : ${Object.values(LEVEL_FAMILY_LABEL).join(", ")}.`);
  return raw;
}

/** Insert a location + its primary code. Returns null when the code already exists (idempotent generators). */
async function insertLocationTx(tx: WarehouseTx, loc: NewLocation): Promise<string | null> {
  const id = randomUUID();
  const codeRow = await tx.$queryRaw<{ code: string }[]>(Prisma.sql`
    SELECT "code" FROM "WarehouseLocationCode" WHERE "code" = ${loc.code}`);
  if (codeRow.length > 0) return null;
  const inserted = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
    INSERT INTO "WarehouseLocation"
      ("id", "siteId", "parentId", "code", "shortCode", "kind", "holdsUnits", "sector", "rowNo", "rackNo", "levelNo",
       "walkSequence", "capacity", "sizeProfile", "productFamily", "capacityConfirmed")
    VALUES
      (${id}, ${loc.siteId}, ${loc.parentId}, ${loc.code}, ${loc.shortCode}, ${loc.kind},
       ${UNIT_HOLDING_KINDS.includes(loc.kind)}, ${loc.sector ?? null}, ${loc.rowNo ?? null}, ${loc.rackNo ?? null},
       ${loc.levelNo ?? null}, ${loc.walkSequence ?? 0}, ${loc.capacity ?? null}, ${normalizeLevelProfile(loc.sizeProfile)}, ${normalizeFamily(loc.productFamily)},
       ${loc.capacity !== null && loc.capacity !== undefined})
    ON CONFLICT ("code") DO NOTHING
    RETURNING "id"`);
  if (inserted.length === 0) return null;
  await tx.$executeRaw(Prisma.sql`
    INSERT INTO "WarehouseLocationCode" ("code", "locationId", "isPrimary") VALUES (${loc.code}, ${id}, true)`);
  return id;
}

/** Short codes are what humans read and type: two live locations of one site must never share one (also guarded by a partial UNIQUE index). */
async function assertShortCodeFree(tx: WarehouseTx | WarehouseDb, siteId: string, shortCode: string, exceptId: string): Promise<void> {
  const rows = await tx.$queryRaw<{ code: string }[]>(Prisma.sql`
    SELECT "code" FROM "WarehouseLocation"
    WHERE "siteId" = ${siteId} AND "shortCode" = ${shortCode} AND "status" <> 'RETIRED' AND "id" <> ${exceptId} LIMIT 1`);
  if (rows[0]) throw conflict("CONFLICT", `Le code court ${shortCode} est déjà pris par ${rows[0].code}.`);
}

async function findLocationIdByCode(tx: WarehouseTx, code: string): Promise<string> {
  const rows = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT "id" FROM "WarehouseLocation" WHERE "code" = ${code}`);
  if (!rows[0]) throw notFound("Emplacement", { code });
  return rows[0].id;
}

export type GenerateRacksInput = {
  siteId: string;
  sector: string;
  rowFrom: number;
  rowTo: number;
  racksPerRow: number;
  levelsPerRack: number;
  /** Pairs a level takes, when known. Left out: the level is filled until a person says « Plein » (levelRoom.ts). */
  capacityPerLevel?: number | null;
  sizeProfile?: string;
  /** W-54: type of the racks created (existing levels keep theirs). */
  productFamily?: string;
  /** Even rows walked in reverse rack order (aisle walked there and back). */
  serpentine?: boolean;
  /** 0-based order of this sector in the site walk. */
  sectorIndex?: number;
};

/**
 * Assisted creation of a rack block: SECTOR → ROW → RACK → LEVEL, with codes
 * `CH01-A-R01-T03-N02`. Re-running the same generation only adds what is missing.
 */
export async function generateRacks(
  db: WarehouseDb,
  input: GenerateRacksInput
): Promise<{ created: number; skipped: number; levelCodes: string[]; retiredSkipped: number }> {
  assertWritesEnabled();
  const sector = String(input.sector ?? "").trim().toUpperCase();
  if (!/^[A-Z0-9]{1,4}$/.test(sector)) throw invalid("Secteur attendu : 1 à 4 lettres/chiffres (ex. A).");
  const capacityPerLevel = input.capacityPerLevel ?? null;
  const ints = [input.rowFrom, input.rowTo, input.racksPerRow, input.levelsPerRack, ...(capacityPerLevel === null ? [] : [capacityPerLevel])];
  if (ints.some((n) => !Number.isInteger(n) || n < 0)) throw invalid("Valeurs entières positives attendues.");
  if (input.rowFrom < 1 || input.rowTo < input.rowFrom || input.rowTo > 99) throw invalid("Rangées attendues entre 1 et 99.");
  if (input.racksPerRow < 1 || input.racksPerRow > 99) throw invalid("Racks par rangée : 1 à 99.");
  if (input.levelsPerRack < 1 || input.levelsPerRack > 20) throw invalid("Niveaux par rack : 1 à 20.");
  const totalLevels = (input.rowTo - input.rowFrom + 1) * input.racksPerRow * input.levelsPerRack;
  if (totalLevels > 20_000) throw invalid("Génération limitée à 20 000 niveaux par appel.");

  return withTx(
    db,
    async (tx) => {
      const site = await getSite(tx, input.siteId);
      let created = 0;
      let skipped = 0;
      const levelCodes: string[] = [];
      const count = (id: string | null) => (id ? (created += 1) : (skipped += 1));

      const sectorCode = buildSectorCode(site.code, sector);
      count(
        await insertLocationTx(tx, {
          siteId: site.id,
          parentId: null,
          code: sectorCode,
          shortCode: sector,
          kind: "SECTOR",
          sector,
          walkSequence: (input.sectorIndex ?? 0) * 1_000_000,
        })
      );
      const sectorId = await findLocationIdByCode(tx, sectorCode);

      for (let rowNo = input.rowFrom; rowNo <= input.rowTo; rowNo += 1) {
        const rowCode = buildRowCode({ siteCode: site.code, sector, rowNo });
        count(
          await insertLocationTx(tx, {
            siteId: site.id,
            parentId: sectorId,
            code: rowCode,
            shortCode: `${sector}-${String(rowNo).padStart(2, "0")}`,
            kind: "ROW",
            sector,
            rowNo,
            walkSequence: (input.sectorIndex ?? 0) * 1_000_000 + rowNo * 10_000,
          })
        );
        const rowId = await findLocationIdByCode(tx, rowCode);

        for (let rackNo = 1; rackNo <= input.racksPerRow; rackNo += 1) {
          const rackCode = buildRackCode({ siteCode: site.code, sector, rowNo, rackNo });
          count(
            await insertLocationTx(tx, {
              siteId: site.id,
              parentId: rowId,
              code: rackCode,
              shortCode: `${sector}-${String(rowNo).padStart(2, "0")}-${String(rackNo).padStart(2, "0")}`,
              kind: "RACK",
              sector,
              rowNo,
              rackNo,
              walkSequence: computeWalkSequence({
                sectorIndex: input.sectorIndex ?? 0,
                rowNo,
                rackNo,
                levelNo: 0,
                racksPerRow: input.racksPerRow,
                serpentine: input.serpentine !== false,
              }),
            })
          );
          const rackId = await findLocationIdByCode(tx, rackCode);

          for (let levelNo = 1; levelNo <= input.levelsPerRack; levelNo += 1) {
            const code = buildLevelCode({ siteCode: site.code, sector, rowNo, rackNo, levelNo });
            const id = await insertLocationTx(tx, {
              siteId: site.id,
              parentId: rackId,
              code,
              shortCode: buildLevelShortCode({ sector, rowNo, rackNo, levelNo }),
              kind: "LEVEL",
              sector,
              rowNo,
              rackNo,
              levelNo,
              capacity: capacityPerLevel,
              sizeProfile: normalizeLevelProfile(input.sizeProfile),
              productFamily: input.productFamily,
              walkSequence: computeWalkSequence({
                sectorIndex: input.sectorIndex ?? 0,
                rowNo,
                rackNo,
                levelNo,
                racksPerRow: input.racksPerRow,
                serpentine: input.serpentine !== false,
              }),
            });
            count(id);
            if (id) levelCodes.push(code);
          }
        }
      }
      if (levelCodes.length) await releaseWrongFamilyReservationsTx(tx, site.id);
      // A retired code is never recreated: say so, instead of silently skipping it like an existing one.
      const retired = await tx.$queryRaw<{ n: number }[]>(Prisma.sql`
        SELECT count(*)::int AS n FROM "WarehouseLocation"
        WHERE "siteId" = ${site.id} AND "kind" = 'LEVEL' AND "status" = 'RETIRED' AND "sector" = ${sector}
          AND "rowNo" BETWEEN ${input.rowFrom} AND ${input.rowTo} AND "rackNo" <= ${input.racksPerRow} AND "levelNo" <= ${input.levelsPerRack}`);
      return { created, skipped, levelCodes, retiredSkipped: retired[0]?.n ?? 0 };
    },
    { timeoutMs: 120_000 }
  );
}

/**
 * Create one level (and its sector / row / rack parents when missing) — used by the assisted
 * CSV import and by "ajouter une adresse". Idempotent: an existing code is left untouched.
 */
export async function createLevelTx(
  tx: WarehouseTx,
  input: { siteId: string; sector: string; rowNo: number; rackNo: number; levelNo: number; capacity: number; sizeProfile?: string; racksPerRow?: number; serpentine?: boolean }
): Promise<{ code: string; created: boolean }> {
  const sector = String(input.sector ?? "").trim().toUpperCase();
  if (!/^[A-Z0-9]{1,4}$/.test(sector)) throw invalid("Secteur attendu : 1 à 4 lettres/chiffres.");
  for (const [label, v, max] of [["Rangée", input.rowNo, 99], ["Rack", input.rackNo, 99], ["Niveau", input.levelNo, 20]] as const) {
    if (!Number.isInteger(v) || v < 1 || v > max) throw invalid(`${label} attendu entre 1 et ${max}.`);
  }
  if (!Number.isInteger(input.capacity) || input.capacity < 0 || input.capacity > 10_000) throw invalid("Capacité : entier positif.");
  const site = await getSite(tx, input.siteId);
  const pad = (n: number) => String(n).padStart(2, "0");
  const sectorCode = buildSectorCode(site.code, sector);
  await insertLocationTx(tx, { siteId: site.id, parentId: null, code: sectorCode, shortCode: sector, kind: "SECTOR", sector });
  const sectorId = await findLocationIdByCode(tx, sectorCode);
  const rowCode = buildRowCode({ siteCode: site.code, sector, rowNo: input.rowNo });
  await insertLocationTx(tx, { siteId: site.id, parentId: sectorId, code: rowCode, shortCode: `${sector}-${pad(input.rowNo)}`, kind: "ROW", sector, rowNo: input.rowNo, walkSequence: input.rowNo * 10_000 });
  const rowId = await findLocationIdByCode(tx, rowCode);
  const rackCode = buildRackCode({ siteCode: site.code, sector, rowNo: input.rowNo, rackNo: input.rackNo });
  const walk = (levelNo: number) =>
    computeWalkSequence({ sectorIndex: 0, rowNo: input.rowNo, rackNo: input.rackNo, levelNo, racksPerRow: input.racksPerRow ?? 99, serpentine: Boolean(input.serpentine) });
  await insertLocationTx(tx, { siteId: site.id, parentId: rowId, code: rackCode, shortCode: `${sector}-${pad(input.rowNo)}-${pad(input.rackNo)}`, kind: "RACK", sector, rowNo: input.rowNo, rackNo: input.rackNo, walkSequence: walk(0) });
  const rackId = await findLocationIdByCode(tx, rackCode);
  const code = buildLevelCode({ siteCode: site.code, sector, rowNo: input.rowNo, rackNo: input.rackNo, levelNo: input.levelNo });
  const id = await insertLocationTx(tx, {
    siteId: site.id,
    parentId: rackId,
    code,
    shortCode: buildLevelShortCode({ sector, rowNo: input.rowNo, rackNo: input.rackNo, levelNo: input.levelNo }),
    kind: "LEVEL",
    sector,
    rowNo: input.rowNo,
    rackNo: input.rackNo,
    levelNo: input.levelNo,
    capacity: input.capacity,
    sizeProfile: normalizeLevelProfile(input.sizeProfile),
    walkSequence: walk(input.levelNo),
  });
  return { code, created: Boolean(id) };
}

export async function createLevel(db: WarehouseDb, input: Parameters<typeof createLevelTx>[1]): Promise<{ code: string; created: boolean }> {
  assertWritesEnabled();
  return withTx(db, (tx) => createLevelTx(tx, input));
}

const SPECIAL_PREFIX: Partial<Record<LocationKind, string>> = {
  STORAGE: "STO",
  RECEIVING: "REC",
  CART: "CART",
  PACKING: "PACK",
  RETURNS: "RET",
  QUARANTINE: "QUA",
};

/** Create a non-rack position: storage zone, receiving zone, cart, packing table, returns bin, quarantine. */
export async function createSpecialLocation(
  db: WarehouseDb,
  input: { siteId: string; kind: LocationKind; number?: number; capacity?: number | null; label?: string }
): Promise<LocationSummary> {
  assertWritesEnabled();
  const prefix = SPECIAL_PREFIX[input.kind];
  if (!prefix) throw invalid("Type attendu : STORAGE, RECEIVING, CART, PACKING, RETURNS ou QUARANTINE.");
  if (input.capacity !== undefined && input.capacity !== null && (!Number.isInteger(input.capacity) || input.capacity < 0)) {
    throw invalid("Capacité : entier positif ou vide.");
  }
  const id = await withTx(db, async (tx) => {
    const site = await getSite(tx, input.siteId);
    let number = input.number;
    if (number === undefined) {
      const rows = await tx.$queryRaw<{ n: number }[]>(Prisma.sql`
        SELECT count(*)::int AS n FROM "WarehouseLocation" WHERE "siteId" = ${site.id} AND "kind" = ${input.kind}`);
      number = rows[0].n + 1;
    }
    if (!Number.isInteger(number) || number < 1 || number > 999) throw invalid("Numéro attendu entre 1 et 999.");
    const code = `${site.code}-${prefix}-${String(number).padStart(2, "0")}`;
    const shortCode = input.label?.trim() || `${prefix}-${String(number).padStart(2, "0")}`;
    await assertShortCodeFree(tx, site.id, shortCode, "");
    const created = await insertLocationTx(tx, {
      siteId: site.id,
      parentId: null,
      code,
      shortCode,
      kind: input.kind,
      capacity: input.capacity ?? null,
      // Temporary positions come first in any walk.
      walkSequence: 0,
    });
    if (!created) throw conflict("CONFLICT", `Le code ${code} existe déjà (y compris comme ancien code).`);
    return created;
  });
  return getLocation(db, id);
}

export async function updateLocation(
  db: WarehouseDb,
  locationId: string,
  patch: { capacity?: number | null; sizeProfile?: string; walkSequence?: number; shortCode?: string }
): Promise<LocationSummary> {
  assertWritesEnabled();
  if (patch.capacity !== undefined && patch.capacity !== null && (!Number.isInteger(patch.capacity) || patch.capacity < 0)) {
    throw invalid("Capacité : entier positif ou vide.");
  }
  const current = await getLocation(db, locationId);
  if (patch.shortCode?.trim() && patch.shortCode.trim() !== current.shortCode) await assertShortCodeFree(db, current.siteId, patch.shortCode.trim(), locationId);
  const sizeProfile = patch.sizeProfile?.trim() ? normalizeLevelProfile(patch.sizeProfile) : current.sizeProfile;
  await withTx(db, async (tx) => {
    await tx.$executeRaw(Prisma.sql`
      UPDATE "WarehouseLocation" SET
        "capacity" = ${patch.capacity === undefined ? current.storedCapacity : patch.capacity},
        "capacityConfirmed" = ${patch.capacity === undefined ? current.capacityConfirmed : patch.capacity !== null},
        "sizeProfile" = ${sizeProfile},
        "walkSequence" = ${patch.walkSequence ?? current.walkSequence},
        "shortCode" = ${patch.shortCode?.trim() || current.shortCode},
        "updatedAt" = now()
      WHERE "id" = ${locationId}`);
    // W-53: the format is a label, not a filter, so changing it releases nothing.
  });
  return getLocation(db, locationId);
}

/** Set the box-format hint of several levels at once (bulk action of the Emplacements list). All-or-nothing. W-53: a hint only, it releases no reserved place. */
export async function setLevelsProfile(db: WarehouseDb, input: { ids: string[]; sizeProfile: string }): Promise<{ updated: number; releasedReservations: number }> {
  assertWritesEnabled();
  const ids = [...new Set((input.ids ?? []).map(String))];
  if (ids.length === 0) throw invalid("Aucun niveau choisi.");
  if (ids.length > 500) throw invalid("500 niveaux au plus par action.");
  const profile = normalizeLevelProfile(input.sizeProfile);
  return withTx(db, async (tx) => {
    const n = await tx.$executeRaw(Prisma.sql`
      UPDATE "WarehouseLocation" SET "sizeProfile" = ${profile}, "updatedAt" = now()
      WHERE "id" IN (${Prisma.join(ids)}) AND "kind" = 'LEVEL' AND "status" <> 'RETIRED'`);
    return { updated: Number(n), releasedReservations: 0 };
  });
}

/** W-54: dedicate levels to a product family. Pairs already there stay; reservations that no longer fit go back to the queue. */
export async function setLevelsFamily(db: WarehouseDb, input: { ids: string[]; productFamily: string }): Promise<{ updated: number; releasedReservations: number }> {
  assertWritesEnabled();
  const ids = [...new Set((input.ids ?? []).map(String))];
  if (ids.length === 0) throw invalid("Aucun niveau choisi.");
  if (ids.length > 500) throw invalid("500 niveaux au plus par action.");
  const family = normalizeFamily(input.productFamily);
  return withTx(db, async (tx) => {
    const rows = await tx.$queryRaw<{ siteId: string }[]>(Prisma.sql`
      UPDATE "WarehouseLocation" SET "productFamily" = ${family}, "updatedAt" = now()
      WHERE "id" IN (${Prisma.join(ids)}) AND "kind" = 'LEVEL' AND "status" <> 'RETIRED' RETURNING "siteId"`);
    let released = 0;
    for (const siteId of new Set(rows.map((r) => r.siteId))) released += await releaseWrongFamilyReservationsTx(tx, siteId);
    return { updated: rows.length, releasedReservations: released };
  });
}

/** Set the capacity of several levels at once (a rack, a row). All-or-nothing, same rule as one level. */
export async function setLevelsCapacity(db: WarehouseDb, input: { ids: string[]; capacity: number | null }): Promise<{ updated: number }> {
  assertWritesEnabled();
  const ids = [...new Set((input.ids ?? []).map(String))];
  if (ids.length === 0) throw invalid("Aucun niveau choisi.");
  if (ids.length > 500) throw invalid("500 niveaux au plus par action.");
  if (input.capacity !== null && (!Number.isInteger(input.capacity) || input.capacity < 0 || input.capacity > 10_000)) throw invalid("Capacité : entier positif ou vide.");
  return withTx(db, async (tx) => {
    const n = await tx.$executeRaw(Prisma.sql`
      UPDATE "WarehouseLocation" SET "capacity" = ${input.capacity}, "capacityConfirmed" = ${input.capacity !== null}, "updatedAt" = now()
      WHERE "id" IN (${Prisma.join(ids)}) AND "holdsUnits" = true AND "status" <> 'RETIRED'`);
    return { updated: Number(n) };
  });
}

/**
 * Rename a level. The old scannable code stays as an alias of the same location forever
 * (never reused for another destination); pair QR codes are unaffected.
 */
export async function renameLocation(
  db: WarehouseDb,
  locationId: string,
  input: { newCode: string; newShortCode?: string }
): Promise<LocationSummary> {
  assertWritesEnabled();
  const newCode = String(input.newCode ?? "").trim().toUpperCase();
  if (!isLocationCode(newCode)) throw invalid("Code d'emplacement invalide (ex. CH01-A-R01-T03-N02).");
  await withTx(db, async (tx) => {
    const current = await getLocation(tx, locationId);
    if (!newCode.startsWith(`${current.siteCode}-`)) {
      throw invalid(`Le code doit commencer par le site ${current.siteCode}.`);
    }
    const newShort = input.newShortCode?.trim();
    if (newShort && newShort !== current.shortCode) await assertShortCodeFree(tx, current.siteId, newShort, locationId);
    if (newCode === current.code && !newShort) return;
    const existing = await tx.$queryRaw<{ locationId: string }[]>(Prisma.sql`
      SELECT "locationId" FROM "WarehouseLocationCode" WHERE "code" = ${newCode}`);
    if (existing[0] && existing[0].locationId !== locationId) {
      throw conflict("CONFLICT", `Le code ${newCode} désigne déjà (ou a désigné) un autre emplacement.`);
    }
    await tx.$executeRaw(Prisma.sql`
      UPDATE "WarehouseLocationCode" SET "isPrimary" = false WHERE "locationId" = ${locationId} AND "isPrimary" = true`);
    if (existing[0]) {
      await tx.$executeRaw(Prisma.sql`
        UPDATE "WarehouseLocationCode" SET "isPrimary" = true WHERE "code" = ${newCode}`);
    } else {
      await tx.$executeRaw(Prisma.sql`
        INSERT INTO "WarehouseLocationCode" ("code", "locationId", "isPrimary") VALUES (${newCode}, ${locationId}, true)`);
    }
    await tx.$executeRaw(Prisma.sql`
      UPDATE "WarehouseLocation" SET "code" = ${newCode},
        "shortCode" = ${input.newShortCode?.trim() || current.shortCode}, "updatedAt" = now()
      WHERE "id" = ${locationId}`);
  });
  return getLocation(db, locationId);
}

/** Capacity reservations that targeted these locations go back to the putaway queue, to be proposed again. */
async function releaseReservationsTx(tx: WarehouseTx, locationIds: string[]): Promise<number> {
  if (locationIds.length === 0) return 0;
  const tasks = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
    UPDATE "WarehousePutawayTask"
    SET "status" = 'PENDING', "proposedLocationId" = NULL, "reservedAt" = NULL, "reservationExpiresAt" = NULL,
        "holdReason" = 'DESTINATION_BLOCKED', "updatedAt" = now()
    WHERE "proposedLocationId" IN (${Prisma.join(locationIds)}) AND "status" = 'RESERVED'
    RETURNING "id"`);
  return tasks.length;
}

/**
 * ACTIVE ⇄ BLOCKED (maintenance, reported full) or RETIRED (obsolete level, history kept).
 * Blocking releases the capacity reservations that targeted the location: their tasks go back
 * to PENDING and will be re-proposed; boxes already there stay where they are.
 */
export async function setLocationStatus(
  db: WarehouseDb,
  locationId: string,
  input: { status: LocationStatus; reason?: string },
  _ctx?: ActorContext
): Promise<LocationSummary & { releasedReservations: number }> {
  assertWritesEnabled();
  if (!["ACTIVE", "BLOCKED", "RETIRED"].includes(input.status)) throw invalid("Statut invalide.");
  const released = await withTx(db, async (tx) => {
    const rows = await tx.$queryRaw<{ occupiedCount: number; status: string }[]>(Prisma.sql`
      SELECT "occupiedCount", "status" FROM "WarehouseLocation" WHERE "id" = ${locationId} FOR UPDATE`);
    if (!rows[0]) throw notFound("Emplacement");
    if (rows[0].status === "RETIRED" && input.status !== "RETIRED") {
      throw conflict("LOCATION_NOT_USABLE", "Un emplacement retiré ne se réactive pas : créez un nouvel emplacement.");
    }
    if (input.status === "RETIRED" && rows[0].occupiedCount > 0) {
      throw conflict("LOCATION_NOT_USABLE", "Emplacement encore occupé : déplacez les paires avant de le retirer.", {
        occupiedCount: rows[0].occupiedCount,
      });
    }
    const releasedCount = input.status !== "ACTIVE" ? await releaseReservationsTx(tx, [locationId]) : 0;
    await tx.$executeRaw(Prisma.sql`
      UPDATE "WarehouseLocation" SET
        "status" = ${input.status},
        "statusReason" = ${input.status === "ACTIVE" ? null : input.reason?.trim() || null},
        "reservedCount" = CASE WHEN ${input.status} = 'ACTIVE' THEN "reservedCount" ELSE 0 END,
        "retiredAt" = CASE WHEN ${input.status} = 'RETIRED' THEN now() ELSE "retiredAt" END,
        "updatedAt" = now()
      WHERE "id" = ${locationId}`);
    return releasedCount;
  });
  return { ...(await getLocation(db, locationId)), releasedReservations: released };
}

export const MAX_RETIRE_BATCH = 500;

/**
 * Retire several levels at once (a rack, an aisle, a mistaken generation). Same rule as retiring one
 * level, applied to all-or-nothing: if a single level still holds pairs or is being counted, nothing
 * is retired and the answer names the culprits. Codes are never deleted or reused (a printed label
 * must keep resolving), so the levels stay readable by the scanner but are no longer proposed.
 */
export async function retireLevels(
  db: WarehouseDb,
  input: { ids: string[]; reason: string },
  _ctx?: ActorContext
): Promise<{ retired: number; alreadyRetired: number; releasedReservations: number }> {
  assertWritesEnabled();
  const ids = [...new Set((input.ids ?? []).map((id) => String(id).trim()).filter(Boolean))].sort();
  const reason = String(input.reason ?? "").trim();
  if (ids.length === 0) throw invalid("Choisissez au moins un niveau.");
  if (ids.length > MAX_RETIRE_BATCH) throw invalid(`${MAX_RETIRE_BATCH} niveaux au maximum par retrait.`);
  if (reason.length < 3) throw invalid("Indiquez le motif du retrait.");
  return withTx(db, async (tx) => {
    // Locked in id order, like every multi-row lock of this module.
    const rows = await tx.$queryRaw<{ id: string; code: string; kind: string; status: string; occupiedCount: number }[]>(Prisma.sql`
      SELECT "id", "code", "kind", "status", "occupiedCount" FROM "WarehouseLocation"
      WHERE "id" IN (${Prisma.join(ids)}) ORDER BY "id" FOR UPDATE`);
    if (rows.length !== ids.length) throw notFound("Emplacement");
    const notLevel = rows.find((r) => r.kind !== "LEVEL");
    if (notLevel) throw invalid(`${notLevel.code} n'est pas un niveau : seuls les niveaux se retirent ici.`);
    const live = rows.filter((r) => r.status !== "RETIRED");
    const occupied = live.filter((r) => r.occupiedCount > 0);
    if (occupied.length > 0) {
      throw conflict(
        "LOCATION_NOT_USABLE",
        `${occupied.length} niveau(x) encore occupé(s) : déplacez les paires avant de retirer (${occupied.slice(0, 5).map((r) => r.code).join(", ")}${occupied.length > 5 ? "…" : ""}). Rien n'a été retiré.`,
        { codes: occupied.map((r) => r.code) }
      );
    }
    const counting = live.length
      ? await tx.$queryRaw<{ code: string }[]>(Prisma.sql`
          SELECT l."code" FROM "WarehouseCountSession" s JOIN "WarehouseLocation" l ON l."id" = s."locationId"
          WHERE s."locationId" IN (${Prisma.join(live.map((r) => r.id))}) AND s."status" = 'OPEN'`)
      : [];
    if (counting.length > 0) {
      throw conflict("LOCATION_NOT_USABLE", `Comptage en cours sur ${counting.map((r) => r.code).join(", ")} : terminez-le avant de retirer. Rien n'a été retiré.`, {
        codes: counting.map((r) => r.code),
      });
    }
    const liveIds = live.map((r) => r.id);
    const released = await releaseReservationsTx(tx, liveIds);
    if (liveIds.length > 0) {
      await tx.$executeRaw(Prisma.sql`
        UPDATE "WarehouseLocation"
        SET "status" = 'RETIRED', "statusReason" = ${reason}, "reservedCount" = 0, "retiredAt" = now(), "updatedAt" = now()
        WHERE "id" IN (${Prisma.join(liveIds)})`);
    }
    return { retired: liveIds.length, alreadyRetired: rows.length - liveIds.length, releasedReservations: released };
  });
}

/**
 * Delete a rack and its levels for good. Refused while anything still refers to them
 * (a pair, a reservation, an open count, a putaway task): those stay in the history.
 */
export async function deleteEmptyRack(
  db: WarehouseDb,
  input: { siteId: string; sector: string; rowNo: number; rackNo: number }
): Promise<{ deleted: number }> {
  assertWritesEnabled();
  const sector = String(input.sector ?? "").trim().toUpperCase();
  const { rowNo, rackNo } = input;
  if (!/^[A-Z0-9]{1,4}$/.test(sector) || !Number.isInteger(rowNo) || !Number.isInteger(rackNo)) {
    throw invalid("Rack introuvable.");
  }
  return withTx(db, async (tx) => {
    const rows = await tx.$queryRaw<{ id: string; code: string; kind: string; occupiedCount: number; reservedCount: number }[]>(Prisma.sql`
      SELECT "id", "code", "kind", "occupiedCount", "reservedCount" FROM "WarehouseLocation"
      WHERE "siteId" = ${input.siteId} AND "sector" = ${sector} AND "rowNo" = ${rowNo} AND "rackNo" = ${rackNo}
      ORDER BY "id" FOR UPDATE`);
    if (rows.length === 0) throw notFound("Rack");
    const busy = rows.filter((r) => r.occupiedCount > 0 || r.reservedCount > 0);
    if (busy.length > 0) {
      throw conflict("LOCATION_NOT_USABLE", `Impossible : ${busy.map((r) => r.code).slice(0, 5).join(", ")} contient encore des paires.`);
    }
    const ids = rows.map((r) => r.id);
    const used = await tx.$queryRaw<{ n: number }[]>(Prisma.sql`
      SELECT count(*)::int AS n FROM (
        SELECT 1 FROM "WarehouseUnit" WHERE "currentLocationId" IN (${Prisma.join(ids)})
        UNION ALL SELECT 1 FROM "WarehouseCountSession" WHERE "locationId" IN (${Prisma.join(ids)})
        UNION ALL SELECT 1 FROM "WarehousePutawayTask" WHERE "fromLocationId" IN (${Prisma.join(ids)}) OR "proposedLocationId" IN (${Prisma.join(ids)})
      ) u`);
    if (used[0].n > 0) throw conflict("LOCATION_NOT_USABLE", "Impossible : ce rack a déjà servi (paires, comptage ou rangement).");
    // Issued location codes are normally permanent; an unused rack never had a label stuck on a box.
    await tx.$executeRaw(Prisma.sql`ALTER TABLE "WarehouseLocationCode" DISABLE TRIGGER USER`);
    try {
      await tx.$executeRaw(Prisma.sql`DELETE FROM "WarehouseLocationCode" WHERE "locationId" IN (${Prisma.join(ids)})`);
      await tx.$executeRaw(Prisma.sql`DELETE FROM "WarehouseLocation" WHERE "id" IN (${Prisma.join(ids)})`);
    } finally {
      await tx.$executeRaw(Prisma.sql`ALTER TABLE "WarehouseLocationCode" ENABLE TRIGGER USER`);
    }
    for (const kind of ["ROW", "SECTOR"] as const) {
      const parents = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
        SELECT p."id" FROM "WarehouseLocation" p
        WHERE p."siteId" = ${input.siteId} AND p."sector" = ${sector} AND p."kind" = ${kind}
          AND NOT EXISTS (SELECT 1 FROM "WarehouseLocation" c WHERE c."parentId" = p."id")`);
      for (const p of parents) {
        await tx.$executeRaw(Prisma.sql`ALTER TABLE "WarehouseLocationCode" DISABLE TRIGGER USER`);
        try {
          await tx.$executeRaw(Prisma.sql`DELETE FROM "WarehouseLocationCode" WHERE "locationId" = ${p.id}`);
          await tx.$executeRaw(Prisma.sql`DELETE FROM "WarehouseLocation" WHERE "id" = ${p.id}`);
        } finally {
          await tx.$executeRaw(Prisma.sql`ALTER TABLE "WarehouseLocationCode" ENABLE TRIGGER USER`);
        }
      }
    }
    return { deleted: ids.length };
  });
}

export type ListLocationsInput = {
  siteId: string;
  kinds?: LocationKind[];
  holdsUnits?: boolean;
  status?: LocationStatus;
  /** Leave out retired locations (screens that browse live addresses). Ignored when `status` is given. */
  hideRetired?: boolean;
  sector?: string;
  rowNo?: number;
  rackNo?: number;
  search?: string;
  /** Only locations that still have free capacity. */
  onlyFree?: boolean;
  limit?: number;
  /** Keyset cursor: `<walkSequence>:<code>` of the last row. */
  cursor?: string | null;
};

/** Paginated list in walk order (server-side filters; never loads a whole site in the browser). */
export async function listLocations(
  conn: WarehouseConn,
  input: ListLocationsInput
): Promise<{ items: LocationSummary[]; nextCursor: string | null }> {
  const limit = Math.min(500, Math.max(1, input.limit ?? 100));
  const where: Prisma.Sql[] = [Prisma.sql`l."siteId" = ${input.siteId}`];
  if (input.kinds?.length) where.push(Prisma.sql`l."kind" IN (${Prisma.join(input.kinds)})`);
  if (input.holdsUnits !== undefined) where.push(Prisma.sql`l."holdsUnits" = ${input.holdsUnits}`);
  if (input.status) where.push(Prisma.sql`l."status" = ${input.status}`);
  else if (input.hideRetired) where.push(Prisma.sql`l."status" <> 'RETIRED'`);
  if (input.sector) where.push(Prisma.sql`l."sector" = ${input.sector.toUpperCase()}`);
  if (input.rowNo !== undefined) where.push(Prisma.sql`l."rowNo" = ${input.rowNo}`);
  if (input.rackNo !== undefined) where.push(Prisma.sql`l."rackNo" = ${input.rackNo}`);
  if (input.search?.trim()) {
    const q = `%${input.search.trim().toUpperCase().replace(/[%_]/g, "")}%`;
    where.push(Prisma.sql`(l."code" LIKE ${q} OR upper(l."shortCode") LIKE ${q})`);
  }
  if (input.onlyFree) {
    where.push(Prisma.sql`(${levelCapacitySql("l")} IS NULL OR l."occupiedCount" + l."reservedCount" < ${levelCapacitySql("l")}) AND l."manuallyFull" = false`);
  }
  if (input.cursor) {
    const idx = input.cursor.indexOf(":");
    const seq = Number.parseInt(input.cursor.slice(0, idx), 10);
    const code = input.cursor.slice(idx + 1);
    if (Number.isFinite(seq) && code) where.push(Prisma.sql`(l."walkSequence", l."code") > (${seq}, ${code})`);
  }
  const rows = await conn.$queryRaw<LocationDbRow[]>(Prisma.sql`
    SELECT ${LOCATION_COLUMNS}
    FROM "WarehouseLocation" l JOIN "WarehouseSite" s ON s."id" = l."siteId"
    WHERE ${Prisma.join(where, " AND ")}
    ORDER BY l."walkSequence", l."code"
    LIMIT ${limit + 1}`);
  const page = rows.slice(0, limit).map(toLocationSummary);
  const last = page[page.length - 1];
  return { items: page, nextCursor: rows.length > limit && last ? `${last.walkSequence}:${last.code}` : null };
}

export type SiteStructure = {
  site: SiteRow;
  totals: { levels: number; capacity: number; occupied: number; reserved: number; blocked: number };
  sectors: {
    sector: string;
    rows: { rowNo: number; racks: number; levels: number; capacity: number; occupied: number; reserved: number; blocked: number }[];
  }[];
  special: LocationSummary[];
};

/** Site hierarchy with occupancy rates — aggregated in SQL (one row per aisle, not per level). */
export async function getSiteStructure(conn: WarehouseConn, siteId: string): Promise<SiteStructure> {
  const site = await getSite(conn, siteId);
  const rows = await conn.$queryRaw<
    { sector: string; rowNo: number; racks: number; levels: number; capacity: number; occupied: number; reserved: number; blocked: number }[]
  >(Prisma.sql`
    SELECT "sector", "rowNo",
      count(DISTINCT "rackNo")::int AS "racks", count(*)::int AS "levels",
      coalesce(sum("capacity"), 0)::int AS "capacity", sum("occupiedCount")::int AS "occupied",
      sum("reservedCount")::int AS "reserved", count(*) FILTER (WHERE "status" = 'BLOCKED')::int AS "blocked"
    FROM "WarehouseLocation"
    WHERE "siteId" = ${site.id} AND "kind" = 'LEVEL' AND "status" <> 'RETIRED'
    GROUP BY "sector", "rowNo" ORDER BY "sector", "rowNo"`);
  const special = await conn.$queryRaw<LocationDbRow[]>(Prisma.sql`
    SELECT ${LOCATION_COLUMNS} FROM "WarehouseLocation" l JOIN "WarehouseSite" s ON s."id" = l."siteId"
    WHERE l."siteId" = ${site.id} AND l."holdsUnits" = true AND l."kind" <> 'LEVEL' AND l."status" <> 'RETIRED'
    ORDER BY l."kind", l."code"`);
  const sectors = new Map<string, SiteStructure["sectors"][number]>();
  const totals = { levels: 0, capacity: 0, occupied: 0, reserved: 0, blocked: 0 };
  for (const r of rows) {
    if (!sectors.has(r.sector)) sectors.set(r.sector, { sector: r.sector, rows: [] });
    sectors.get(r.sector)!.rows.push({
      rowNo: r.rowNo,
      racks: r.racks,
      levels: r.levels,
      capacity: r.capacity,
      occupied: r.occupied,
      reserved: r.reserved,
      blocked: r.blocked,
    });
    totals.levels += r.levels;
    totals.capacity += r.capacity;
    totals.occupied += r.occupied;
    totals.reserved += r.reserved;
    totals.blocked += r.blocked;
  }
  return { site, totals, sectors: [...sectors.values()], special: special.map(toLocationSummary) };
}

/**
 * Apply occupancy deltas. Rows are locked in id order so two concurrent moves that touch the
 * same pair of locations in opposite directions cannot deadlock.
 */
export async function adjustOccupancyTx(tx: WarehouseTx, deltas: { locationId: string | null; delta: number }[]): Promise<void> {
  const merged = new Map<string, number>();
  for (const d of deltas) {
    if (!d.locationId || d.delta === 0) continue;
    merged.set(d.locationId, (merged.get(d.locationId) ?? 0) + d.delta);
  }
  for (const [locationId, delta] of [...merged.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (delta === 0) continue;
    await tx.$executeRaw(Prisma.sql`
      UPDATE "WarehouseLocation" SET "occupiedCount" = "occupiedCount" + ${delta}, "updatedAt" = now()
      WHERE "id" = ${locationId}`);
  }
}

export type CounterDrift = {
  locationId: string;
  code: string;
  occupiedCount: number;
  actualOccupied: number;
  reservedCount: number;
  actualReserved: number;
};

/**
 * C42: compare the denormalized counters with the source of truth (what takes a place at the address, RESERVED tasks).
 * A place is taken by a pair, or by a box in service standing there (one place, whatever it holds); a piece in its
 * box takes none, a piece of a box standing elsewhere counts like a pair. `fix` rewrites the counters from the
 * truth — identities are never touched.
 */
export async function reconcileLocationCounters(
  db: WarehouseDb,
  input: { siteId: string; fix?: boolean }
): Promise<{ checked: number; drifts: CounterDrift[]; fixed: number }> {
  if (input.fix) assertWritesEnabled();
  return withTx(
    db,
    async (tx) => {
      const drifts = await tx.$queryRaw<CounterDrift[]>(Prisma.sql`
        SELECT l."id" AS "locationId", l."code", l."occupiedCount", coalesce(u.n, 0)::int AS "actualOccupied",
               l."reservedCount", coalesce(t.n, 0)::int AS "actualReserved"
        FROM "WarehouseLocation" l
        LEFT JOIN (SELECT id, sum(n) AS n FROM (
                     SELECT wu."currentLocationId" AS id, count(*) AS n FROM "WarehouseUnit" wu
                     LEFT JOIN "WarehouseCase" wc ON wc."id" = wu."caseId" AND wc."status" = 'ACTIVE'
                     WHERE wu."presence" = 'PRESENT' AND wu."currentSiteId" = ${input.siteId}
                       AND wu."currentLocationId" IS DISTINCT FROM wc."locationId"
                     GROUP BY 1
                     UNION ALL
                     SELECT wc."locationId" AS id, count(*) AS n FROM "WarehouseCase" wc
                     WHERE wc."status" = 'ACTIVE' AND wc."locationId" IS NOT NULL AND wc."siteId" = ${input.siteId}
                     GROUP BY 1) places GROUP BY id) u ON u.id = l."id"
        LEFT JOIN (SELECT "proposedLocationId" AS id, count(*) AS n FROM "WarehousePutawayTask"
                   WHERE "status" = 'RESERVED' AND "siteId" = ${input.siteId} GROUP BY 1) t ON t.id = l."id"
        WHERE l."siteId" = ${input.siteId} AND l."holdsUnits" = true
          AND (l."occupiedCount" <> coalesce(u.n, 0) OR l."reservedCount" <> coalesce(t.n, 0))
        ORDER BY l."code"`);
      const checked = await tx.$queryRaw<{ n: number }[]>(Prisma.sql`
        SELECT count(*)::int AS n FROM "WarehouseLocation" WHERE "siteId" = ${input.siteId} AND "holdsUnits" = true`);
      let fixed = 0;
      if (input.fix) {
        for (const d of drifts) {
          await tx.$executeRaw(Prisma.sql`
            UPDATE "WarehouseLocation" SET "occupiedCount" = ${d.actualOccupied}, "reservedCount" = ${d.actualReserved},
              "updatedAt" = now() WHERE "id" = ${d.locationId}`);
          fixed += 1;
        }
      }
      return { checked: checked[0].n, drifts, fixed };
    },
    { timeoutMs: 120_000 }
  );
}

export function assertLocationUsable(
  loc: Pick<LocationSummary, "holdsUnits" | "status" | "code">,
  siteId?: string,
  locSiteId?: string
): void {
  if (!loc.holdsUnits) {
    throw new WarehouseError("LOCATION_NOT_USABLE", `${loc.code} est un repère de structure, pas un emplacement de paires.`, 409);
  }
  if (loc.status === "RETIRED") {
    throw new WarehouseError("LOCATION_NOT_USABLE", `${loc.code} est retiré.`, 409);
  }
  if (siteId && locSiteId && siteId !== locSiteId) {
    throw new WarehouseError("SITE_MISMATCH", `${loc.code} appartient à un autre site.`, 409);
  }
}
