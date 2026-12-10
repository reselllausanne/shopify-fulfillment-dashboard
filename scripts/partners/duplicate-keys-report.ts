/**
 * Duplicate partner keys, READ ONLY.
 *
 * Production holds Partner rows whose keys differ only by case (flo/Flo/FLO, ner/Ner/NER, the/The/THE, xnt/XNT).
 * This report lists every group of keys equal case-insensitively, counts the rows that reference each id in every
 * table that has a "partnerId" or "ownerPartnerId" column (tables found through information_schema, so a table
 * added tomorrow is included), and proposes which row to keep: the UPPERCASE key, then the most references, then
 * the oldest. It changes nothing and proposes nothing automatically: merging rows is a separate, reviewed step.
 *
 * Usage:   npx tsx scripts/partners/duplicate-keys-report.ts [--json]
 * Needs:   DIRECT_URL (session-mode connection, port 5432). It refuses DATABASE_URL: a read-only session through the
 *          transaction pooler poisons pooled backends (incident 2026-12-10). Every statement runs inside one
 *          BEGIN READ ONLY transaction.
 */
import "dotenv/config";
import { Client } from "pg";

type PartnerRow = { id: string; key: string; name: string; active: boolean; createdAt: Date };
type RefColumn = { table: string; column: string };
type Group = {
  lowerKey: string;
  rows: Array<PartnerRow & { references: Record<string, number>; total: number }>;
  canonicalId: string;
  reason: string;
};

const REFERENCE_COLUMNS = ["partnerId", "ownerPartnerId"];

export const quoteIdent = (name: string): string => `"${name.replace(/"/g, '""')}"`;

/** Canonical row of a group: exact UPPERCASE key first, then most references, then oldest, then smallest id. */
export function pickCanonical<T extends { id: string; key: string; total: number; createdAt: Date }>(
  rows: T[]
): { row: T; reason: string } {
  const sorted = [...rows].sort((a, b) => {
    const upperA = a.key === a.key.toUpperCase() ? 0 : 1;
    const upperB = b.key === b.key.toUpperCase() ? 0 : 1;
    if (upperA !== upperB) return upperA - upperB;
    if (a.total !== b.total) return b.total - a.total;
    const timeA = new Date(a.createdAt).getTime();
    const timeB = new Date(b.createdAt).getTime();
    if (timeA !== timeB) return timeA - timeB;
    return a.id.localeCompare(b.id);
  });
  const row = sorted[0];
  const upper = row.key === row.key.toUpperCase();
  const tied = sorted.filter((r) => (r.key === r.key.toUpperCase()) === upper && r.total === row.total).length > 1;
  return {
    row,
    reason: `${upper ? "clé en majuscules" : "aucune clé en majuscules"}, ${row.total} référence(s)${tied ? ", départagée par l'ancienneté" : ""}`,
  };
}

function connectionString(): string {
  const url = String(process.env.DIRECT_URL ?? "").trim();
  if (!url) throw new Error("DIRECT_URL manquant : ce rapport refuse DATABASE_URL (pooler de transactions).");
  const parsed = new URL(url);
  if (parsed.port === "6543" || /pgbouncer=true/i.test(url)) {
    throw new Error("DIRECT_URL pointe sur le pooler de transactions (6543). Utilisez la connexion directe (5432).");
  }
  return url;
}

async function main() {
  const asJson = process.argv.includes("--json");
  const client = new Client({ connectionString: connectionString(), statement_timeout: 60_000 });
  await client.connect();
  try {
    await client.query("BEGIN READ ONLY");

    const partners = (
      await client.query<PartnerRow>(
        `SELECT "id", "key", "name", "active", "createdAt" FROM "Partner" ORDER BY lower("key"), "key"`
      )
    ).rows;
    const byLower = new Map<string, PartnerRow[]>();
    for (const p of partners) {
      const list = byLower.get(p.key.toLowerCase()) ?? [];
      list.push(p);
      byLower.set(p.key.toLowerCase(), list);
    }
    const duplicateGroups = [...byLower.entries()].filter(([, rows]) => rows.length > 1);

    const columns = (
      await client.query<{ table_name: string; column_name: string }>(
        `SELECT c.table_name, c.column_name
           FROM information_schema.columns c
           JOIN information_schema.tables t
             ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
          WHERE c.table_schema = 'public' AND c.column_name = ANY($1::text[])
          ORDER BY c.table_name, c.column_name`,
        [REFERENCE_COLUMNS]
      )
    ).rows;
    const refColumns: RefColumn[] = columns.map((c) => ({ table: c.table_name, column: c.column_name }));

    const groups: Group[] = [];
    for (const [lowerKey, rows] of duplicateGroups) {
      const ids = rows.map((r) => r.id);
      const references = new Map<string, Record<string, number>>(ids.map((id) => [id, {}]));
      for (const ref of refColumns) {
        const label = `${ref.table}.${ref.column}`;
        // Read only, identifiers come from information_schema and are quoted; ids are bound parameters.
        const counted = await client.query<{ id: string; n: number }>(
          `SELECT ${quoteIdent(ref.column)}::text AS id, count(*)::int AS n
             FROM ${quoteIdent(ref.table)}
            WHERE ${quoteIdent(ref.column)}::text = ANY($1::text[])
            GROUP BY 1`,
          [ids]
        );
        for (const row of counted.rows) references.get(row.id)![label] = row.n;
      }
      const enriched = rows.map((r) => {
        const refs = references.get(r.id) ?? {};
        return { ...r, references: refs, total: Object.values(refs).reduce((a, b) => a + b, 0) };
      });
      const { row, reason } = pickCanonical(enriched);
      groups.push({ lowerKey, rows: enriched, canonicalId: row.id, reason });
    }

    await client.query("ROLLBACK");

    if (asJson) {
      console.log(JSON.stringify({ partners: partners.length, referenceColumns: refColumns, groups }, null, 2));
      return;
    }
    console.log(`Partenaires : ${partners.length}. Groupes de clés identiques à la casse près : ${groups.length}.`);
    console.log(`Colonnes de référence trouvées : ${refColumns.map((c) => `${c.table}.${c.column}`).join(", ") || "aucune"}.\n`);
    for (const g of groups) {
      console.log(`== ${g.lowerKey} ==`);
      for (const r of g.rows) {
        const mark = r.id === g.canonicalId ? "  <- proposée" : "";
        console.log(`  ${r.key.padEnd(12)} ${r.id}  ${r.active ? "actif  " : "inactif"}  ${String(r.total).padStart(6)} réf.  ${r.name}${mark}`);
        for (const [label, n] of Object.entries(r.references).sort((a, b) => b[1] - a[1])) {
          console.log(`        ${String(n).padStart(6)}  ${label}`);
        }
      }
      console.log(`  Raison : ${g.reason}\n`);
    }
    console.log("Lecture seule : rien n'a été modifié. La fusion des lignes est une étape séparée.");
  } finally {
    await client.end().catch(() => undefined);
  }
}

if (process.argv[1] && /duplicate-keys-report\.(ts|js)$/.test(process.argv[1])) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
