/**
 * The supplier's shop, read with our account: .data/luxe-session.json holds its cookies (nothing else reads them).
 * Without a valid session the shop answers 401 to everything, so « logged out » never looks like « sold » (404).
 */
import fs from "node:fs";
import path from "node:path";

export const LUXE_SESSION_FILE = path.join(process.cwd(), ".data", "luxe-session.json");
export const SUPPLIER = "https://b2bstore.luxclusif.com";
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";

export class LuxeSessionDead extends Error {
  constructor(status: number) {
    super(`Session du fournisseur Luxe refusée (${status}) : se reconnecter à son site dans Chrome, puis recopier la session.`);
  }
}

/** What the supplier says of one piece now: for sale at a price, or gone. */
export type Reading = { open: true; eur: number } | { open: false };

/** Pure. Null = no usable answer (busy, broken page): try again, conclude nothing. */
export function readingOf(status: number, body: string): Reading | null {
  if (status === 401 || status === 403 || (status >= 300 && status < 400)) throw new LuxeSessionDead(status);
  if (status === 404) return { open: false };
  if (status !== 200) return null;
  try {
    const p = JSON.parse(body) as { available?: unknown; price?: unknown };
    if (typeof p.available !== "boolean") return null;
    if (!p.available) return { open: false };
    return typeof p.price === "number" && p.price > 0 ? { open: true, eur: p.price / 100 } : null;
  } catch {
    return null;
  }
}

export function supplierReader(file = LUXE_SESSION_FILE): (handle: string) => Promise<Reading | null> {
  const cookies = JSON.parse(fs.readFileSync(file, "utf8")) as Array<{ name: string; value: string }>;
  const cookie = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
  return async (handle) => {
    try {
      const res = await fetch(`${SUPPLIER}/products/${encodeURIComponent(handle)}.js`, { headers: { cookie, "user-agent": UA, accept: "application/json" }, redirect: "manual", signal: AbortSignal.timeout(20_000) });
      return readingOf(res.status, await res.text());
    } catch (err) {
      if (err instanceof LuxeSessionDead) throw err;
      return null;
    }
  };
}
