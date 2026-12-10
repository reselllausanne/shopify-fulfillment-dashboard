/**
 * Proves the heap-order Galaxus export (GALAXUS_FEED_HEAP_SCAN=1) against the id-DESC paging
 * (GALAXUS_FEED_HEAP_SCAN=0) on real data: runs the full unscoped stock and offer exports
 * in-process through the same entry point the snapshot rebuild uses (runGalaxusExportGET with
 * `?all=1`), writes the four CSVs, then compares them.
 *
 * Usage (never prints a connection string):
 *   NODE_OPTIONS=--max-old-space-size=6144 npx tsx scripts/compare-feed-heap-scan.ts all <outDir>
 *   … run <outDir> --mode=heap|legacy --feed=stock|offer     one export, one process
 *   … compare <outDir>                                       compare the CSVs already in <outDir>
 *   … sample <outDir> [--prefixes=0a1,3c7,…]                 heap scan vs id-DESC query, object by object,
 *                                                            for the mappings whose id starts with a prefix
 *
 * Read-only by construction:
 * - DATABASE_URL is replaced by DIRECT_URL in this process, so no client talks to the
 *   transaction pooler (a session setting can never leak into pooled backends).
 * - Every Prisma operation goes through a guard that only lets reads through
 *   (find/count/aggregate/groupBy, SELECT/WITH raw queries, SET LOCAL statement_timeout).
 *   Anything else throws and is listed in the run result; a run with a blocked operation
 *   is reported as failed, never silently compared.
 *
 * `all` runs the heap scan first (cheap), then the id-DESC paging once (heavy: one full
 * random-IO scan per feed, what a snapshot rebuild costs today).
 *
 * The two modes read the database at different moments, so some rows legitimately differ.
 * Each differing ProviderKey is re-checked: if a SupplierVariant / VariantMapping row of the
 * same GTIN, or the key's Galaxus ChannelListingState, was updated since the first run of
 * that feed started, the difference is "drift"; the rest is "unexplained" and is what matters.
 */
import "dotenv/config";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PrismaClient } from "@prisma/client";

type Mode = "heap" | "legacy";
type Feed = "stock" | "offer";

type RunResult = {
  mode: Mode;
  feed: Feed;
  ok: boolean;
  error?: string;
  startedAt: string;
  finishedAt: string;
  wallMs: number;
  peakRssMb: number;
  maxRssMb: number;
  /** Peak V8 heap in use (sampled): what --max-old-space-size has to cover. */
  peakHeapUsedMb: number;
  rows: number;
  bytes: number;
  blockedOperations: string[];
};

const READ_MODEL_OPERATIONS = new Set([
  "findMany",
  "findFirst",
  "findFirstOrThrow",
  "findUnique",
  "findUniqueOrThrow",
  "count",
  "aggregate",
  "groupBy",
]);
const RAW_OPERATIONS = new Set(["$queryRaw", "$queryRawUnsafe", "$executeRaw", "$executeRawUnsafe"]);
const WRITE_SQL = /\b(insert\s+into|update\s+("|[a-z_]+\s+set\b)|delete\s+from|truncate|drop\s|alter\s|create\s|grant\s|copy\s|refresh\s|vacuum|reindex|merge\s+into|nextval|setval|pg_advisory)/i;

function rawSqlText(args: unknown): string | null {
  if (Array.isArray(args)) return typeof args[0] === "string" ? args[0] : rawSqlText(args[0]);
  if (args && typeof args === "object") {
    const sqlObject = args as { sql?: unknown; strings?: unknown };
    if (typeof sqlObject.sql === "string") return sqlObject.sql;
    if (Array.isArray(sqlObject.strings)) return sqlObject.strings.join("?");
  }
  return typeof args === "string" ? args : null;
}

export function isReadOnlySql(sql: string | null): boolean {
  if (!sql) return false;
  const text = sql
    .replace(/--[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .trim();
  if (/^set\s+local\s+statement_timeout\b/i.test(text)) return true;
  if (!/^(select|with|show|explain)\b/i.test(text)) return false;
  return !WRITE_SQL.test(text);
}

function requireDirectUrl(): string {
  const direct = String(process.env.DIRECT_URL ?? "").trim();
  if (!direct) throw new Error("DIRECT_URL is not set — refusing to run against the pooled DATABASE_URL");
  // Every client created from here on (pooled `prisma` included) uses the session connection.
  process.env.DATABASE_URL = direct;
  return direct;
}

/**
 * Builds the guarded client and installs it as BOTH app singletons before app/lib/prisma is
 * imported (non-production: that module reuses globalThis.prisma / globalThis.prismaDirect).
 */
function installReadOnlyPrisma(blocked: string[]): { $disconnect: () => Promise<void> } & Record<string, any> {
  if (process.env.NODE_ENV === "production") {
    throw new Error("NODE_ENV=production creates its own Prisma clients — the read-only guard would be bypassed");
  }
  const url = new URL(requireDirectUrl());
  // Session-mode connections are scarce: keep this process small.
  url.searchParams.set("connection_limit", "4");
  const base = new PrismaClient({ datasources: { db: { url: url.toString() } }, log: ["error"] });
  const guarded = base.$extends({
    query: {
      $allOperations({ model, operation, args, query }) {
        let allowed = false;
        let label = model ? `${model}.${operation}` : operation;
        if (model) {
          allowed = READ_MODEL_OPERATIONS.has(operation);
        } else if (RAW_OPERATIONS.has(operation)) {
          const sql = rawSqlText(args);
          allowed = isReadOnlySql(sql);
          label = `${operation}: ${String(sql ?? "<unreadable>").replace(/\s+/g, " ").slice(0, 160)}`;
        }
        if (!allowed) {
          blocked.push(label);
          throw new Error(`[compare-feed-heap-scan] blocked non read-only operation: ${label}`);
        }
        return query(args);
      },
    },
  });
  const g = globalThis as Record<string, unknown>;
  g.prisma = guarded;
  g.prismaDirect = guarded;
  return guarded as any;
}

function csvPath(outDir: string, mode: Mode, feed: Feed): string {
  return join(outDir, `${feed}-${mode}.csv`);
}

function resultPath(outDir: string, mode: Mode, feed: Feed): string {
  return join(outDir, `${feed}-${mode}.result.json`);
}

function countCsvRows(csv: string): number {
  let lines = 0;
  for (let i = 0; i < csv.length; i += 1) if (csv.charCodeAt(i) === 10) lines += 1;
  if (csv.length > 0 && csv.charCodeAt(csv.length - 1) !== 10) lines += 1;
  return Math.max(0, lines - 1);
}

async function runOne(outDir: string, mode: Mode, feed: Feed): Promise<void> {
  process.env.GALAXUS_FEED_HEAP_SCAN = mode === "heap" ? "1" : "0";
  const blocked: string[] = [];
  const client = installReadOnlyPrisma(blocked);
  const appPrisma = await import("../app/lib/prisma");
  // The guard must really be the client the routes use.
  const probe = (await (appPrisma.prismaDirect as any).$queryRawUnsafe("SELECT 1 AS ok")) as unknown[];
  let guardLive = false;
  try {
    await (appPrisma.prisma as any).$executeRawUnsafe("UPDATE pg_temp.__heap_scan_guard_probe__ SET x = 1");
  } catch (error) {
    guardLive = String((error as Error)?.message ?? "").includes("blocked non read-only operation");
  }
  blocked.length = 0;
  if (!guardLive || probe.length !== 1) throw new Error("read-only guard is not installed on the app Prisma clients");

  const startedAt = new Date();
  let peakRss = process.memoryUsage().rss;
  let peakHeapUsed = process.memoryUsage().heapUsed;
  const sampler = setInterval(() => {
    const usage = process.memoryUsage();
    peakRss = Math.max(peakRss, usage.rss);
    peakHeapUsed = Math.max(peakHeapUsed, usage.heapUsed);
  }, 250);
  const result: RunResult = {
    mode,
    feed,
    ok: false,
    startedAt: startedAt.toISOString(),
    finishedAt: "",
    wallMs: 0,
    peakRssMb: 0,
    maxRssMb: 0,
    peakHeapUsedMb: 0,
    rows: 0,
    bytes: 0,
    blockedOperations: blocked,
  };
  try {
    const { runGalaxusExportGET } = await import("../galaxus/ops/internalExportGet");
    // Same call as fetchExportCsv() in galaxus/exports/feedSnapshot.ts.
    const res = await runGalaxusExportGET(`http://heap-scan-compare.local/api/galaxus/export/${feed}?all=1`);
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`export ${feed} answered ${res.status}: ${body.slice(0, 300)}`);
    }
    const csv = await res.text();
    peakRss = Math.max(peakRss, process.memoryUsage().rss);
    writeFileSync(csvPath(outDir, mode, feed), csv);
    result.rows = countCsvRows(csv);
    result.bytes = Buffer.byteLength(csv);
    result.ok = blocked.length === 0;
    if (!result.ok) result.error = "a non read-only operation was attempted and blocked";
  } catch (error) {
    result.error = String((error as Error)?.message ?? error);
  } finally {
    clearInterval(sampler);
    const finishedAt = new Date();
    result.finishedAt = finishedAt.toISOString();
    result.wallMs = finishedAt.getTime() - startedAt.getTime();
    result.peakRssMb = Math.round(Math.max(peakRss, process.memoryUsage().rss) / 1024 / 1024);
    result.maxRssMb = Math.round(process.resourceUsage().maxRSS / 1024);
    result.peakHeapUsedMb = Math.round(Math.max(peakHeapUsed, process.memoryUsage().heapUsed) / 1024 / 1024);
    writeFileSync(resultPath(outDir, mode, feed), JSON.stringify(result, null, 2));
    await client.$disconnect().catch(() => undefined);
  }
  process.stderr.write(`[compare-feed-heap-scan] ${feed}/${mode} ${JSON.stringify({ ...result, blockedOperations: blocked.length })}\n`);
  process.exit(result.ok ? 0 : 1);
}

function spawnRun(outDir: string, mode: Mode, feed: Feed): Promise<number> {
  return new Promise((resolve) => {
    const log = createWriteStream(join(outDir, `${feed}-${mode}.log`));
    const child = spawn(
      "npx",
      ["tsx", "scripts/compare-feed-heap-scan.ts", "run", outDir, `--mode=${mode}`, `--feed=${feed}`],
      { env: process.env, stdio: ["ignore", "pipe", "pipe"] }
    );
    child.stdout.pipe(log);
    child.stderr.pipe(log);
    child.on("close", (code) => resolve(code ?? 1));
  });
}

// ---------------------------------------------------------------------------------------------
// Comparison
// ---------------------------------------------------------------------------------------------

function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else if (ch === '"') inQuotes = false;
      else cur += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ",") {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  out.push(cur);
  return out;
}

type ParsedCsv = { headers: string[]; keys: string[]; lineByKey: Map<string, string>; duplicateKeys: number };

/** Keeps raw lines (identical line = identical row) and only splits the ones that differ. */
function loadCsv(path: string): ParsedCsv {
  const lines = readFileSync(path, "utf8").split(/\r?\n/).filter((line) => line.length > 0);
  const headers = parseCsvLine(lines[0] ?? "");
  const keys: string[] = [];
  const lineByKey = new Map<string, string>();
  let duplicateKeys = 0;
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i];
    // ProviderKey is the first column and never quoted (CODE_gtin).
    const comma = line.indexOf(",");
    const key = (comma < 0 ? line : line.slice(0, comma)).replace(/^"|"$/g, "");
    if (lineByKey.has(key)) duplicateKeys += 1;
    else keys.push(key);
    lineByKey.set(key, line);
  }
  return { headers, keys, lineByKey, duplicateKeys };
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function gtinCoreOfKey(providerKey: string): string | null {
  const underscore = providerKey.indexOf("_");
  if (underscore < 0) return null;
  const digits = providerKey.slice(underscore + 1).replace(/\D/g, "").replace(/^0+/, "");
  return digits || null;
}

type Freshness = { coreUpdatedAt: Map<string, Date>; listingUpdatedAt: Map<string, Date> };

async function loadFreshness(client: any, providerKeys: string[]): Promise<Freshness> {
  const coreUpdatedAt = new Map<string, Date>();
  const listingUpdatedAt = new Map<string, Date>();
  const cores = Array.from(new Set(providerKeys.map(gtinCoreOfKey).filter((c): c is string => Boolean(c))));
  for (let i = 0; i < cores.length; i += 2000) {
    const batch = cores.slice(i, i + 2000);
    // Served by SupplierVariant_normalized_gtin_idx (same expression).
    const rows: Array<{ core: string; updatedAt: Date | null }> = await client.$queryRawUnsafe(
      `SELECT regexp_replace(sv.gtin, '^0+', '') AS "core",
              GREATEST(max(sv."updatedAt"), max(vm."updatedAt")) AS "updatedAt"
       FROM "SupplierVariant" sv
       LEFT JOIN "VariantMapping" vm ON vm."supplierVariantId" = sv."supplierVariantId"
       WHERE regexp_replace(sv.gtin, '^0+', '') = ANY($1::text[])
       GROUP BY 1`,
      batch
    );
    for (const row of rows) if (row.updatedAt) coreUpdatedAt.set(String(row.core), new Date(row.updatedAt));
  }
  for (let i = 0; i < providerKeys.length; i += 5000) {
    const batch = providerKeys.slice(i, i + 5000);
    const rows: Array<{ providerKey: string; updatedAt: Date | null }> = await client.$queryRawUnsafe(
      `SELECT "providerKey", "updatedAt" FROM "ChannelListingState"
       WHERE channel = 'GALAXUS' AND "providerKey" = ANY($1::text[])`,
      batch
    );
    for (const row of rows) if (row.updatedAt) listingUpdatedAt.set(String(row.providerKey), new Date(row.updatedAt));
  }
  return { coreUpdatedAt, listingUpdatedAt };
}

type FeedComparison = {
  feed: Feed;
  rowsLegacy: number;
  rowsHeap: number;
  byteIdentical: boolean;
  sameHeaders: boolean;
  sameOrderOfCommonKeys: boolean;
  onlyLegacy: number;
  onlyHeap: number;
  changed: number;
  drift: number;
  unexplained: number;
};

function readResult(outDir: string, mode: Mode, feed: Feed): RunResult | null {
  const path = resultPath(outDir, mode, feed);
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as RunResult) : null;
}

async function compareFeed(outDir: string, feed: Feed, client: any): Promise<FeedComparison | null> {
  const legacyPath = csvPath(outDir, "legacy", feed);
  const heapPath = csvPath(outDir, "heap", feed);
  if (!existsSync(legacyPath) || !existsSync(heapPath)) {
    console.log(`\n== ${feed}: missing CSV (legacy=${existsSync(legacyPath)}, heap=${existsSync(heapPath)}) — not compared`);
    return null;
  }
  const byteIdentical = sha256(legacyPath) === sha256(heapPath);
  const legacy = loadCsv(legacyPath);
  const heap = loadCsv(heapPath);
  const sameHeaders = legacy.headers.join(",") === heap.headers.join(",");

  const onlyLegacy: string[] = [];
  const onlyHeap: string[] = [];
  const changed: string[] = [];
  for (const key of legacy.keys) {
    const other = heap.lineByKey.get(key);
    if (other === undefined) onlyLegacy.push(key);
    else if (other !== legacy.lineByKey.get(key)) changed.push(key);
  }
  for (const key of heap.keys) if (!legacy.lineByKey.has(key)) onlyHeap.push(key);

  const commonLegacy = legacy.keys.filter((key) => heap.lineByKey.has(key));
  const commonHeap = heap.keys.filter((key) => legacy.lineByKey.has(key));
  let sameOrderOfCommonKeys = commonLegacy.length === commonHeap.length;
  for (let i = 0; sameOrderOfCommonKeys && i < commonLegacy.length; i += 1) {
    if (commonLegacy[i] !== commonHeap[i]) sameOrderOfCommonKeys = false;
  }

  // Drift baseline: the moment the first of the two runs of this feed started reading.
  const starts = (["heap", "legacy"] as Mode[])
    .map((mode) => readResult(outDir, mode, feed)?.startedAt)
    .filter((value): value is string => Boolean(value))
    .map((value) => new Date(value).getTime());
  const baselineMs = starts.length > 0 ? Math.min(...starts) : 0;

  const differing = [...onlyLegacy, ...onlyHeap, ...changed];
  const freshness = differing.length > 0 ? await loadFreshness(client, differing) : null;
  const driftReason = (key: string): string | null => {
    if (!freshness || !baselineMs) return null;
    const core = gtinCoreOfKey(key);
    const coreAt = core ? freshness.coreUpdatedAt.get(core) : undefined;
    if (coreAt && coreAt.getTime() >= baselineMs) return `variant/mapping of this GTIN updated ${coreAt.toISOString()}`;
    const listingAt = freshness.listingUpdatedAt.get(key);
    if (listingAt && listingAt.getTime() >= baselineMs) return `ChannelListingState updated ${listingAt.toISOString()}`;
    return null;
  };

  const columnDiffs = (key: string): string[] => {
    const a = parseCsvLine(legacy.lineByKey.get(key) ?? "");
    const b = parseCsvLine(heap.lineByKey.get(key) ?? "");
    const out: string[] = [];
    const width = Math.max(a.length, b.length, legacy.headers.length);
    for (let i = 0; i < width; i += 1) {
      if ((a[i] ?? "") !== (b[i] ?? "")) out.push(`${legacy.headers[i] ?? `col${i}`}: legacy=${a[i] ?? ""} heap=${b[i] ?? ""}`);
    }
    return out;
  };

  let drift = 0;
  let unexplained = 0;
  const report = (title: string, keys: string[], describe: (key: string) => string) => {
    const explained: string[] = [];
    const open: string[] = [];
    for (const key of keys) (driftReason(key) ? explained : open).push(key);
    drift += explained.length;
    unexplained += open.length;
    console.log(`  ${title}: ${keys.length} (drift ${explained.length}, unexplained ${open.length})`);
    for (const key of open.slice(0, 20)) console.log(`    UNEXPLAINED ${key} | ${describe(key)}`);
    for (const key of explained.slice(0, open.length > 0 ? 3 : 20)) {
      console.log(`    drift ${key} | ${describe(key)} | ${driftReason(key)}`);
    }
  };

  console.log(`\n== ${feed}`);
  console.log(`  rows: legacy ${legacy.keys.length}, heap ${heap.keys.length} (duplicate keys: legacy ${legacy.duplicateKeys}, heap ${heap.duplicateKeys})`);
  console.log(`  byte-identical: ${byteIdentical} | same headers: ${sameHeaders} | common keys in the same order: ${sameOrderOfCommonKeys}`);
  console.log(`  drift baseline (first run of this feed started): ${baselineMs ? new Date(baselineMs).toISOString() : "unknown — every difference counts as unexplained"}`);
  report("only in legacy (id DESC)", onlyLegacy, (key) => legacy.lineByKey.get(key) ?? "");
  report("only in heap scan", onlyHeap, (key) => heap.lineByKey.get(key) ?? "");
  report("same ProviderKey, different columns", changed, (key) => columnDiffs(key).join("; "));

  const columnCounts = new Map<string, number>();
  for (const key of changed) {
    for (const diff of columnDiffs(key)) {
      const column = diff.slice(0, diff.indexOf(":"));
      columnCounts.set(column, (columnCounts.get(column) ?? 0) + 1);
    }
  }
  if (columnCounts.size > 0) {
    console.log(`  columns that differ: ${Array.from(columnCounts, ([column, count]) => `${column}=${count}`).join(", ")}`);
  }

  return {
    feed,
    rowsLegacy: legacy.keys.length,
    rowsHeap: heap.keys.length,
    byteIdentical,
    sameHeaders,
    sameOrderOfCommonKeys,
    onlyLegacy: onlyLegacy.length,
    onlyHeap: onlyHeap.length,
    changed: changed.length,
    drift,
    unexplained,
  };
}

async function compareAll(outDir: string): Promise<void> {
  const blocked: string[] = [];
  const client = installReadOnlyPrisma(blocked);
  try {
    console.log("== runs");
    for (const feed of ["stock", "offer"] as Feed[]) {
      for (const mode of ["heap", "legacy"] as Mode[]) {
        const run = readResult(outDir, mode, feed);
        if (!run) {
          console.log(`  ${feed}/${mode}: no result file`);
          continue;
        }
        console.log(
          `  ${feed}/${mode}: ok=${run.ok} rows=${run.rows} wall=${Math.round(run.wallMs / 1000)}s peakRss=${run.peakRssMb}MB maxRss=${run.maxRssMb}MB peakHeapUsed=${run.peakHeapUsedMb ?? "?"}MB started=${run.startedAt}` +
            (run.blockedOperations.length > 0 ? ` BLOCKED WRITES=${run.blockedOperations.length}` : "") +
            (run.error ? ` error=${run.error}` : "")
        );
      }
    }
    const summaries: FeedComparison[] = [];
    for (const feed of ["stock", "offer"] as Feed[]) {
      const summary = await compareFeed(outDir, feed, client);
      if (summary) summaries.push(summary);
    }
    console.log("\n== summary");
    console.log(JSON.stringify(summaries, null, 2));
    writeFileSync(join(outDir, "comparison.json"), JSON.stringify(summaries, null, 2));
  } finally {
    await client.$disconnect().catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------------------------
// Sample check: what the heap scan hands to the election vs what the id-DESC query hands to it
// ---------------------------------------------------------------------------------------------

/** Value + type, so `50` (number) and `50` (Decimal) do not look equal. */
function canonical(value: unknown, decimal: { isDecimal: (v: unknown) => boolean }): unknown {
  if (value === undefined) return { $undefined: true };
  if (value === null) return null;
  if (value instanceof Date) return { $date: value.toISOString() };
  if (decimal.isDecimal(value)) return { $decimal: String(value) };
  if (Array.isArray(value)) return value.map((item) => canonical(item, decimal));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as object).sort()) {
      out[key] = canonical((value as Record<string, unknown>)[key], decimal);
    }
    return out;
  }
  return value;
}

function diffPaths(a: unknown, b: unknown, path: string, out: string[]): void {
  const isObject = (v: unknown) => v !== null && typeof v === "object" && !Array.isArray(v);
  if (isObject(a) && isObject(b)) {
    const keys = new Set([...Object.keys(a as object), ...Object.keys(b as object)]);
    for (const key of keys) {
      diffPaths((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key], path ? `${path}.${key}` : key, out);
    }
    return;
  }
  const left = JSON.stringify(a);
  const right = JSON.stringify(b);
  if (left !== right) out.push(`${path}: heap=${left} legacy=${right}`);
}

function nextHexPrefix(prefix: string): string | null {
  const next = (parseInt(prefix, 16) + 1).toString(16);
  return next.length > prefix.length ? null : next.padStart(prefix.length, "0");
}

async function sampleCompare(outDir: string): Promise<void> {
  const blocked: string[] = [];
  const client = installReadOnlyPrisma(blocked);
  try {
    const { Prisma } = await import("@prisma/client");
    const appPrisma = await import("../app/lib/prisma");
    const { buildFeedMappingsWhere, buildFeedMappingsWhereSql } = await import("../galaxus/exports/trmExport");
    const { scanFeedMappingsInHeapOrder } = await import("../galaxus/exports/feedHeapScan");
    const { attachHasImageSignalToMappings, FEED_VARIANT_SELECT_GATE_NO_IMAGES } = await import(
      "../galaxus/exports/variantImagePresence"
    );
    const prefixes = (argValue("prefixes") ?? "0a1,3c7,5e2,81f,a40,c9b,e63,f08")
      .split(",")
      .map((p) => p.trim().toLowerCase())
      .filter((p) => /^[0-9a-f]{1,8}$/.test(p));
    const inSample = (id: string) => prefixes.some((prefix) => id.startsWith(prefix));
    // The offer select: a superset of the stock one.
    const kickdbVariantSelect = {
      sizeEu: true,
      sizeUs: true,
      product: { select: { urlKey: true, name: true, brand: true, retailPrice: true } },
    };

    const scanStartedAt = new Date();
    const heapById = new Map<string, unknown>();
    const stats = await scanFeedMappingsInHeapOrder({
      mappingsWhereSql: buildFeedMappingsWhereSql(null, true),
      kickdbVariantSelect,
      logTag: "[compare-feed-heap-scan][sample]",
      onPage: async (mappings) => {
        const sampled = mappings.filter((mapping) => inSample(String(mapping.id)));
        if (sampled.length === 0) return;
        await attachHasImageSignalToMappings(sampled);
        for (const mapping of sampled) heapById.set(String(mapping.id), canonical(mapping, Prisma.Decimal));
      },
    });

    const where = buildFeedMappingsWhere(null, true);
    const prismaAny = appPrisma.prisma as any;
    const legacyById = new Map<string, unknown>();
    for (const prefix of prefixes) {
      const upper = nextHexPrefix(prefix);
      // Exactly the stock/offer route query, narrowed to one id range.
      const rows: any[] = await prismaAny.variantMapping.findMany({
        where: { AND: [where, { id: { gte: prefix, ...(upper ? { lt: upper } : {}) } }] },
        select: {
          id: true,
          gtin: true,
          updatedAt: true,
          supplierVariantId: true,
          supplierVariant: { select: FEED_VARIANT_SELECT_GATE_NO_IMAGES },
          kickdbVariant: { select: kickdbVariantSelect },
        },
        orderBy: [{ id: "desc" }],
      });
      await attachHasImageSignalToMappings(rows);
      for (const mapping of rows) {
        if (inSample(String(mapping.id))) legacyById.set(String(mapping.id), canonical(mapping, Prisma.Decimal));
      }
    }
    const eligibleCount: number = await prismaAny.variantMapping.count({
      where: { AND: [where, { supplierVariantId: { not: null } }] },
    });

    const onlyHeap: string[] = [];
    const onlyLegacy: string[] = [];
    const differing = new Map<string, string[]>();
    for (const [id, heapValue] of heapById) {
      const legacyValue = legacyById.get(id);
      if (legacyValue === undefined) {
        onlyHeap.push(id);
        continue;
      }
      const paths: string[] = [];
      diffPaths(heapValue, legacyValue, "", paths);
      if (paths.length > 0) differing.set(id, paths);
    }
    for (const id of legacyById.keys()) if (!heapById.has(id)) onlyLegacy.push(id);

    // Drift: the mapping or its variant was written after the heap scan took its snapshot.
    const suspect = [...onlyHeap, ...onlyLegacy, ...differing.keys()];
    const touchedAt = new Map<string, Date>();
    for (let i = 0; i < suspect.length; i += 5000) {
      const rows: Array<{ id: string; updatedAt: Date | null }> = await prismaAny.$queryRawUnsafe(
        `SELECT vm.id AS "id", GREATEST(vm."updatedAt", sv."updatedAt") AS "updatedAt"
         FROM "VariantMapping" vm
         LEFT JOIN "SupplierVariant" sv ON sv."supplierVariantId" = vm."supplierVariantId"
         WHERE vm.id = ANY($1::text[])`,
        suspect.slice(i, i + 5000)
      );
      for (const row of rows) if (row.updatedAt) touchedAt.set(String(row.id), new Date(row.updatedAt));
    }
    const isDrift = (id: string) => {
      const at = touchedAt.get(id);
      return at === undefined || at.getTime() >= scanStartedAt.getTime();
    };

    const fieldCounts = new Map<string, number>();
    for (const paths of differing.values()) {
      for (const path of paths) {
        const field = path.slice(0, path.indexOf(":"));
        fieldCounts.set(field, (fieldCounts.get(field) ?? 0) + 1);
      }
    }
    const classify = (ids: string[]) => ({
      total: ids.length,
      drift: ids.filter(isDrift).length,
      unexplained: ids.filter((id) => !isDrift(id)),
    });
    const summary = {
      prefixes,
      scanStartedAt: scanStartedAt.toISOString(),
      heapScan: stats,
      eligibleMappingsCountedByPrismaFilter: eligibleCount,
      eligibleMappingsPreloadedBySqlFilter: stats.mappingsPreloaded,
      sampledHeap: heapById.size,
      sampledLegacy: legacyById.size,
      onlyHeap: classify(onlyHeap),
      onlyLegacy: classify(onlyLegacy),
      differing: classify([...differing.keys()]),
      differingFields: Object.fromEntries(fieldCounts),
      blockedOperations: blocked,
    };
    console.log("== sample check (heap scan objects vs id-DESC query objects)");
    console.log(JSON.stringify({ ...summary, onlyHeap: { ...summary.onlyHeap, unexplained: summary.onlyHeap.unexplained.length }, onlyLegacy: { ...summary.onlyLegacy, unexplained: summary.onlyLegacy.unexplained.length }, differing: { ...summary.differing, unexplained: summary.differing.unexplained.length } }, null, 2));
    for (const id of summary.differing.unexplained.slice(0, 20)) {
      console.log(`  UNEXPLAINED ${id} | ${(differing.get(id) ?? []).join("; ").slice(0, 600)}`);
    }
    for (const id of [...differing.keys()].filter(isDrift).slice(0, 5)) {
      console.log(`  drift ${id} | ${(differing.get(id) ?? []).join("; ").slice(0, 300)}`);
    }
    for (const id of summary.onlyHeap.unexplained.slice(0, 20)) console.log(`  UNEXPLAINED only in heap scan: ${id}`);
    for (const id of summary.onlyLegacy.unexplained.slice(0, 20)) console.log(`  UNEXPLAINED only in id-DESC query: ${id}`);
    writeFileSync(join(outDir, "sample-comparison.json"), JSON.stringify(summary, null, 2));
  } finally {
    await client.$disconnect().catch(() => undefined);
  }
}

function argValue(name: string): string | null {
  const prefix = `--${name}=`;
  const raw = process.argv.find((arg) => arg.startsWith(prefix));
  return raw ? raw.slice(prefix.length) : null;
}

async function main(): Promise<void> {
  const [command, outDir] = process.argv.slice(2);
  if (!command || !outDir || !["all", "run", "compare", "sample"].includes(command)) {
    console.error("usage: compare-feed-heap-scan.ts all|run|compare|sample <outDir> [--mode=heap|legacy --feed=stock|offer]");
    process.exit(2);
  }
  mkdirSync(outDir, { recursive: true });
  requireDirectUrl();

  if (command === "run") {
    const mode = argValue("mode");
    const feed = argValue("feed");
    if ((mode !== "heap" && mode !== "legacy") || (feed !== "stock" && feed !== "offer")) {
      throw new Error("run needs --mode=heap|legacy and --feed=stock|offer");
    }
    await runOne(outDir, mode, feed);
    return;
  }

  if (command === "sample") {
    await sampleCompare(outDir);
    process.exit(0);
  }

  if (command === "all") {
    // Heap scan first: if it fails there is no point paying for the heavy id-DESC scans.
    const plan: Array<[Mode, Feed]> = [
      ["heap", "stock"],
      ["heap", "offer"],
      ["legacy", "stock"],
      ["legacy", "offer"],
    ];
    for (const [mode, feed] of plan) {
      console.log(`[compare-feed-heap-scan] running ${feed}/${mode} …`);
      const code = await spawnRun(outDir, mode, feed);
      if (code !== 0) {
        console.error(`[compare-feed-heap-scan] ${feed}/${mode} failed (see ${join(outDir, `${feed}-${mode}.log`)}) — stopping`);
        process.exit(1);
      }
    }
  }
  await compareAll(outDir);
}

main().catch((error) => {
  console.error("[compare-feed-heap-scan] fatal", error?.message ?? error);
  process.exit(1);
});
