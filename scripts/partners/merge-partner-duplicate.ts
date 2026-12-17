/**
 * Merge a duplicate Partner row (lower-case key) into its canonical UPPERCASE row.
 *
 * Production holds pairs such as `xnt` / `XNT`: two Partner rows for one depositor. The accounts module and the
 * quick login now treat the UPPERCASE row as canonical, so everything the lower-case row owns has to move to it.
 *
 *   Dry run (default):  MAIN_URL="$DIRECT_URL" npx tsx scripts/partners/merge-partner-duplicate.ts --from=xnt --to=XNT
 *   Apply:              APPLY=1 MAIN_URL="$DIRECT_URL" npx tsx scripts/partners/merge-partner-duplicate.ts --from=xnt --to=XNT
 *
 * MAIN_URL must be the direct connection (port 5432): a session through the transaction pooler (6543) is refused.
 * The dry run only counts, inside a READ ONLY transaction. APPLY=1 does everything in ONE transaction:
 *   1. every column listed in COLUMNS is re-pointed from the lower-case id to the upper-case id;
 *   2. unique collisions: PartnerVariant (partnerId, partnerVariantId), PartnerOrder (partnerId, galaxusOrderId),
 *      WarehousePricingRule (partnerId, itemId), PartnerAgreementAcceptance (partnerId, agreementId) → the upper-case
 *      row is kept; the lower-case duplicate is deleted only when no other table references it (checked through the
 *      foreign keys of information_schema), otherwise it is reported and skipped (its partnerId is left unchanged);
 *   3. WarehouseDepositAgreement (partnerId, version): the lower-case versions are renumbered after the highest
 *      upper-case version; a lower-case ACTIVE one becomes ENDED when the upper-case row already has an ACTIVE one;
 *   4. WarehouseDepositorCode (one per partner) and PartnerPayoutProfile (@unique partnerId): the upper-case one is
 *      kept, the lower-case one deleted when both exist;
 *   5. PartnerLedgerEntry is append-only (a trigger refuses UPDATE): when the lower-case row has ledger entries the
 *      script ABORTS with a clear message (that merge needs a decision, not a script);
 *   6. WarehouseSaleAllocation.terms->>'ownerPartnerId' is rewritten with jsonb_set;
 *   7. the lower-case Partner row is renamed `<key>-merged-<date>` and set active = false. It is never deleted:
 *      an inactive row whose key still matched would refuse the quick login (app/api/partners/auth/quick/route.ts),
 *      which is why the key changes.
 * Nothing is sent, nothing is printed but counts and ids.
 */
import "dotenv/config";
import { Client } from "pg";

type Column = { table: string; column: string };

/** Every column that names a partner (the report scripts/partners/duplicate-keys-report.ts finds them through information_schema; here they are listed so the merge is explicit). */
export const COLUMNS: Column[] = [
  { table: "PartnerUser", column: "partnerId" },
  { table: "PartnerUpload", column: "partnerId" },
  { table: "PartnerUploadRow", column: "partnerId" },
  { table: "AlternativeProductUpload", column: "partnerId" },
  { table: "AlternativeProduct", column: "partnerId" },
  { table: "PartnerVariant", column: "partnerId" },
  { table: "PartnerOrder", column: "partnerId" },
  { table: "WarehouseDepositAgreement", column: "partnerId" },
  { table: "WarehouseDepositorCode", column: "partnerId" },
  { table: "WarehouseBatch", column: "ownerPartnerId" },
  { table: "WarehouseUnit", column: "ownerPartnerId" },
  { table: "WarehousePartnerRequest", column: "partnerId" },
  { table: "PartnerPayoutProfile", column: "partnerId" },
  { table: "PartnerLedgerEntry", column: "partnerId" },
  { table: "PartnerPayout", column: "partnerId" },
  { table: "PartnerLoginAudit", column: "partnerId" },
  { table: "PartnerApplication", column: "partnerId" },
  { table: "PartnerAgreementAcceptance", column: "partnerId" },
  { table: "WarehouseInboundShipment", column: "partnerId" },
  { table: "WarehousePricingRule", column: "partnerId" },
];

/** Tables with a unique key on (partnerId, <other>): the upper-case row wins, the lower-case duplicate goes when nothing references it. */
const UNIQUE_PAIRS: { table: string; other: string }[] = [
  { table: "PartnerVariant", other: "partnerVariantId" },
  { table: "PartnerOrder", other: "galaxusOrderId" },
  { table: "WarehousePricingRule", other: "itemId" },
  { table: "PartnerAgreementAcceptance", other: "agreementId" },
];

/** One row per partner at most. */
const ONE_PER_PARTNER = ["WarehouseDepositorCode", "PartnerPayoutProfile"];

export const quoteIdent = (name: string): string => `"${name.replace(/"/g, '""')}"`;

export function parseArgs(argv: string[]): { from: string; to: string } {
  const get = (name: string) => argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3)?.trim() ?? "";
  const from = get("from");
  const to = get("to");
  if (!from || !to) throw new Error("Usage: --from=<clé minuscule> --to=<CLÉ MAJUSCULE>");
  if (from.toLowerCase() !== to.toLowerCase()) throw new Error(`Les clés ${from} et ${to} ne sont pas la même clé à la casse près.`);
  if (to !== to.toUpperCase()) throw new Error(`--to doit être la clé en MAJUSCULES (reçu ${to}).`);
  if (from === to) throw new Error("--from et --to sont identiques.");
  return { from, to };
}

/** `<key>-merged-<yyyy-mm-dd>`: the renamed key of the lower-case row. */
export function mergedKey(key: string, at: Date): string {
  return `${key}-merged-${at.toISOString().slice(0, 10)}`;
}

function connectionString(): string {
  const url = String(process.env.MAIN_URL ?? "").trim();
  if (!url) throw new Error('MAIN_URL manquant : passez la connexion directe, par exemple MAIN_URL="$DIRECT_URL".');
  const parsed = new URL(url);
  if (parsed.port === "6543" || /pgbouncer=true/i.test(url)) throw new Error("MAIN_URL pointe sur le pooler de transactions (6543). Utilisez la connexion directe (5432).");
  return url;
}

type Partner = { id: string; key: string; name: string; active: boolean };

async function loadPartner(client: Client, key: string): Promise<Partner | null> {
  const r = await client.query<Partner>(`SELECT "id", "key", "name", "active" FROM "Partner" WHERE "key" = $1`, [key]);
  return r.rows[0] ?? null;
}

async function tableExists(client: Client, table: string): Promise<boolean> {
  const r = await client.query<{ ok: string | null }>(`SELECT to_regclass($1)::text AS ok`, [`public."${table}"`]);
  return Boolean(r.rows[0]?.ok);
}

/** Foreign keys that point at `table`."id": (referencing table, referencing column). */
async function dependentsOf(client: Client, table: string): Promise<Column[]> {
  const r = await client.query<{ table_name: string; column_name: string }>(
    `SELECT kcu.table_name, kcu.column_name
       FROM information_schema.referential_constraints rc
       JOIN information_schema.key_column_usage kcu ON kcu.constraint_name = rc.constraint_name AND kcu.constraint_schema = rc.constraint_schema
       JOIN information_schema.constraint_column_usage ccu ON ccu.constraint_name = rc.unique_constraint_name AND ccu.constraint_schema = rc.unique_constraint_schema
      WHERE ccu.table_schema = 'public' AND ccu.table_name = $1 AND ccu.column_name = 'id'`,
    [table]
  );
  return r.rows.map((x) => ({ table: x.table_name, column: x.column_name }));
}

async function countReferences(client: Client, deps: Column[], id: string): Promise<number> {
  let n = 0;
  for (const d of deps) {
    const r = await client.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${quoteIdent(d.table)} WHERE ${quoteIdent(d.column)}::text = $1`, [id]);
    n += Number(r.rows[0]?.n ?? 0);
  }
  return n;
}

type Plan = {
  counts: Record<string, number>;
  collisions: { table: string; keep: string; drop: string; other: string; referenced: number }[];
  agreements: { lowerVersions: number; upperMax: number; lowerActive: boolean; upperActive: boolean };
  onePerPartner: { table: string; dropLower: boolean }[];
  ledgerRows: number;
  allocationTerms: number;
};

async function plan(client: Client, lower: Partner, upper: Partner): Promise<Plan> {
  const counts: Record<string, number> = {};
  for (const c of COLUMNS) {
    if (!(await tableExists(client, c.table))) {
      counts[`${c.table}.${c.column}`] = -1;
      continue;
    }
    const r = await client.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${quoteIdent(c.table)} WHERE ${quoteIdent(c.column)} = $1`, [lower.id]);
    counts[`${c.table}.${c.column}`] = Number(r.rows[0]?.n ?? 0);
  }
  const collisions: Plan["collisions"] = [];
  for (const u of UNIQUE_PAIRS) {
    if (!(await tableExists(client, u.table))) continue;
    const r = await client.query<{ keep: string; drop: string; other: string }>(
      `SELECT a."id" AS keep, b."id" AS drop, a.${quoteIdent(u.other)}::text AS other
         FROM ${quoteIdent(u.table)} a JOIN ${quoteIdent(u.table)} b ON b.${quoteIdent(u.other)} = a.${quoteIdent(u.other)}
        WHERE a."partnerId" = $1 AND b."partnerId" = $2`,
      [upper.id, lower.id]
    );
    const deps = await dependentsOf(client, u.table);
    for (const row of r.rows) collisions.push({ table: u.table, keep: row.keep, drop: row.drop, other: row.other, referenced: await countReferences(client, deps, row.drop) });
  }
  const agr = await client.query<{ lowerVersions: string; upperMax: string; lowerActive: boolean; upperActive: boolean }>(
    `SELECT (SELECT count(*)::text FROM "WarehouseDepositAgreement" WHERE "partnerId" = $1) AS "lowerVersions",
            (SELECT coalesce(max("version"), 0)::text FROM "WarehouseDepositAgreement" WHERE "partnerId" = $2) AS "upperMax",
            EXISTS (SELECT 1 FROM "WarehouseDepositAgreement" WHERE "partnerId" = $1 AND "status" = 'ACTIVE') AS "lowerActive",
            EXISTS (SELECT 1 FROM "WarehouseDepositAgreement" WHERE "partnerId" = $2 AND "status" = 'ACTIVE') AS "upperActive"`,
    [lower.id, upper.id]
  );
  const onePerPartner: Plan["onePerPartner"] = [];
  for (const t of ONE_PER_PARTNER) {
    if (!(await tableExists(client, t))) continue;
    const r = await client.query<{ lower: boolean; upper: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM ${quoteIdent(t)} WHERE "partnerId" = $1) AS lower, EXISTS (SELECT 1 FROM ${quoteIdent(t)} WHERE "partnerId" = $2) AS upper`,
      [lower.id, upper.id]
    );
    onePerPartner.push({ table: t, dropLower: Boolean(r.rows[0]?.lower && r.rows[0]?.upper) });
  }
  const ledger = (await tableExists(client, "PartnerLedgerEntry"))
    ? Number((await client.query<{ n: string }>(`SELECT count(*)::text AS n FROM "PartnerLedgerEntry" WHERE "partnerId" = $1`, [lower.id])).rows[0]?.n ?? 0)
    : 0;
  const terms = (await tableExists(client, "WarehouseSaleAllocation"))
    ? Number((await client.query<{ n: string }>(`SELECT count(*)::text AS n FROM "WarehouseSaleAllocation" WHERE "terms"->>'ownerPartnerId' = $1`, [lower.id])).rows[0]?.n ?? 0)
    : 0;
  const a = agr.rows[0];
  return {
    counts,
    collisions,
    agreements: { lowerVersions: Number(a.lowerVersions), upperMax: Number(a.upperMax), lowerActive: a.lowerActive, upperActive: a.upperActive },
    onePerPartner,
    ledgerRows: ledger,
    allocationTerms: terms,
  };
}

function printPlan(lower: Partner, upper: Partner, p: Plan, apply: boolean): void {
  console.log(`Fusion ${lower.key} (${lower.id}, ${lower.active ? "actif" : "inactif"}) → ${upper.key} (${upper.id}, ${upper.active ? "actif" : "inactif"})`);
  console.log(`Mode : ${apply ? "APPLICATION (une transaction)" : "simulation, rien n'est modifié"}\n`);
  console.log("Lignes à re-pointer :");
  for (const [label, n] of Object.entries(p.counts)) console.log(`  ${String(n < 0 ? "table absente" : n).padStart(14)}  ${label}`);
  console.log(`\nCollisions de clé unique : ${p.collisions.length}`);
  for (const c of p.collisions) {
    console.log(`  ${c.table} ${c.other}: garde ${c.keep}, ${c.referenced > 0 ? `GARDE AUSSI ${c.drop} (référencée ${c.referenced} fois, à traiter à la main)` : `supprime ${c.drop}`}`);
  }
  console.log(`\nAccords de dépôt : ${p.agreements.lowerVersions} version(s) côté minuscule, renumérotées après la version ${p.agreements.upperMax} côté majuscule` + (p.agreements.lowerActive && p.agreements.upperActive ? " ; l'ACTIVE minuscule passe en ENDED (la majuscule garde la sienne)" : p.agreements.lowerActive ? " ; l'ACTIVE minuscule devient celle du partenaire" : ""));
  for (const o of p.onePerPartner) console.log(`${o.table} : ${o.dropLower ? "les deux existent, celle de la minuscule est supprimée" : "pas de doublon"}`);
  console.log(`WarehouseSaleAllocation.terms->>'ownerPartnerId' : ${p.allocationTerms} ligne(s) à réécrire`);
  console.log(`PartnerLedgerEntry côté minuscule : ${p.ledgerRows} ligne(s)${p.ledgerRows > 0 ? " → FUSION REFUSÉE (journal en ajout seul)" : ""}`);
}

async function applyPlan(client: Client, lower: Partner, upper: Partner, p: Plan, now: Date): Promise<void> {
  if (p.ledgerRows > 0) throw new Error(`Le partenaire ${lower.key} a ${p.ledgerRows} écriture(s) dans PartnerLedgerEntry (journal en ajout seul, UPDATE refusé par un trigger) : fusion impossible par script. Décision à prendre.`);
  // Unique collisions first: the lower-case duplicate goes (or stays, reported) before the partnerId moves.
  const skippedIds = new Set<string>();
  for (const c of p.collisions) {
    if (c.referenced > 0) {
      skippedIds.add(c.drop);
      console.log(`  conservé : ${c.table} ${c.drop} (référencée ${c.referenced} fois), partnerId inchangé`);
      continue;
    }
    await client.query(`DELETE FROM ${quoteIdent(c.table)} WHERE "id" = $1`, [c.drop]);
  }
  // Agreements: renumber after the upper-case maximum, one ACTIVE per partner.
  const lowerAgreements = await client.query<{ id: string; version: number; status: string }>(
    `SELECT "id", "version", "status" FROM "WarehouseDepositAgreement" WHERE "partnerId" = $1 ORDER BY "version"`,
    [lower.id]
  );
  let v = p.agreements.upperMax;
  for (const a of lowerAgreements.rows) {
    v += 1;
    const status = a.status === "ACTIVE" && p.agreements.upperActive ? "ENDED" : a.status;
    await client.query(
      `UPDATE "WarehouseDepositAgreement" SET "partnerId" = $1, "version" = $2, "status" = $3, "validTo" = CASE WHEN $3 = 'ENDED' AND "validTo" IS NULL THEN now() ELSE "validTo" END, "updatedAt" = now() WHERE "id" = $4`,
      [upper.id, v, status, a.id]
    );
  }
  // One row per partner: the upper-case one stays.
  for (const o of p.onePerPartner) {
    if (o.dropLower) await client.query(`DELETE FROM ${quoteIdent(o.table)} WHERE "partnerId" = $1`, [lower.id]);
  }
  // Every other column.
  for (const c of COLUMNS) {
    if (c.table === "WarehouseDepositAgreement" || p.counts[`${c.table}.${c.column}`] < 0) continue;
    const skip = [...skippedIds];
    await client.query(
      `UPDATE ${quoteIdent(c.table)} SET ${quoteIdent(c.column)} = $1 WHERE ${quoteIdent(c.column)} = $2` + (skip.length ? ` AND "id"::text <> ALL($3::text[])` : ""),
      skip.length ? [upper.id, lower.id, skip] : [upper.id, lower.id]
    );
  }
  // Frozen owner in the sale allocations.
  if (p.allocationTerms > 0) {
    await client.query(
      `UPDATE "WarehouseSaleAllocation" SET "terms" = jsonb_set("terms", '{ownerPartnerId}', to_jsonb($1::text)), "updatedAt" = now() WHERE "terms"->>'ownerPartnerId' = $2`,
      [upper.id, lower.id]
    );
  }
  // The lower-case row: renamed (the quick login would otherwise refuse the key because of this inactive row) and off. Never deleted.
  await client.query(`UPDATE "Partner" SET "key" = $1, "active" = false, "updatedAt" = now() WHERE "id" = $2`, [mergedKey(lower.key, now), lower.id]);
}

async function main() {
  const { from, to } = parseArgs(process.argv.slice(2));
  const apply = process.env.APPLY === "1";
  // Supabase's direct connection presents a certificate chain Node does not trust by default (same as the other scripts).
  const url = connectionString();
  const client = new Client({ connectionString: url.replace(/\?.*$/, ""), ssl: /localhost|127\.0\.0\.1/.test(url) ? undefined : { rejectUnauthorized: false }, statement_timeout: 120_000 });
  await client.connect();
  try {
    await client.query(apply ? "BEGIN" : "BEGIN READ ONLY");
    const lower = await loadPartner(client, from);
    const upper = await loadPartner(client, to);
    if (!lower) throw new Error(`Aucun partenaire avec la clé exacte ${from}.`);
    if (!upper) throw new Error(`Aucun partenaire avec la clé exacte ${to}. Le script ne crée pas la ligne canonique.`);
    if (apply) await client.query(`SELECT pg_advisory_xact_lock(hashtext('partner-key-lock'))`);
    const p = await plan(client, lower, upper);
    printPlan(lower, upper, p, apply);
    if (!apply) {
      await client.query("ROLLBACK");
      console.log("\nSimulation : rien n'a été modifié. Relancer avec APPLY=1 pour appliquer.");
      return;
    }
    await applyPlan(client, lower, upper, p, new Date());
    await client.query("COMMIT");
    console.log(`\nFusion appliquée. ${lower.key} → ${mergedKey(lower.key, new Date())} (inactif) ; tout appartient à ${upper.key}.`);
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    await client.end().catch(() => undefined);
  }
}

if (process.argv[1] && /merge-partner-duplicate\.(ts|js)$/.test(process.argv[1])) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
