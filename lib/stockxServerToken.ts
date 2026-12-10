import fs from "node:fs/promises";
import { isStockxAccountActive } from "@/lib/stockxAccounts";
import path from "node:path";
import {
  GALAXUS_STOCKX_TOKEN_FILE,
  readGalaxusStockxToken,
  sanitizeStockxBearerToken,
} from "@/lib/stockxGalaxusAuth";

export const DASHBOARD_STOCKX_TOKEN_FILE = path.join(
  process.cwd(),
  ".data",
  "stockx-token.json"
);

type TokenFilePayload = {
  token: string;
  updatedAt: string;
};

function normalizeToken(raw: string | null | undefined): string | null {
  return sanitizeStockxBearerToken(raw);
}

function decodeJwtPayload(token: string): Record<string, any> | null {
  try {
    const payload = token.split(".")[1] || "";
    const normalized = payload.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
    return JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
  } catch {
    return null;
  }
}

export function stockxTokenExpiresAt(token: string): Date | null {
  const exp = decodeJwtPayload(token)?.exp;
  return typeof exp === "number" ? new Date(exp * 1000) : null;
}

export async function writeServerStockxToken(
  token: string,
  tokenFile = DASHBOARD_STOCKX_TOKEN_FILE
): Promise<void> {
  const normalized = normalizeToken(token);
  if (!normalized) throw new Error("Invalid StockX token");
  await fs.mkdir(path.dirname(tokenFile), { recursive: true });
  const payload: TokenFilePayload = {
    token: normalized,
    updatedAt: new Date().toISOString(),
  };
  await fs.writeFile(tokenFile, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
}

/**
 * Scheduled jobs have no browser to paste from, so they fall back to whichever stored bearer is
 * still inside its (12h) validity window: the dashboard file first, then the Galaxus one.
 */
export async function readServerStockxToken(): Promise<{
  token: string;
  source: "dashboard" | "galaxus";
  expiresAt: Date | null;
} | null> {
  // Single-account mode (lib/stockxAccounts.ts): the galaxus bearer is the primary one; the
  // dashboard file is only consulted first when STOCKX_ACCOUNTS still lists "default".
  const order: Array<{ source: "dashboard" | "galaxus"; file: string }> = isStockxAccountActive("default")
    ? [
        { source: "dashboard", file: DASHBOARD_STOCKX_TOKEN_FILE },
        { source: "galaxus", file: GALAXUS_STOCKX_TOKEN_FILE },
      ]
    : [
        { source: "galaxus", file: GALAXUS_STOCKX_TOKEN_FILE },
        { source: "dashboard", file: DASHBOARD_STOCKX_TOKEN_FILE },
      ];
  for (const entry of order) {
    const token = await readGalaxusStockxToken(entry.file);
    if (token) return { token, source: entry.source, expiresAt: stockxTokenExpiresAt(token) };
  }
  return null;
}
