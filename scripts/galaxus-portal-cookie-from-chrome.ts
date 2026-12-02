/**
 * Refresh ~/.galaxus-portal-cookie from the Chrome you are ALREADY logged in with (macOS only).
 *
 *   npx tsx scripts/galaxus-portal-cookie-from-chrome.ts            # or: npm run galaxus:portal:cookie
 *
 * What it does (your own session, local machine, nothing leaves it):
 *  1. copies Chrome's cookie database to a private temp dir (your tabs are never touched);
 *  2. asks the macOS Keychain for "Chrome Safe Storage" (macOS may show an approval prompt: allow it);
 *  3. decrypts ONLY cookies valid for partner.galaxus.ch (host partner.galaxus.ch or .galaxus.ch);
 *  4. writes the `Cookie:` header value to $GALAXUS_PORTAL_COOKIE_FILE (default ~/.galaxus-portal-cookie, chmod 600).
 * Values are never printed. The file must stay outside the repo.
 *
 * Env: CHROME_PROFILE (e.g. "Profile 1"; default: the profile with the freshest partner cookies),
 *      GALAXUS_PORTAL_COOKIE_FILE.
 */
import { spawnSync } from "node:child_process";
import { createDecipheriv, pbkdf2Sync } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const CHROME_DIR = join(homedir(), "Library/Application Support/Google/Chrome");
const OUT = (process.env.GALAXUS_PORTAL_COOKIE_FILE || join(homedir(), ".galaxus-portal-cookie")).replace(/^~(?=$|\/)/, homedir());
/** analytics/marketing cookies: not needed, and they push the header past server limits (~8 KB) */
const SKIP_COOKIE = /^(FP[A-Z]+|_ga.*|_gcl_.*|_fbp|_pin_unauth|uet_.*|_derived_epik|\.consent)$/;
const HOSTS = ["partner.galaxus.ch", ".partner.galaxus.ch", ".galaxus.ch", "galaxus.ch"];

type Row = { host: string; name: string; path: string; enc: Buffer; expiresUnix: number };

function sqlite(db: string, sql: string): string {
  const r = spawnSync("sqlite3", ["-readonly", "-separator", "\t", db, sql], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`sqlite3 failed: ${(r.stderr || "").trim().slice(0, 200)}`);
  return r.stdout;
}

function candidateProfiles(): string[] {
  if (process.env.CHROME_PROFILE) return [process.env.CHROME_PROFILE];
  return readdirSync(CHROME_DIR).filter((d) => d === "Default" || /^Profile \d+$/.test(d));
}

function cookieDbPath(profile: string): string | null {
  for (const rel of ["Network/Cookies", "Cookies"]) {
    const p = join(CHROME_DIR, profile, rel);
    if (existsSync(p)) return p;
  }
  return null;
}

function copyDb(src: string, dir: string): string {
  const dst = join(dir, "Cookies");
  copyFileSync(src, dst);
  for (const ext of ["-wal", "-shm"]) if (existsSync(src + ext)) copyFileSync(src + ext, dst + ext);
  return dst;
}

function readRows(db: string): { rows: Row[]; metaVersion: number } {
  const hostList = HOSTS.map((h) => `'${h}'`).join(",");
  const out = sqlite(
    db,
    `select host_key, name, path, hex(encrypted_value), cast(expires_utc/1000000-11644473600 as integer) from cookies where host_key in (${hostList})`
  );
  const rows: Row[] = out
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [host, name, path, hex, exp] = line.split("\t");
      return { host, name, path, enc: Buffer.from(hex, "hex"), expiresUnix: Number(exp) };
    });
  const metaVersion = Number(sqlite(db, "select value from meta where key='version'").trim() || "0");
  return { rows, metaVersion };
}

function chromeKey(): Buffer {
  const r = spawnSync("security", ["find-generic-password", "-w", "-s", "Chrome Safe Storage"], { encoding: "utf8" });
  if (r.status !== 0) throw new Error("Keychain refused 'Chrome Safe Storage' (approval prompt denied or item missing)");
  return pbkdf2Sync(r.stdout.trim(), "saltysalt", 1003, 16, "sha1");
}

function decrypt(enc: Buffer, key: Buffer, metaVersion: number): string | null {
  if (enc.length === 0) return "";
  const tag = enc.subarray(0, 3).toString("latin1");
  if (tag !== "v10" && tag !== "v11") return enc.toString("utf8"); // unencrypted legacy
  try {
    const d = createDecipheriv("aes-128-cbc", key, Buffer.alloc(16, 0x20));
    let buf = Buffer.concat([d.update(enc.subarray(3)), d.final()]);
    if (metaVersion >= 24 && buf.length >= 32) buf = buf.subarray(32); // sha256(host) prefix since Chrome 130
    return buf.toString("utf8");
  } catch {
    return null;
  }
}

function main() {
  if (process.platform !== "darwin") throw new Error("macOS only");
  const tmp = mkdtempSync(join(tmpdir(), "gxc-"));
  chmodSync(tmp, 0o700);
  try {
    let best: { profile: string; db: string; count: number; freshest: number } | null = null;
    for (const profile of candidateProfiles()) {
      const src = cookieDbPath(profile);
      if (!src) continue;
      const sub = mkdtempSync(join(tmp, "p-"));
      const db = copyDb(src, sub);
      const { rows } = readRows(db);
      const live = rows.filter((r) => r.expiresUnix <= 0 || r.expiresUnix > Date.now() / 1000);
      const freshest = Math.max(0, ...live.map((r) => r.expiresUnix));
      if (live.length && (!best || live.length > best.count)) best = { profile, db, count: live.length, freshest };
    }
    if (!best) throw new Error("no partner.galaxus.ch / .galaxus.ch cookie found in any Chrome profile (not logged in, or CHROME_PROFILE wrong)");
    const { rows, metaVersion } = readRows(best.db);
    const key = chromeKey();
    const now = Date.now() / 1000;
    const pairs = new Map<string, string>();
    let failed = 0;
    // more specific host/path first so they win on duplicates
    const sorted = rows
      .filter((r) => r.expiresUnix <= 0 || r.expiresUnix > now)
      .filter((r) => r.path === "/" || r.path === "")
      .sort((a, b) => Number(b.host.includes("partner")) - Number(a.host.includes("partner")));
    for (const r of sorted) {
      const v = decrypt(r.enc, key, metaVersion);
      if (v === null) {
        failed += 1;
        continue;
      }
      if (SKIP_COOKIE.test(r.name)) continue;
      if (!pairs.has(r.name)) pairs.set(r.name, v);
    }
    if (!pairs.size) throw new Error(`could not decrypt any cookie (${failed} failed)`);
    writeFileSync(OUT, [...pairs].map(([k, v]) => `${k}=${v}`).join("; ") + "\n", { mode: 0o600 });
    chmodSync(OUT, 0o600);
    console.log(`cookie file refreshed: ${OUT} (${pairs.size} cookies from Chrome "${best.profile}", ${failed} undecryptable, chmod 600)`);
    console.log(`names: ${[...pairs.keys()].join(", ")}`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

try {
  main();
} catch (e) {
  console.error(`ERROR: ${e instanceof Error ? e.message : e}`);
  process.exit(1);
}
