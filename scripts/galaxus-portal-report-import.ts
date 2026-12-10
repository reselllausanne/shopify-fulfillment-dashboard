/**
 * Galaxus publication audit - import Partner Portal "AssortmentErrors" xlsx reports.
 *
 *   GALAXUS_AUDIT_DATABASE_URL=postgresql://... npx tsx scripts/galaxus-portal-report-import.ts [paths...] [options]
 *
 * Paths: .xlsx files or folders. Default: ~/Downloads/*_AssortmentErrors.xlsx
 * Idempotent (sha256). READ-ONLY on every existing table; writes only GalaxusPortalReport/GalaxusPortalError.
 * Refuses a non-local database unless --allow-remote (or GALAXUS_AUDIT_ALLOW_REMOTE_DB=1).
 *
 * Options:
 *   --rows=latest|all|none   which reports keep their error rows (default: all for 1 file, latest otherwise)
 *   --only-latest            import only the newest file of the given paths
 *   --keep=N                 retention: after import keep error rows for the N newest reports (default 3, 0=off)
 *   --sent=auto|files|db|none  source of "what we sent" for the cross-check (default auto)
 *   --sent-price=<csv> --sent-stock=<csv>   archived PriceData_/StockData_ files (portal import history)
 *   --sent-dir=<dir>         folder searched for archived *_Processed_On_* feed files (default ~/Downloads)
 *   --json=<file>            also write the full result as JSON
 *   --allow-remote           allow a non-local DATABASE_URL (default: refuse)
 */
import { readdirSync, statSync, writeFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { PrismaClient } from "@prisma/client";
import { reportDateFromFileName } from "../galaxus/portalReport/parseAssortmentErrors";
import {
  importAssortmentErrorsFile,
  loadKeyCodesFromDb,
  pruneOldReportRows,
  type ImportOutcome,
  type StoredReportSummary,
} from "../galaxus/portalReport/importReport";
import { supplierCodeMatrix } from "../galaxus/portalReport/reportStats";
import {
  SentAccumulator,
  computeCrossCheck,
  scanArchivedFeedFiles,
  scanDbSnapshots,
  type CrossCheckResult,
} from "../galaxus/portalReport/sentCrossCheck";

type Args = {
  paths: string[];
  rows: "latest" | "all" | "none" | null;
  onlyLatest: boolean;
  keep: number;
  sent: "auto" | "files" | "db" | "none";
  sentPrice: string | null;
  sentStock: string | null;
  sentDir: string | null;
  json: string | null;
  allowRemote: boolean;
};

function parseArgs(argv: string[]): Args {
  const a: Args = {
    paths: [],
    rows: null,
    onlyLatest: false,
    keep: 3,
    sent: "auto",
    sentPrice: null,
    sentStock: null,
    sentDir: null,
    json: null,
    allowRemote: process.env.GALAXUS_AUDIT_ALLOW_REMOTE_DB === "1",
  };
  for (const arg of argv) {
    const [k, v] = arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, ""];
    if (k === "--rows") a.rows = v as Args["rows"];
    else if (k === "--only-latest") a.onlyLatest = true;
    else if (k === "--keep") a.keep = Number(v);
    else if (k === "--sent") a.sent = v as Args["sent"];
    else if (k === "--sent-price") a.sentPrice = resolve(v);
    else if (k === "--sent-stock") a.sentStock = resolve(v);
    else if (k === "--sent-dir") a.sentDir = resolve(v);
    else if (k === "--json") a.json = resolve(v);
    else if (k === "--allow-remote") a.allowRemote = true;
    else if (k.startsWith("--")) throw new Error(`unknown option ${k}`);
    else a.paths.push(resolve(arg.replace(/^~(?=$|\/)/, homedir())));
  }
  return a;
}

function expandPaths(paths: string[]): string[] {
  const list = paths.length ? paths : [join(homedir(), "Downloads")];
  const files: string[] = [];
  for (const p of list) {
    if (!existsSync(p)) throw new Error(`path not found: ${p}`);
    if (statSync(p).isDirectory()) {
      for (const f of readdirSync(p)) if (/AssortmentErrors.*\.xlsx$/i.test(f) && !f.startsWith("~$")) files.push(join(p, f));
    } else files.push(p);
  }
  const key = (f: string) => reportDateFromFileName(f)?.getTime() ?? statSync(f).mtimeMs;
  return [...new Set(files)].sort((x, y) => key(x) - key(y));
}

function describeDb(url: string): { label: string; local: boolean } {
  try {
    const u = new URL(url);
    const host = u.hostname;
    const local = ["127.0.0.1", "localhost", "::1", "[::1]"].includes(host);
    return { label: `${host}:${u.port || "5432"}${u.pathname}`, local };
  } catch {
    return { label: "(unparseable url)", local: false };
  }
}

const pad = (s: string | number, n: number, right = false) => {
  const t = String(s);
  return right ? t.padStart(n) : t.padEnd(n);
};
const nf = (n: number) => n.toLocaleString("en-US");

function printMatrix(summary: StoredReportSummary, topSuppliers = 12) {
  const matrix = supplierCodeMatrix(summary.bySupplierCode).slice(0, topSuppliers);
  const codes = Object.entries(summary.byCode)
    .sort((a, b) => b[1] - a[1])
    .map(([c]) => c);
  const widths = codes.map((c) => Math.max(c.length, 7));
  console.log(
    pad("supplier", 9) + pad("keys", 9, true) + pad("rows", 9, true) + codes.map((c, i) => pad(c, widths[i] + 1, true)).join("")
  );
  for (const m of matrix) {
    console.log(
      pad(m.supplier, 9) +
        pad(nf(summary.keysBySupplier[m.supplier] ?? 0), 9, true) +
        pad(nf(m.total), 9, true) +
        codes.map((c, i) => pad(m.codes[c] ? nf(m.codes[c]) : ".", widths[i] + 1, true)).join("")
    );
  }
  const others = supplierCodeMatrix(summary.bySupplierCode).length - matrix.length;
  if (others > 0) console.log(`(+${others} other suppliers)`);
  console.log(
    pad("TOTAL", 9) +
      pad(nf(summary.distinctProviderKeys), 9, true) +
      pad(nf(summary.errorRows), 9, true) +
      codes.map((c, i) => pad(nf(summary.byCode[c] ?? 0), widths[i] + 1, true)).join("")
  );
}

function pickArchivedFile(dir: string, prefix: string, around: Date | null): string | null {
  if (!existsSync(dir)) return null;
  const re = new RegExp(`^${prefix}.*Processed_On_(\\d{4})\\.(\\d{2})\\.(\\d{2})\\.(\\d{2})(\\d{2})(\\d{2})\\.csv$`);
  let best: { f: string; d: number } | null = null;
  for (const f of readdirSync(dir)) {
    const m = re.exec(f);
    if (!m) continue;
    const d = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
    const dist = around ? Math.abs(d - around.getTime()) : -d;
    if (!best || dist < best.d) best = { f, d: dist };
  }
  return best ? join(dir, best.f) : null;
}

function printCross(x: CrossCheckResult, sentLabel: string) {
  console.log(`sent source: ${sentLabel}`);
  console.log(`  feed rows: price=${nf(x.priceRows)} stock=${nf(x.stockRows)} (stock>0: ${nf(x.totalStockPositive)})`);
  console.log(`  reported ProviderKeys:                    ${nf(x.reportedKeys)}`);
  console.log(`    sent (in price feed):                   ${nf(x.reportedAndSent)}`);
  console.log(`      with stock>0 (REAL blockers):         ${nf(x.reportedSentWithStock)}`);
  console.log(`      stock 0:                              ${nf(x.reportedSentStockZero)}`);
  console.log(`      no stock row:                         ${nf(x.reportedSentNoStockRow)}`);
  console.log(`    NOT in our feeds any more (stale):      ${nf(x.reportedNotSent)}`);
  console.log(`  sent stock>0 + priced, ABSENT from report: ${nf(x.liveProbable)}  (live-probable / unknown)`);
  console.log(`  stock>0 WITHOUT price row (not assortment): ${nf(x.stockWithoutPrice)}`);
  const sup = Object.entries(x.bySupplier).sort((a, b) => b[1].reported + b[1].liveProbable - (a[1].reported + a[1].liveProbable));
  console.log(
    "  " + pad("supplier", 9) + ["reported", "sent", "sent+stock", "stale", "liveProb"].map((h) => pad(h, 11, true)).join("")
  );
  for (const [s, v] of sup.slice(0, 12)) {
    console.log(
      "  " +
        pad(s, 9) +
        [v.reported, v.reportedSent, v.reportedSentWithStock, v.stale, v.liveProbable].map((n) => pad(nf(n), 11, true)).join("")
    );
  }
  const rg = x.restrictedGtin;
  console.log(
    `  restricted-GS1 GTINs in price feed (mod-10 valid, Galaxus rejects): ${nf(rg.sent)}  reported ${nf(rg.reported)}  NOT reported ${nf(rg.notReported)}`
  );
  console.log(
    "    " +
      Object.entries(rg.byBucket)
        .sort((a, b) => b[1].sent - a[1].sent)
        .slice(0, 10)
        .map(([b, c]) => `${b}=${nf(c.sent)}(${nf(c.reported)} rep.)`)
        .join("  ")
  );
  const blockers = Object.entries(x.blockersByCode).sort((a, b) => b[1] - a[1]);
  if (blockers.length) console.log("  blockers among sent+stock>0: " + blockers.map(([c, n]) => `${c}=${nf(n)}`).join(" "));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const url = process.env.GALAXUS_AUDIT_DATABASE_URL || process.env.DATABASE_URL || "";
  if (!url) throw new Error("set GALAXUS_AUDIT_DATABASE_URL (or DATABASE_URL). No .env is read on purpose.");
  const db = describeDb(url);
  console.log(`DB: ${db.label}  (${db.local ? "LOCAL" : "REMOTE"})`);
  if (!db.local && !args.allowRemote) {
    throw new Error(`refusing non-local database ${db.label}. Use a throwaway local Postgres, or pass --allow-remote.`);
  }
  const prisma = new PrismaClient({ datasources: { db: { url } }, log: ["error"] });

  try {
    let files = expandPaths(args.paths);
    if (!files.length) throw new Error("no *_AssortmentErrors.xlsx file found");
    if (args.onlyLatest) files = files.slice(-1);
    const rowsMode = args.rows ?? (files.length === 1 ? "all" : "latest");
    console.log(`files: ${files.length}  rows=${rowsMode}  keep=${args.keep}`);

    const dbMax = await prisma.galaxusPortalReport.aggregate({ _max: { reportDate: true } });
    const outcomes: ImportOutcome[] = [];
    let prev: { reportId: string; reportDate: Date | null; keys: ReadonlySet<string> } | null = null;

    for (let i = 0; i < files.length; i += 1) {
      const f = files[i];
      const fileDate = reportDateFromFileName(f);
      const isNewest = i === files.length - 1 && (!dbMax._max.reportDate || !fileDate || fileDate >= dbMax._max.reportDate);
      const storeRows = rowsMode === "all" || (rowsMode === "latest" && isNewest);
      const t0 = Date.now();
      const out = await importAssortmentErrorsFile(prisma, f, {
        source: args.paths.length === 1 && !statSync(args.paths[0]).isDirectory() ? "UPLOAD" : "FOLDER",
        storeRows,
        previous: prev,
        collectKeyCodes: isNewest,
      });
      outcomes.push(out);
      if (out.status === "exists") {
        console.log(`= ${pad(out.fileName, 44)} already imported (sha256 ${out.sha256.slice(0, 10)})`);
        prev = null;
      } else {
        const d = out.summary.delta;
        console.log(
          `+ ${pad(out.fileName, 44)} ${pad(nf(out.rowCount), 8, true)} rows ${pad(nf(out.summary.distinctProviderKeys), 8, true)} keys` +
            `  rows ${out.rowsStored ? "stored" : "summary-only"}` +
            (d ? `  Δ new ${nf(d.newCount)} / resolved ${nf(d.resolvedCount)}` : `  Δ n/a (${out.summary.deltaSkippedReason ?? "-"})`) +
            `  ${((Date.now() - t0) / 1000).toFixed(1)}s`
        );
        prev = { reportId: out.reportId, reportDate: out.reportDate, keys: out.providerKeys };
      }
    }

    if (args.keep > 0) {
      const pr = await pruneOldReportRows(prisma, args.keep);
      if (pr.prunedReports.length) console.log(`retention: pruned error rows of ${pr.prunedReports.length} report(s), ${nf(pr.deletedRows)} rows`);
    }

    // latest report (from DB)
    const latest = await prisma.galaxusPortalReport.findFirst({ orderBy: { reportDate: "desc" } });
    if (!latest) throw new Error("no report in DB");
    const summary = latest.summaryJson as unknown as StoredReportSummary;
    console.log(`\n=== latest report: ${latest.fileName}  date=${latest.reportDate?.toISOString()}  rows=${nf(latest.rowCount)}  stored=${latest.rowsStored} ===`);
    console.log(`distinct ProviderKeys with >=1 error: ${nf(summary.distinctProviderKeys)}  distinct GTIN: ${nf(summary.distinctGtins)}`);

    console.log("\n--- supplier x errorCode (error rows) ---");
    printMatrix(summary);

    console.log("\n--- top 20 error titles ---");
    for (const [title, n] of summary.topTitles.slice(0, 20)) {
      console.log(`${pad(nf(n), 9, true)}  ${pad(summary.titleCode[title] ?? "?", 17)} ${title}`);
    }

    if (summary.delta) {
      const d = summary.delta;
      console.log(`\n--- delta vs previous (${d.previousReportDate?.slice(0, 16) ?? "?"}) ---`);
      console.log(`keys: ${nf(d.previousCount)} -> ${nf(d.currentCount)}  new ${nf(d.newCount)}  resolved ${nf(d.resolvedCount)}  persistent ${nf(d.persistentCount)}`);
      console.log(`new by supplier:      ${JSON.stringify(d.newBySupplier)}`);
      console.log(`resolved by supplier: ${JSON.stringify(d.resolvedBySupplier)}`);
      console.log(`new sample: ${d.newSample.slice(0, 8).join(", ")}`);
      console.log(`resolved sample: ${d.resolvedSample.slice(0, 8).join(", ")}`);
    } else console.log(`\n--- delta: n/a (${summary.deltaSkippedReason ?? "no previous"}) ---`);

    // cross-check
    let cross: CrossCheckResult | null = null;
    let sentLabel = "none";
    if (args.sent !== "none") {
      const keyCodes =
        (outcomes.at(-1) as { keyCodes?: Map<string, string[]> | null } | undefined)?.keyCodes ??
        (latest.rowsStored ? await loadKeyCodesFromDb(prisma, latest.id) : null);
      if (!keyCodes) {
        console.log("\n--- cross-check skipped: latest report rows not stored ---");
      } else {
        const dir = args.sentDir ?? join(homedir(), "Downloads");
        const priceCsv = args.sentPrice ?? (args.sent !== "db" ? pickArchivedFile(dir, "PriceData_", latest.reportDate) : null);
        const stockCsv = args.sentStock ?? (args.sent !== "db" ? pickArchivedFile(dir, "StockData_", latest.reportDate) : null);
        const acc = new SentAccumulator(new Set(keyCodes.keys()));
        if (args.sent !== "db" && (priceCsv || stockCsv)) {
          console.log(`\n--- cross-check (archived feed files) ---`);
          console.log(`stock: ${stockCsv ?? "-"}\nprice: ${priceCsv ?? "-"}`);
          await scanArchivedFeedFiles({ stockCsv, priceCsv }, acc);
          sentLabel = "archived feed files";
        } else if (args.sent === "db" || args.sent === "auto") {
          const n = await prisma.galaxusFeedOfferSnapshot.count().catch(() => 0);
          if (n > 0) {
            console.log(`\n--- cross-check (DB snapshots, SELECT only) ---`);
            await scanDbSnapshots(prisma, acc);
            sentLabel = "GalaxusFeed*Snapshot tables";
          }
        }
        if (acc.priceRows + acc.stockRows === 0) {
          console.log("\n--- cross-check NOT run: no archived feed file and snapshot tables empty/unreachable ---");
        } else {
          cross = computeCrossCheck(keyCodes, acc);
          printCross(cross, sentLabel);
        }
      }
    }

    // history
    const history = await prisma.galaxusPortalReport.findMany({
      orderBy: { reportDate: "asc" },
      select: { fileName: true, reportDate: true, rowCount: true, rowsStored: true, summaryJson: true },
    });
    console.log("\n--- history ---");
    for (const h of history) {
      const s = h.summaryJson as unknown as StoredReportSummary | null;
      console.log(
        `${pad(h.fileName.slice(0, 15), 16)} rows ${pad(nf(h.rowCount), 8, true)} keys ${pad(nf(s?.distinctProviderKeys ?? 0), 8, true)}` +
          `  Δnew ${pad(s?.delta ? nf(s.delta.newCount) : "-", 7, true)} Δres ${pad(s?.delta ? nf(s.delta.resolvedCount) : "-", 7, true)}  ${h.rowsStored ? "rows" : "summary"}`
      );
    }

    if (args.json) {
      writeFileSync(args.json, JSON.stringify({ db: db.label, latest: { id: latest.id, fileName: latest.fileName, summary }, cross, history }, null, 2));
      console.log(`\njson written: ${args.json}`);
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(`ERROR: ${err instanceof Error ? err.message : err}`);
  process.exit(1);
});
