/**
 * Every call the packing desk makes to a channel route carries the warehouse marker (header + body), so the
 * channel routes can tell it from /scan: while WAREHOUSE_SHIP_LIVE is not "1" they answer `{ ok: true, shadow: true }`
 * and write nothing outside (no Shopify fulfillment, no Swiss Post label, no Galaxus/Decathlon shipment).
 * /scan never sends it.
 */

export const WAREHOUSE_ORIGIN = "warehouse";
export const ORIGIN_HEADER = "x-resell-origin";

/** The request with the marker: the header always, `origin` in a JSON body (a body is made for a bodiless POST). */
export function markInit(init: RequestInit = {}): RequestInit {
  const headers = new Headers(init.headers ?? {});
  headers.set(ORIGIN_HEADER, WAREHOUSE_ORIGIN);
  const method = String(init.method ?? "GET").toUpperCase();
  if (method === "GET" || method === "HEAD") return { ...init, headers };
  let body = init.body;
  if (body == null) {
    body = JSON.stringify({ origin: WAREHOUSE_ORIGIN });
    headers.set("content-type", "application/json");
  } else if (typeof body === "string") {
    try {
      const parsed: unknown = JSON.parse(body);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = JSON.stringify({ ...(parsed as Record<string, unknown>), origin: WAREHOUSE_ORIGIN });
    } catch {
      // not JSON: the header alone carries the marker
    }
  }
  return { ...init, headers, body };
}

/** fetch, marked. */
export function whFetch(url: string, init: RequestInit = {}): Promise<Response> {
  return fetch(url, markInit(init));
}

/** The route refused to write outside: nothing left, the parcel is not shipped. */
export const isShadow = (d: unknown): boolean => Boolean(d && typeof d === "object" && (d as { shadow?: unknown }).shadow === true);

export const SHADOW_WORDS = "À blanc — rien n'est parti";
