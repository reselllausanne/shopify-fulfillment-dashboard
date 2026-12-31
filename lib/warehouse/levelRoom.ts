import { Prisma } from "@prisma/client";

/**
 * How many pairs a level is taken to hold (rule of 2026-12-24).
 *
 * A size a person gave is kept as is: a capacity typed by hand, or « Plein » / « Pas de place ici »
 * (the level holds what it holds now). Those set "capacityConfirmed".
 *
 * A shoe level whose number only came from counts (or where someone pressed « Libérer ») is taken
 * as big as the biggest shoe level of its row: same shelving, and that size was really seen there.
 * In a row where no level has a size yet, the usual shoe level of the site (median). A count of 6 pairs
 * therefore never caps a shelf at 6. « Pas de place ici » corrects it on the spot (and confirms it).
 *
 * A level that never got any number (a new rack, 2026-12-30) is not guessed at all: it is filled until a
 * person says « Plein ». That gives its real size, and from then on each pair out opens exactly one place.
 *
 * Crocs levels (bags, not boxes) follow the same rule among themselves: a bag shelf says nothing of a box shelf.
 * Other families (pulls, Pokémon, games, boxes) keep their stored capacity: their shelves are marked by hand.
 * NULL means no limit known: the level is open until a person says « Plein » (hasRoomSql).
 *
 * `alias` is the SQL alias of the "WarehouseLocation" row in the calling query (a fixed literal).
 */
export function levelCapacitySql(alias: string): Prisma.Sql {
  if (!/^[a-z_][a-z0-9_]*$/i.test(alias)) throw new Error(`levelCapacitySql: bad alias ${alias}`);
  const l = Prisma.raw(alias);
  const sameLevels = Prisma.sql`p."siteId" = ${l}."siteId" AND p."kind" = 'LEVEL' AND p."productFamily" = ${l}."productFamily" AND p."status" <> 'RETIRED'`;
  return Prisma.sql`(CASE
    WHEN ${l}."kind" = 'LEVEL' AND ${l}."productFamily" IN ('SHOES', 'CROCS') AND NOT ${l}."capacityConfirmed" AND ${l}."capacity" IS NOT NULL THEN
      NULLIF(GREATEST(
        COALESCE(${l}."capacity", 0),
        COALESCE(
          (SELECT max(p."capacity") FROM "WarehouseLocation" p
            WHERE ${sameLevels} AND p."sector" IS NOT DISTINCT FROM ${l}."sector" AND p."rowNo" IS NOT DISTINCT FROM ${l}."rowNo"),
          (SELECT percentile_disc(0.5) WITHIN GROUP (ORDER BY p."capacity") FROM "WarehouseLocation" p
            WHERE ${sameLevels} AND p."capacity" > 0),
          0)
      ), 0)
    ELSE ${l}."capacity" END)`;
}

/**
 * The level takes one more pair. A level without any size (nobody typed one, nothing counted: a new rack of any
 * type) is open until a person says « Plein »: the same reading as the locations list and as a pair put there by hand.
 */
export function hasRoomSql(alias: string): Prisma.Sql {
  const cap = levelCapacitySql(alias);
  const l = Prisma.raw(alias);
  return Prisma.sql`(${cap} IS NULL OR ${l}."occupiedCount" + ${l}."reservedCount" < ${cap})`;
}

/**
 * A place known for sure: a pair left a level whose size is stored (sold, moved) and nothing took
 * its place yet. Filled before the room a level is only estimated to have.
 */
export function knownHoleSql(alias: string): Prisma.Sql {
  if (!/^[a-z_][a-z0-9_]*$/i.test(alias)) throw new Error(`knownHoleSql: bad alias ${alias}`);
  const l = Prisma.raw(alias);
  return Prisma.sql`(${l}."capacity" IS NOT NULL AND ${l}."occupiedCount" + ${l}."reservedCount" < ${l}."capacity")`;
}
