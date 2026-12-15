/**
 * Eurosender (https://api.eurosender.com/docs): labels for Shopify orders leaving Switzerland.
 * Creating an order costs money — callers must hold the fulfill attempt lock first.
 * Terms: DAP (the customer pays import VAT), goods made in Vietnam.
 */

import { shopifyGraphQL } from "@/lib/shopifyAdmin";
import { toShopifyOrderGid } from "@/app/lib/swissPostCustomerTracking";
import { cropEurosenderLabel } from "@/lib/labelFit";

const BASE_URL = () => process.env.EUROSENDER_BASE_URL || "https://api.eurosender.com";

/** Off unless explicitly enabled; Switzerland and Liechtenstein stay on Swiss Post. */
export function shouldShipWithEurosender(countryCode: string | null | undefined): boolean {
  const country = String(countryCode || "").trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(country) || country === "CH" || country === "LI") return false;
  return process.env.EUROSENDER_ENABLE === "1" && Boolean(process.env.EUROSENDER_API_KEY);
}

export function customsHsCode(title: string): string {
  const t = title.toLowerCase();
  if (/\b(hoodie|t-?shirt|tee|sweat|jacket|pants|shorts|cap|beanie|bag|backpack|socks?|figure|bearbrick)\b/.test(t)) {
    throw new Error(`Not a shoe, ship it by hand in Eurosender: ${title}`);
  }
  if (/\b(slides?|foam|crocs|clogs?|sandals?)\b/.test(t)) return "640299";
  if (/\b(knit|primeknit|flyknit|mesh|canvas|converse|vans)\b/.test(t)) return "640411";
  return "640399";
}

export type ShippedLine = { title: string; quantity: number; unitValue: number; currency: string };

/** What the customer really paid per pair, shipping excluded, in the currency they paid. */
export async function fetchShippedLines(
  orderId: string,
  units: Array<{ lineItemId: string; quantity: number }>
): Promise<ShippedLine[]> {
  const { data, errors } = await shopifyGraphQL<{
    order: {
      lineItems: {
        nodes: Array<{
          id: string;
          title: string;
          discountedUnitPriceAfterAllDiscountsSet: {
            presentmentMoney: { amount: string; currencyCode: string };
          };
        }>;
      };
    } | null;
  }>(
    `query EurosenderLines($orderId: ID!) { order(id: $orderId) { lineItems(first: 250) { nodes {
      id title discountedUnitPriceAfterAllDiscountsSet { presentmentMoney { amount currencyCode } } } } } }`,
    { orderId: toShopifyOrderGid(orderId) }
  );
  if (errors?.length) throw new Error(`Shopify errors: ${JSON.stringify(errors)}`);
  const byId = new Map((data?.order?.lineItems.nodes ?? []).map((n) => [n.id, n]));
  return units.map((u) => {
    const line = byId.get(u.lineItemId);
    if (!line) throw new Error(`Line not found on order: ${u.lineItemId}`);
    const money = line.discountedUnitPriceAfterAllDiscountsSet.presentmentMoney;
    return {
      title: line.title,
      quantity: u.quantity,
      unitValue: Number(money.amount),
      currency: money.currencyCode,
    };
  });
}

export type EurosenderRecipient = {
  name?: string | null;
  street?: string | null;
  zip?: string | null;
  city?: string | null;
  country?: string | null;
  phone?: string | null;
  email?: string | null;
};

/** Where the courier collects the parcels: the Shopify location the website sells from. */
export type PickupPlace = { name: string | null; street: string; zip: string; city: string };

let pickupCache: { at: number; place: PickupPlace } | null = null;

/** The address of the Shopify location "Website stock" (or EUROSENDER_PICKUP_LOCATION), read at most once an hour. */
export async function fetchPickupPlace(): Promise<PickupPlace> {
  if (pickupCache && Date.now() - pickupCache.at < 3_600_000) return pickupCache.place;
  const wanted = (process.env.EUROSENDER_PICKUP_LOCATION || "Website stock").trim().toLowerCase();
  const { data, errors } = await shopifyGraphQL<{
    locations: { nodes: Array<{ name: string; address: { address1: string | null; address2: string | null; zip: string | null; city: string | null; countryCode: string | null } }> };
  }>(`query EurosenderPickup { locations(first: 50) { nodes { name address { address1 address2 zip city countryCode } } } }`, {});
  if (errors?.length) throw new Error(`Shopify errors: ${JSON.stringify(errors)}`);
  const loc = (data?.locations.nodes ?? []).find((l) => l.name.trim().toLowerCase() === wanted);
  if (!loc) throw new Error(`Eurosender: Shopify location "${wanted}" not found (pickup address)`);
  if (String(loc.address.countryCode || "").toUpperCase() !== "CH") throw new Error(`Eurosender: pickup location "${loc.name}" is not in Switzerland`);
  const place: PickupPlace = {
    name: String(loc.address.address2 || "").trim() || null,
    street: required("pickup street", loc.address.address1),
    zip: required("pickup zip", loc.address.zip),
    city: required("pickup city", loc.address.city),
  };
  pickupCache = { at: Date.now(), place };
  return place;
}

function required(label: string, value: unknown): string {
  const text = String(value ?? "").trim();
  if (!text) throw new Error(`Eurosender: missing ${label}`);
  return text;
}

export function buildEurosenderOrder(input: {
  orderName: string;
  recipient: EurosenderRecipient;
  lines: ShippedLine[];
  /** Where the courier collects the parcel; without it, the company address. */
  pickup?: PickupPlace | null;
  /** YYYY-MM-DD; null lets Eurosender take the first possible day. */
  pickupDate?: string | null;
}) {
  const r = input.recipient;
  const sender = {
    name: required("SWISS_POST_CUSTOMER_NAME1", process.env.SWISS_POST_CUSTOMER_NAME1),
    street: required("SWISS_POST_CUSTOMER_STREET", process.env.SWISS_POST_CUSTOMER_STREET),
    zip: required("SWISS_POST_CUSTOMER_ZIP", process.env.SWISS_POST_CUSTOMER_ZIP),
    city: required("SWISS_POST_CUSTOMER_CITY", process.env.SWISS_POST_CUSTOMER_CITY),
    phone: required("EUROSENDER_SENDER_PHONE", process.env.EUROSENDER_SENDER_PHONE),
    email: required("EUROSENDER_SENDER_EMAIL", process.env.EUROSENDER_SENDER_EMAIL),
  };
  const to = {
    name: required("recipient name", r.name),
    street: required("recipient street", r.street),
    zip: required("recipient zip", r.zip),
    city: required("recipient city", r.city),
    country: required("recipient country", r.country).toUpperCase(),
    // Many customers leave no phone (Shopify asks none): the carrier then has ours, so the parcel never waits on it.
    phone: String(r.phone ?? "").trim() || sender.phone,
    email: required("recipient email", r.email),
  };
  const pickup = input.pickup ?? { name: null, street: sender.street, zip: sender.zip, city: sender.city };
  const pairs = input.lines.reduce((n, l) => n + l.quantity, 0);
  const value = input.lines.reduce((n, l) => n + l.unitValue * l.quantity, 0);
  const contact = (c: { name: string; phone: string; email: string }) => ({
    name: c.name,
    phone: c.phone,
    email: c.email,
  });
  return {
    shipment: {
      pickupAddress: { country: "CH", zip: pickup.zip, city: pickup.city, street: pickup.street },
      deliveryAddress: { country: to.country, zip: to.zip, city: to.city, street: to.street },
      // Today (Zurich) when it is a weekday; the time window is chosen after creation (scheduleLatestPickup).
      ...(input.pickupDate ? { pickupDate: `${input.pickupDate}T00:00:00Z` } : {}),
      independentPickup: true,
      pickupContact: contact({ ...sender, name: pickup.name || sender.name }),
      deliveryContact: contact(to),
    },
    parcels: {
      packages: [
        {
          parcelId: "A",
          quantity: 1,
          width: 25,
          height: 15 * pairs,
          length: 35,
          weight: 2 * pairs,
          content: "Sneakers",
          value: Math.max(1, Math.round(value)),
        },
      ],
    },
    serviceType: process.env.EUROSENDER_SERVICE_TYPE || "regular_plus",
    paymentMethod: "credit",
    currencyCode: "EUR",
    labelFormat: "pdf",
    orderContact: contact(sender),
    customerInternalReference: input.orderName,
    customsDeclaration: {
      contentType: "goods",
      incoterm: "DAP",
      reasonForExport: "commercial",
      currencyCode: input.lines[0]?.currency || "EUR",
      exporter: {
        type: "business",
        contact: { ...contact(sender), companyName: sender.name },
        address: { street: sender.street, zip: sender.zip, city: sender.city, country: "CH" },
      },
      importer: {
        type: "individual",
        contact: contact(to),
        address: { street: to.street, zip: to.zip, city: to.city, country: to.country },
      },
      items: input.lines.map((l) => ({
        description: `Shoes - ${l.title}`.slice(0, 100),
        hsCode: customsHsCode(l.title),
        quantity: l.quantity,
        unitWeight: 1.5,
        unitValue: l.unitValue,
        countryOfManufacture: "VN",
      })),
      invoice: { documentType: "commercial_invoice", source: "generated" },
    },
  };
}

async function call(path: string, init: { method?: string; body?: unknown; accept?: string } = {}) {
  return fetch(`${BASE_URL()}${path}`, {
    method: init.method || "GET",
    headers: {
      "x-api-key": String(process.env.EUROSENDER_API_KEY || ""),
      Accept: init.accept || "application/json",
      ...(init.body ? { "Content-Type": "application/json" } : {}),
    },
    body: init.body ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(30_000),
  });
}

async function json(res: Response): Promise<any> {
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(`Eurosender HTTP ${res.status}: ${JSON.stringify(data).slice(0, 600)}`);
  }
  return data;
}

/** Checks the payload without creating (or billing) anything. */
export async function validateEurosenderOrder(order: unknown): Promise<void> {
  await json(await call("/v1/orders/validate_creation", { method: "POST", body: order }));
}

/** Today in Zurich (YYYY-MM-DD), or null on a weekend (no same-day pickup then). */
export function todayPickupDate(now = new Date()): string | null {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Zurich", year: "numeric", month: "2-digit", day: "2-digit", weekday: "short" })
      .formatToParts(now)
      .map((p) => [p.type, p.value])
  );
  if (parts.weekday === "Sat" || parts.weekday === "Sun") return null;
  return `${parts.year}-${parts.month}-${parts.day}`;
}

/**
 * Validates the order with a pickup today; if Eurosender refuses today (too late, holiday),
 * the date is dropped and Eurosender takes the first possible day.
 */
export async function validateEurosenderOrderWithPickup<T extends { shipment: Record<string, unknown> }>(order: T): Promise<T> {
  if (!order.shipment.pickupDate) {
    await validateEurosenderOrder(order);
    return order;
  }
  try {
    await validateEurosenderOrder(order);
    return order;
  } catch (err: any) {
    console.warn("[EUROSENDER] pickup today refused, first possible day instead:", err?.message || err);
    const { pickupDate: _today, ...shipment } = order.shipment;
    const later = { ...order, shipment } as T;
    await validateEurosenderOrder(later);
    return later;
  }
}

/** The latest window among Eurosender's slots: latest end, then the latest start before it. */
export function latestPickupWindow(slots: { timeFrom?: string[]; timeTo?: string[] }): { from: string; to: string } | null {
  const to = [...(slots.timeTo ?? [])].sort().pop();
  if (!to) return null;
  const from = [...(slots.timeFrom ?? [])].filter((t) => t < to).sort().pop();
  return from ? { from, to } : null;
}

/**
 * Asks the courier to come as late as possible in the day (e.g. 16:00–18:00), so the parcel is packed
 * before pickup. If this fails, Eurosender books its default window by itself after 30 minutes.
 */
export async function scheduleLatestPickup(orderCode: string): Promise<{ from: string; to: string; date: string | null } | null> {
  try {
    const raw = await json(await call(`/v1/pickup/${encodeURIComponent(orderCode)}/availability`));
    const slots = Array.isArray(raw) ? raw[0] : raw;
    const window = latestPickupWindow(slots ?? {});
    if (!window) return null;
    const res = await call(`/v1/pickup/${encodeURIComponent(orderCode)}`, {
      method: "POST",
      body: { pickupTimeFrom: window.from, pickupTimeTo: window.to },
    });
    if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 300)}`);
    return { ...window, date: slots?.pickupDate ? String(slots.pickupDate).slice(0, 10) : null };
  } catch (err: any) {
    console.warn("[EUROSENDER] latest pickup window not booked (Eurosender default applies):", err?.message || err);
    return null;
  }
}

export async function createEurosenderOrder(order: unknown): Promise<string> {
  const data = await json(await call("/v1/orders", { method: "POST", body: order }));
  if (!data?.orderCode) throw new Error("Eurosender: no orderCode in response");
  return String(data.orderCode);
}

export type EurosenderLabel = {
  /** Only the label, cut out of Eurosender's office page (sized to the roll when printed). */
  base64: string;
  trackingNumber: string;
  trackingUrl: string | null;
  /** Commercial invoice (A4) that travels in the box for customs; null when Eurosender has none yet. */
  invoiceBase64: string | null;
};

/** The commercial invoice Eurosender generated for this order, if any. */
export async function fetchEurosenderInvoice(orderCode: string, order?: any): Promise<string | null> {
  try {
    const o = order ?? (await json(await call(`/v1/orders/${encodeURIComponent(orderCode)}`)));
    const doc = (o?.documents ?? []).find((d: any) => /invoice/i.test(String(d?.type ?? "")) && /pdf/i.test(String(d?.fileFormat ?? "pdf")));
    if (!doc?.id) return null;
    const res = await call(`/v1/orders/${encodeURIComponent(orderCode)}/documents/${encodeURIComponent(String(doc.id))}`, {
      accept: "application/pdf",
    });
    const bytes = res.ok ? Buffer.from(await res.arrayBuffer()) : null;
    return bytes && bytes.subarray(0, 4).toString() === "%PDF" ? bytes.toString("base64") : null;
  } catch (err: any) {
    console.warn("[EUROSENDER] invoice not fetched:", err?.message || err);
    return null;
  }
}

async function labelOnly(bytes: Buffer): Promise<string> {
  try {
    return Buffer.from(await cropEurosenderLabel(new Uint8Array(bytes))).toString("base64");
  } catch (err: any) {
    console.warn("[EUROSENDER] label kept uncut:", err?.message || err);
    return bytes.toString("base64");
  }
}

/** The courier produces label and tracking asynchronously; null if still not there. */
export async function waitForEurosenderLabel(
  orderCode: string,
  attempts = 15
): Promise<EurosenderLabel | null> {
  for (let i = 0; i < attempts; i += 1) {
    try {
      const order = await json(await call(`/v1/orders/${encodeURIComponent(orderCode)}`));
      const tracking = order?.parcels?.packages?.[0]?.tracking;
      if (tracking?.number) {
        const res = await call(`/v1/orders/${encodeURIComponent(orderCode)}/labels`, {
          accept: "application/pdf",
        });
        const bytes = res.ok ? Buffer.from(await res.arrayBuffer()) : null;
        if (bytes && bytes.subarray(0, 4).toString() === "%PDF") {
          let invoiceBase64 = await fetchEurosenderInvoice(orderCode, order);
          for (let j = 0; !invoiceBase64 && j < 3; j += 1) {
            await new Promise((resolve) => setTimeout(resolve, 3000));
            invoiceBase64 = await fetchEurosenderInvoice(orderCode);
          }
          return {
            base64: await labelOnly(bytes),
            trackingNumber: String(tracking.number),
            trackingUrl: tracking.url ? String(tracking.url) : null,
            invoiceBase64,
          };
        }
      }
    } catch (err: any) {
      console.warn("[EUROSENDER] label not ready:", err?.message || err);
    }
    await new Promise((resolve) => setTimeout(resolve, 4000));
  }
  return null;
}
