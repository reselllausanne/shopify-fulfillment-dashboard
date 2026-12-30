import { dedicatedFamilies, effectiveFamily } from "./familyFilter";
import { familyLabel, levelFamiliesFor, type FamilyFacts } from "./productFamily";
import { levelCapacitySql } from "./levelRoom";
import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import {
  BOX_PROFILES,
  DEFAULT_BOX_RULES,
  LEGACY_DEFAULT_RULES,
  boxProfileLabel,
  describeRule,
  hasCriteria,
  isBoxProfile,
  parseProfile,
  resolveBoxProfile,
  type BoxItemFacts,
  type BoxProfile,
  type BoxProfileResolution,
  type BoxRuleDef,
} from "./boxProfiles";
import { withTx, type WarehouseConn, type WarehouseDb, type WarehouseTx } from "./db";
import { invalid, notFound } from "./errors";
import { assertWritesEnabled } from "./operations";

/**
 * W-50 — the rule table (`WarehouseBoxRule`) and everything that reads it: the format proposed at
 * reception, the « re-apply » of a changed table to boxes still waiting, and the per-format count of
 * boxes that no level can take (the « no hidden backlog » figure of the overview and the putaway screen).
 */

export type BoxRuleRow = BoxRuleDef & {
  siteId: string | null;
  label: string | null;
  brandContains: string | null;
  nameContains: string | null;
  sizeEuMin: number | null;
  sizeEuMax: number | null;
  sizeTokens: string | null;
  profile: BoxProfile;
  active: boolean;
  seedKey: string | null;
  /** Generated description of the criteria (always shown next to the label). */
  summary: string;
  createdAt: string;
  updatedAt: string;
};

type RuleDb = {
  id: string;
  siteId: string | null;
  priority: number;
  label: string | null;
  brandContains: string | null;
  nameContains: string | null;
  sizeEuMin: Prisma.Decimal | null;
  sizeEuMax: Prisma.Decimal | null;
  sizeTokens: string | null;
  profile: string;
  active: boolean;
  seedKey: string | null;
  createdAt: Date;
  updatedAt: Date;
};

const num = (d: Prisma.Decimal | number | string | null): number | null => (d === null || d === undefined ? null : Number(d));

function toRow(r: RuleDb): BoxRuleRow {
  const base = {
    id: r.id,
    siteId: r.siteId,
    priority: r.priority,
    label: r.label,
    brandContains: r.brandContains,
    nameContains: r.nameContains,
    sizeEuMin: num(r.sizeEuMin),
    sizeEuMax: num(r.sizeEuMax),
    sizeTokens: r.sizeTokens,
    profile: r.profile as BoxProfile,
    active: r.active,
    seedKey: r.seedKey,
  };
  return { ...base, summary: describeRule(base), createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString() };
}

const RULE_COLUMNS = Prisma.sql`"id", "siteId", "priority", "label", "brandContains", "nameContains", "sizeEuMin", "sizeEuMax", "sizeTokens", "profile", "active", "seedKey", "createdAt", "updatedAt"`;

/** All rules (admin screen): global ones and, when a site is given, that site's own. Lowest priority first. */
export async function listBoxRules(conn: WarehouseConn, input: { siteId?: string | null } = {}): Promise<BoxRuleRow[]> {
  const rows = await conn.$queryRaw<RuleDb[]>(Prisma.sql`
    SELECT ${RULE_COLUMNS} FROM "WarehouseBoxRule"
    ${input.siteId ? Prisma.sql`WHERE "siteId" IS NULL OR "siteId" = ${input.siteId}` : Prisma.empty}
    ORDER BY "priority", ("siteId" IS NULL), "createdAt", "id"`);
  return rows.map(toRow);
}

async function loadActiveRules(conn: WarehouseConn, siteId: string | null): Promise<BoxRuleDef[]> {
  const rows = await conn.$queryRaw<RuleDb[]>(Prisma.sql`
    SELECT ${RULE_COLUMNS} FROM "WarehouseBoxRule"
    WHERE "active" = true AND ("siteId" IS NULL ${siteId ? Prisma.sql`OR "siteId" = ${siteId}` : Prisma.empty})`);
  return rows.map(toRow);
}

export type RuleInput = {
  siteId?: string | null;
  priority?: number;
  label?: string | null;
  brandContains?: string | null;
  nameContains?: string | null;
  sizeEuMin?: number | null;
  sizeEuMax?: number | null;
  sizeTokens?: string | null;
  profile?: string;
  active?: boolean;
};

const text = (v: string | null | undefined, what: string, max = 80): string | null => {
  const t = String(v ?? "").trim();
  if (!t) return null;
  if (t.length > max) throw invalid(`${what} : ${max} caractères au plus.`);
  return t;
};

function checkSize(v: number | null | undefined, what: string): number | null {
  if (v === null || v === undefined) return null;
  if (!Number.isFinite(v) || v < 15 || v > 60) throw invalid(`${what} : pointure EU entre 15 et 60.`);
  return Math.round(v * 10) / 10;
}

type Cleaned = Omit<RuleDef, "id">;
type RuleDef = Required<Omit<RuleInput, "siteId">> & { id: string; siteId: string | null };

function clean(input: RuleInput, base: BoxRuleRow | null): Cleaned {
  const pick = <K extends keyof RuleInput>(k: K, fallback: RuleInput[K]) => (input[k] === undefined ? fallback : input[k]);
  const profile = parseProfile(String(pick("profile", base?.profile) ?? ""), false);
  if (!profile || !isBoxProfile(profile)) throw invalid(`Format : ${BOX_PROFILES.map(boxProfileLabel).join(", ")}.`);
  const tokens = text(pick("sizeTokens", base?.sizeTokens) as string | null, "Marques de pointure", 60);
  if (tokens && !/^[A-Za-z0-9, ]+$/.test(tokens)) throw invalid("Marques de pointure : lettres et virgules (ex. TD, PS, C).");
  const priority = Number(pick("priority", base?.priority ?? 100));
  if (!Number.isInteger(priority) || priority < 1 || priority > 9999) throw invalid("Priorité : entier de 1 à 9999 (le plus petit passe en premier).");
  const out = {
    siteId: (pick("siteId", base?.siteId ?? null) as string | null) || null,
    priority,
    label: text(pick("label", base?.label) as string | null, "Libellé"),
    brandContains: text(pick("brandContains", base?.brandContains) as string | null, "Marque"),
    nameContains: text(pick("nameContains", base?.nameContains) as string | null, "Nom"),
    sizeEuMin: checkSize(pick("sizeEuMin", base?.sizeEuMin) as number | null, "Pointure mini"),
    sizeEuMax: checkSize(pick("sizeEuMax", base?.sizeEuMax) as number | null, "Pointure maxi"),
    sizeTokens: tokens,
    profile,
    active: Boolean(pick("active", base?.active ?? true)),
  };
  if (out.sizeEuMin !== null && out.sizeEuMax !== null && out.sizeEuMin > out.sizeEuMax) throw invalid("Pointure mini plus grande que la pointure maxi.");
  if (!hasCriteria(out)) throw invalid("Une règle a besoin d'au moins un critère : marque, nom ou pointure (sinon elle s'appliquerait à tout).");
  return out;
}

export async function createBoxRule(db: WarehouseDb, input: RuleInput): Promise<BoxRuleRow> {
  assertWritesEnabled();
  const c = clean(input, null);
  const id = randomUUID();
  await db.$executeRaw(Prisma.sql`
    INSERT INTO "WarehouseBoxRule" ("id", "siteId", "priority", "label", "brandContains", "nameContains", "sizeEuMin", "sizeEuMax", "sizeTokens", "profile", "active")
    VALUES (${id}, ${c.siteId}, ${c.priority}, ${c.label}, ${c.brandContains}, ${c.nameContains}, ${c.sizeEuMin}, ${c.sizeEuMax}, ${c.sizeTokens}, ${c.profile}, ${c.active})`);
  return getBoxRule(db, id);
}

export async function getBoxRule(conn: WarehouseConn, id: string): Promise<BoxRuleRow> {
  const rows = await conn.$queryRaw<RuleDb[]>(Prisma.sql`SELECT ${RULE_COLUMNS} FROM "WarehouseBoxRule" WHERE "id" = ${id}`);
  if (!rows[0]) throw notFound("Règle de format");
  return toRow(rows[0]);
}

export async function updateBoxRule(db: WarehouseDb, id: string, patch: RuleInput): Promise<BoxRuleRow> {
  assertWritesEnabled();
  const current = await getBoxRule(db, id);
  const c = clean(patch, current);
  await db.$executeRaw(Prisma.sql`
    UPDATE "WarehouseBoxRule" SET "siteId" = ${c.siteId}, "priority" = ${c.priority}, "label" = ${c.label}, "brandContains" = ${c.brandContains},
      "nameContains" = ${c.nameContains}, "sizeEuMin" = ${c.sizeEuMin}, "sizeEuMax" = ${c.sizeEuMax}, "sizeTokens" = ${c.sizeTokens},
      "profile" = ${c.profile}, "active" = ${c.active}, "updatedAt" = now()
    WHERE "id" = ${id}`);
  return getBoxRule(db, id);
}

export async function deleteBoxRule(db: WarehouseDb, id: string): Promise<{ deleted: boolean }> {
  assertWritesEnabled();
  const n = await db.$executeRaw(Prisma.sql`DELETE FROM "WarehouseBoxRule" WHERE "id" = ${id}`);
  return { deleted: Number(n) > 0 };
}

/**
 * Put back the shipped rules that are missing (never touches a rule that is still there, even edited), and rewrite a shipped
 * row that still equals its pre-W-51 version (same label / marks / EU bound / priority / format, no brand or name) to the
 * current shipped one. A row the user edited in any of those fields is left alone. Idempotent.
 */
export async function restoreDefaultBoxRules(db: WarehouseDb): Promise<{ added: number; updated: number }> {
  assertWritesEnabled();
  let added = 0;
  let updated = 0;
  await withTx(db, async (tx) => {
    updated = await upgradeLegacyDefaultRulesTx(tx);
    for (const r of DEFAULT_BOX_RULES) {
      const n = await tx.$executeRaw(Prisma.sql`
        INSERT INTO "WarehouseBoxRule" ("id", "priority", "label", "brandContains", "nameContains", "sizeEuMin", "sizeEuMax", "sizeTokens", "profile", "seedKey")
        VALUES (${randomUUID()}, ${r.priority}, ${r.label ?? null}, ${r.brandContains ?? null}, ${r.nameContains ?? null}, ${r.sizeEuMin ?? null}, ${r.sizeEuMax ?? null},
                ${r.sizeTokens ?? null}, ${r.profile}, ${r.seedKey})
        ON CONFLICT ("seedKey") DO NOTHING`);
      added += Number(n);
    }
  });
  return { added, updated };
}

/** Rewrites the shipped rows that still hold their pre-W-51 values (see {@link restoreDefaultBoxRules}). Returns the number of rows rewritten. */
export async function upgradeLegacyDefaultRulesTx(tx: WarehouseTx): Promise<number> {
  let updated = 0;
  for (const legacy of LEGACY_DEFAULT_RULES) {
    const now = DEFAULT_BOX_RULES.find((d) => d.seedKey === legacy.seedKey);
    if (!now) continue;
    const n = await tx.$executeRaw(Prisma.sql`
      UPDATE "WarehouseBoxRule"
      SET "label" = ${now.label ?? null}, "sizeTokens" = ${now.sizeTokens ?? null}, "sizeEuMax" = ${now.sizeEuMax ?? null}, "updatedAt" = now()
      WHERE "seedKey" = ${legacy.seedKey} AND "label" = ${legacy.label} AND "sizeTokens" IS NOT DISTINCT FROM ${legacy.sizeTokens}
        AND "sizeEuMax" IS NOT DISTINCT FROM ${legacy.sizeEuMax} AND "priority" = ${now.priority} AND "profile" = ${now.profile}
        AND "siteId" IS NULL AND "brandContains" IS NULL AND "nameContains" IS NULL AND "sizeEuMin" IS NULL`);
    updated += Number(n);
  }
  return updated;
}

// ───────────────────────────── Resolution ─────────────────────────────

const ITEM_FACTS = Prisma.sql`"brand", "name", "styleCode", "colorway", "sizeSystem", "sizeLabel", "sizeEu", "sizeUs"`;

export async function getItemFacts(conn: WarehouseConn, itemId: string): Promise<BoxItemFacts> {
  const rows = await conn.$queryRaw<BoxItemFacts[]>(Prisma.sql`SELECT ${ITEM_FACTS} FROM "WarehouseItem" WHERE "id" = ${itemId}`);
  if (!rows[0]) throw notFound("Article");
  return rows[0];
}

/** What the rules say for an item (or the facts of a catalogue candidate not yet in the warehouse). Read only. */
export async function suggestBoxProfile(conn: WarehouseConn, input: { siteId?: string | null; itemId?: string | null; facts?: BoxItemFacts }): Promise<BoxProfileResolution> {
  const facts = input.itemId ? await getItemFacts(conn, input.itemId) : input.facts ?? {};
  return resolveBoxProfile(await loadActiveRules(conn, input.siteId ?? null), facts, input.siteId ?? null);
}

export type ResolvedForUnit = { profile: BoxProfile; source: "RULE" | "DEFAULT" | "MANUAL"; reason: string; ruleId: string | null };

/**
 * Format of a pair being created: what the operator chose, otherwise what the rules say.
 * An explicit value is always honoured (the rules are a proposal, never a lock).
 */
export async function resolveBoxProfileForUnitTx(
  tx: WarehouseTx,
  input: { siteId: string; itemId: string; explicit?: string | null }
): Promise<ResolvedForUnit> {
  const wanted = String(input.explicit ?? "").trim();
  if (wanted && wanted.toUpperCase() !== "AUTO") {
    const p = parseProfile(wanted, false);
    if (!p || !isBoxProfile(p)) throw invalid("Format de boîte : Standard, Grande boîte, Petite boîte ou Autre.");
    return { profile: p, source: "MANUAL", reason: "choisi à la réception", ruleId: null };
  }
  const r = await suggestBoxProfile(tx, { siteId: input.siteId, itemId: input.itemId });
  return { profile: r.profile, source: r.source, reason: r.reason, ruleId: r.ruleId };
}

/**
 * After the rule table changed: re-evaluate the boxes still waiting for putaway whose format came
 * from a rule (never one the operator set by hand). W-53: the format is a label, so the reserved place stays.
 * Returns what changed.
 */
export async function reapplyBoxRules(db: WarehouseDb, input: { siteId: string }): Promise<{ checked: number; changed: number; samples: { unitId: string; from: string; to: string }[] }> {
  assertWritesEnabled();
  const rules = await loadActiveRules(db, input.siteId);
  const waiting = await db.$queryRaw<(BoxItemFacts & { unitId: string; boxProfile: string; taskId: string; status: string; proposedLocationId: string | null })[]>(Prisma.sql`
    SELECT u."id" AS "unitId", u."boxProfile", t."id" AS "taskId", t."status", t."proposedLocationId",
           i."brand", i."name", i."styleCode", i."colorway", i."sizeSystem", i."sizeLabel", i."sizeEu", i."sizeUs"
    FROM "WarehousePutawayTask" t
    JOIN "WarehouseUnit" u ON u."id" = t."unitId"
    JOIN "WarehouseItem" i ON i."id" = u."itemId"
    WHERE t."siteId" = ${input.siteId} AND t."status" IN ('PENDING', 'RESERVED')
      AND u."presence" = 'PRESENT' AND (u."boxProfileSource" IS NULL OR u."boxProfileSource" <> 'MANUAL')
    LIMIT 2000`);
  let changed = 0;
  const samples: { unitId: string; from: string; to: string }[] = [];
  for (const w of waiting) {
    // A pair recorded before the rule table (source NULL) is never rewritten: nobody knows if its format was chosen.
    const r = resolveBoxProfile(rules, w, input.siteId);
    if (r.profile === w.boxProfile) continue;
    await withTx(db, async (tx) => {
      const cur = await tx.$queryRaw<{ boxProfile: string; boxProfileSource: string | null }[]>(Prisma.sql`
        SELECT "boxProfile", "boxProfileSource" FROM "WarehouseUnit" WHERE "id" = ${w.unitId} FOR UPDATE`);
      if (!cur[0] || cur[0].boxProfileSource === "MANUAL" || cur[0].boxProfile === r.profile) return;
      await tx.$executeRaw(Prisma.sql`UPDATE "WarehouseUnit" SET "boxProfile" = ${r.profile}, "boxProfileSource" = ${r.source}, "updatedAt" = now() WHERE "id" = ${w.unitId}`);
    });
    changed += 1;
    if (samples.length < 20) samples.push({ unitId: w.unitId, from: w.boxProfile, to: r.profile });
  }
  return { checked: waiting.length, changed, samples };
}

// ───────────────────────────── « No hidden backlog » ─────────────────────────────

export type FormatBacklogRow = {
  profile: BoxProfile;
  label: string;
  /** Boxes waiting for a place of this format (PENDING task: no place proposed yet). */
  waiting: number;
  /** Boxes of this format that already hold a reserved place. */
  placed: number;
  /** Levels (active, not full by hand, not retired) that take this format, whether or not they have room. */
  levels: number;
  /** Free places on those levels (capacity − occupied − reserved). */
  freePlaces: number;
  /** Waiting boxes with NO compatible place left: `max(0, waiting − freePlaces)`. This is the counter. */
  noRoom: number;
  /** Free places on levels of ANOTHER format, which a box could take after an explicit confirmation. */
  otherFormatFree: number;
  /** One sentence the operator can act on (null when nothing is stuck). */
  message: string | null;
};

export type PutawayBacklog = {
  rows: FormatBacklogRow[];
  /** Sum of `noRoom` over formats. */
  noRoomTotal: number;
};

/**
 * Pure: build the message of one format (kept next to its figures so the screens never reword it).
 * W-53: the format never blocks. W-54: the product family does, so the full family is named.
 */
export function backlogMessage(row: Pick<FormatBacklogRow, "profile" | "noRoom" | "levels" | "otherFormatFree"> & { fullFamilies?: string[] }): string | null {
  if (row.noRoom <= 0) return null;
  const name = boxProfileLabel(row.profile);
  const boxes = `${row.noRoom} boîte${row.noRoom > 1 ? "s" : ""} « ${name} » en attente`;
  const where = row.fullFamilies?.length ? ` dans les racks ${row.fullFamilies.map((f) => `« ${familyLabel(f)} »`).join(" et ")}` : " sur le site";
  return `Plus aucune place libre${where} : ${boxes} — libérez un niveau (vente, « Libérer ») ou ${row.fullFamilies?.length ? "ajoutez un rack de ce type" : "créez une zone"}. Un niveau qui paraît plein se marque « Plein » à la main.`;
}

/**
 * Per format: how many boxes wait for a place and how many places exist. Live SQL on the current state,
 * so the figure clears itself as soon as a place is freed (a sale, a manual « Libérer », a new level).
 * Only boxes that can actually be put away are counted (present, not in quarantine).
 * W-54: a box only counts the free places of its product family.
 */
export async function getPutawayBacklog(conn: WarehouseConn, siteId: string): Promise<PutawayBacklog> {
  const [tasks, levels, dedicated] = await Promise.all([
    conn.$queryRaw<(FamilyFacts & { profile: string; pending: number; reserved: number })[]>(Prisma.sql`
      SELECT u."boxProfile" AS "profile", i."productFamily" AS "override", i."brand", i."name", i."sizeLabel", i."sizeEu",
             count(*) FILTER (WHERE t."status" = 'PENDING')::int AS "pending",
             count(*) FILTER (WHERE t."status" = 'RESERVED')::int AS "reserved"
      FROM "WarehousePutawayTask" t JOIN "WarehouseUnit" u ON u."id" = t."unitId" JOIN "WarehouseItem" i ON i."id" = u."itemId"
      WHERE t."siteId" = ${siteId} AND t."status" IN ('PENDING', 'RESERVED') AND u."presence" = 'PRESENT' AND u."qcState" <> 'QUARANTINE'
      GROUP BY u."boxProfile", i."id"`),
    conn.$queryRaw<{ family: string; levels: number; free: number }[]>(Prisma.sql`
      SELECT l."productFamily" AS "family", count(*)::int AS "levels",
             -- The same room putaway reserves on (levelRoom.ts): estimated for an unsized shoe level, open-ended without any size.
             coalesce(sum(CASE WHEN l."manuallyFull" THEN 0 WHEN ${levelCapacitySql("l")} IS NULL THEN 1000
                               ELSE greatest(${levelCapacitySql("l")} - l."occupiedCount" - l."reservedCount", 0) END), 0)::int AS "free"
      FROM "WarehouseLocation" l
      WHERE l."siteId" = ${siteId} AND l."kind" = 'LEVEL' AND l."holdsUnits" = true AND l."status" = 'ACTIVE'
      GROUP BY l."productFamily"`),
    dedicatedFamilies(conn, siteId),
  ]);
  const levelsCount = levels.reduce((n, l) => n + l.levels, 0);
  const freePlaces = levels.reduce((n, l) => n + l.free, 0);
  const left = new Map(levels.map((l) => [l.family, l.free]));
  const byProfile = new Map<BoxProfile, { waiting: number; placed: number; noRoom: number; full: Set<string> }>();
  for (const t of tasks) {
    if (!isBoxProfile(t.profile) || t.pending + t.reserved === 0) continue;
    const family = effectiveFamily(t, dedicated);
    let placeable = 0;
    for (const level of levelFamiliesFor(family)) {
      const taken = Math.min(left.get(level) ?? 0, t.pending - placeable);
      left.set(level, (left.get(level) ?? 0) - taken);
      placeable += taken;
    }
    const acc = byProfile.get(t.profile) ?? { waiting: 0, placed: 0, noRoom: 0, full: new Set<string>() };
    acc.waiting += t.pending;
    acc.placed += t.reserved;
    acc.noRoom += t.pending - placeable;
    if (t.pending > placeable && dedicated.size > 1) acc.full.add(family);
    byProfile.set(t.profile, acc);
  }
  const rows: FormatBacklogRow[] = [...byProfile].map(([profile, acc]) => {
    const row: FormatBacklogRow = {
      profile,
      label: boxProfileLabel(profile),
      waiting: acc.waiting,
      placed: acc.placed,
      levels: levelsCount,
      freePlaces,
      noRoom: acc.noRoom,
      otherFormatFree: 0,
      message: null,
    };
    row.message = backlogMessage({ ...row, fullFamilies: [...acc.full] });
    return row;
  });
  rows.sort((a, b) => BOX_PROFILES.indexOf(a.profile) - BOX_PROFILES.indexOf(b.profile));
  return { rows, noRoomTotal: rows.reduce((n, r) => n + r.noRoom, 0) };
}
