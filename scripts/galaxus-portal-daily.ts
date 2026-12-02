/**
 * Galaxus publication audit - daily run (LOCAL): download the fresh "Assortment errors" export,
 * import it (idempotent, keep 3), print the compare summary (errors vs what we send).
 *
 *   export GALAXUS_PORTAL_COOKIE='<Cookie header, expires>'                # never committed, never logged
 *   export GALAXUS_AUDIT_DATABASE_URL='postgresql://…@127.0.0.1:54329/galaxus_audit_dev?schema=public'
 *   export GALAXUS_PORTAL_TRIGGER_FILE=~/.galaxus-portal-trigger.json       # captured POST (see docs), outside the repo
 *   npm run galaxus:audit:daily
 *
 * Options:
 *   --import-only            skip the download, import the newest *_AssortmentErrors.xlsx of --dir (default .data/galaxus-portal)
 *   --file-path=<path>       download this known report instead of triggering one
 *   --use-listed             download the newest file the page already lists (no trigger)
 *   --dir=<dir>              data dir (default .data/galaxus-portal, git-ignored)
 *   --no-feeds               do not fetch the archived Price/Stock feeds (cross-check then uses ~/Downloads files)
 *   any other --x=y          forwarded to the importer (e.g. --json=out.json --sent=none)
 *
 * Optional env for the "what we send" side: GALAXUS_PORTAL_PRICE_GUID, GALAXUS_PORTAL_STOCK_GUID
 * (DataSourceGuid from `galaxus-portal-download.ts feeds`) -> latest archived PriceData/StockData are fetched.
 * If the download fails, the script says why and exits 2; a manual Excel in --dir can still be imported with --import-only.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const argv = process.argv.slice(2);
const flag = (n: string) => argv.includes(`--${n}`);
const opt = (n: string) => argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3) ?? null;
const OWN = new Set(["--import-only", "--use-listed", "--no-feeds"]);
const OWN_PREFIX = ["--dir=", "--file-path="];

const dir = resolve((opt("dir") ?? ".data/galaxus-portal").replace(/^~(?=$|\/)/, homedir()));
mkdirSync(dir, { recursive: true });
const tsx = ["tsx"];

function run(script: string, args: string[], capture: boolean) {
  const r = spawnSync("npx", [...tsx, script, ...args], {
    encoding: "utf8",
    stdio: capture ? ["inherit", "pipe", "inherit"] : "inherit",
    env: process.env,
  });
  return r;
}

function newestReport(): string | null {
  if (!existsSync(dir)) return null;
  const files = readdirSync(dir).filter((f) => /_AssortmentErrors\.xlsx$/.test(f)).sort();
  return files.length ? join(dir, files[files.length - 1]) : null;
}

function main(): number {
  let file: string | null = null;
  if (flag("import-only")) {
    file = newestReport();
    if (!file) {
      console.error(`no *_AssortmentErrors.xlsx in ${dir}`);
      return 2;
    }
  } else {
    const dl: string[] = ["errors", `--out=${dir}`];
    const fp = opt("file-path");
    if (fp) dl.push(`--file-path=${fp}`);
    else if (flag("use-listed")) dl.push("--use-listed");
    else {
      const trig = process.env.GALAXUS_PORTAL_TRIGGER_FILE;
      if (!trig) {
        console.error("GALAXUS_PORTAL_TRIGGER_FILE not set (captured POST body, see docs/galaxus-publication-audit.md). Alternatives: --file-path=…, --use-listed, --import-only.");
        return 2;
      }
      dl.push(`--post-body-file=${trig.replace(/^~(?=$|\/)/, homedir())}`);
    }
    console.error("== 1/3 download Assortment errors export");
    const r = run("scripts/galaxus-portal-download.ts", dl, true);
    if (r.status !== 0) {
      console.error("download FAILED (see above). Fallbacks: --file-path=…, --use-listed, or save the Excel by hand in " + dir + " and run with --import-only.");
      return 2;
    }
    file = /^FILE=(.+)$/m.exec(r.stdout ?? "")?.[1]?.trim() ?? null;
    if (!file) {
      console.error("downloader gave no FILE= line");
      return 2;
    }
  }

  let sentDirArg: string[] = [];
  if (!flag("no-feeds") && !flag("import-only")) {
    const feedDir = join(dir, "feeds");
    mkdirSync(feedDir, { recursive: true });
    let any = false;
    for (const [env, label] of [
      ["GALAXUS_PORTAL_PRICE_GUID", "price"],
      ["GALAXUS_PORTAL_STOCK_GUID", "stock"],
    ] as const) {
      const guid = process.env[env];
      if (!guid) continue;
      console.error(`== archived ${label} feed`);
      const r = run("scripts/galaxus-portal-download.ts", ["get", `--guid=${guid}`, "--latest=1", `--out=${feedDir}`], false);
      if (r.status === 0) any = true;
      else console.error(`archived ${label} feed download failed: cross-check will use older files`);
    }
    if (any) sentDirArg = [`--sent-dir=${feedDir}`];
  }

  console.error("== 2/3 import + 3/3 compare");
  const fwd = argv.filter((a) => !OWN.has(a) && !OWN_PREFIX.some((p) => a.startsWith(p)));
  const imp = run("scripts/galaxus-portal-report-import.ts", [file!, "--rows=all", "--keep=3", ...sentDirArg, ...fwd], false);
  return imp.status ?? 1;
}

process.exit(main());
