/**
 * The GOAT buying history, read from the server: GOAT blocks plain requests, so a headless Chromium (new
 * headless mode) goes through one of our residential proxies with the session in .data/goat-session.json.
 * The session lasts 30 days; scripts/goat-chrome-session.py copies a new one from the Mac's Chrome.
 */
import fs from "node:fs";
import path from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { nextStockxPlaywrightProxy } from "@/lib/stockxPlaywrightProxy";

export const GOAT_SESSION_FILE = path.join(process.cwd(), ".data", "goat-session.json");

export class GoatSessionExpired extends Error {
  constructor() {
    super("Session GOAT expirée : se reconnecter à goat.com dans Chrome puis python3 scripts/goat-chrome-session.py --push resell-vps");
  }
}

/** When the session stops working (the "jwt" cookie), if the file says so. */
export function goatSessionExpiry(file = GOAT_SESSION_FILE): Date | null {
  try {
    const cookies = (JSON.parse(fs.readFileSync(file, "utf8")) as { cookies?: Array<{ name: string; domain: string; expires?: number }> }).cookies ?? [];
    const jwt = cookies.find((c) => c.name === "jwt" && c.domain.endsWith("goat.com"));
    return jwt?.expires && jwt.expires > 0 ? new Date(jwt.expires * 1000) : null;
  } catch {
    return null;
  }
}

/** A browser on our GOAT account, through one of our proxies. The caller closes it. */
export async function openGoatBrowser(): Promise<{ browser: Browser; page: Page }> {
  const proxy = nextStockxPlaywrightProxy();
  const browser = await chromium.launch({ headless: true, channel: "chromium", args: ["--disable-blink-features=AutomationControlled"], ...(proxy ? { proxy: { server: proxy.server, username: proxy.username, password: proxy.password } } : {}) });
  try {
    const major = browser.version().split(".")[0];
    const context = await browser.newContext({ storageState: GOAT_SESSION_FILE, serviceWorkers: "block", locale: "fr-CH", viewport: { width: 1280, height: 1000 }, userAgent: `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36` });
    return { browser, page: await context.newPage() };
  } catch (err) {
    await browser.close();
    throw err;
  }
}

async function readOnce(): Promise<Record<string, unknown>[]> {
  const { browser, page } = await openGoatBrowser();
  try {
    // Proxy traffic is paid: nothing but the page and its scripts.
    await page.route("**/*", (r) => (["image", "media", "font", "stylesheet"].includes(r.request().resourceType()) ? r.abort() : r.continue()));
    await page.goto("https://www.goat.com/account/orders", { waitUntil: "domcontentloaded", timeout: 60_000 }).catch(() => null);
    await page.waitForTimeout(12_000);
    const all: Record<string, unknown>[] = [];
    const seen = new Set<unknown>();
    for (let n = 1; n <= 20; n++) {
      const r = await page.evaluate(async (i) => {
        const res = await fetch(`/web-api/v1/orders?filter=buy&page=${i}`, { headers: { accept: "application/json" }, credentials: "include" });
        return { status: res.status, text: await res.text() };
      }, n);
      if (r.status === 401) throw new GoatSessionExpired();
      if (r.status !== 200) throw new Error(`GOAT a répondu ${r.status}`);
      const list = ((JSON.parse(r.text) as { orders?: Record<string, unknown>[] }).orders ?? []).filter((o) => !seen.has(o.id));
      if (!list.length) break;
      for (const o of list) seen.add(o.id);
      all.push(...list);
    }
    return all;
  } finally {
    await browser.close();
  }
}

/** Three proxies at most: a blocked exit is common, an expired session is final. */
export async function readGoatOrders(tries = 3): Promise<Record<string, unknown>[]> {
  for (let i = 1; ; i++) {
    try {
      return await readOnce();
    } catch (err) {
      if (err instanceof GoatSessionExpired || i >= tries) throw err;
    }
  }
}
