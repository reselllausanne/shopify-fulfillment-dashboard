/**
 * Which StockX accounts the server operates.
 *
 * Two browser profiles exist on the VPS: "default" (the old dashboard/Shopify login, token file
 * `.data/stockx-token.json`) and "galaxus" (`.data/stockx-token-galaxus.json`). Since 2026-11-27
 * every purchase runs on the galaxus account and on 2026-12-10 Théo confirmed the business uses a
 * single StockX account. The default profile has had no valid bearer since 2026-12-07 23:32: each
 * hourly pass still spent ~8 min trying to remint it behind Cloudflare Turnstile, exited with
 * "refresh failed" and alerted on a retired login.
 *
 * `STOCKX_ACCOUNTS` (comma list) restores the old two-account behaviour: `default,galaxus`.
 */
export type StockxAccountName = "default" | "galaxus";

export function parseStockxAccounts(raw: string | null | undefined): StockxAccountName[] {
  const out: StockxAccountName[] = [];
  for (const part of String(raw ?? "").split(",")) {
    const a = part.trim().toLowerCase();
    let name: StockxAccountName | null = null;
    if (a === "galaxus") name = "galaxus";
    else if (a === "default" || a === "shopify" || a === "dashboard") name = "default";
    else if (a === "both" || a === "all") {
      for (const n of ["default", "galaxus"] as const) if (!out.includes(n)) out.push(n);
      continue;
    }
    if (name && !out.includes(name)) out.push(name);
  }
  return out.length > 0 ? out : ["galaxus"];
}

export function activeStockxAccounts(env: NodeJS.ProcessEnv = process.env): StockxAccountName[] {
  return parseStockxAccounts(env.STOCKX_ACCOUNTS);
}

export function isStockxAccountActive(
  account: StockxAccountName,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return activeStockxAccounts(env).includes(account);
}

/** The account whose bearer drives passes that take a single token (AWB sync, Shopify sweep alerts). */
export function primaryStockxAccount(env: NodeJS.ProcessEnv = process.env): StockxAccountName {
  const list = activeStockxAccounts(env);
  return list.includes("galaxus") ? "galaxus" : list[0]!;
}
