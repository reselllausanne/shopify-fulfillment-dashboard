import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ShippingBoard, ShippingRow } from "@/lib/warehouse/shipping";

const row = (ref: string, extra: Partial<ShippingRow> = {}): ShippingRow => ({
  channel: "SHOPIFY",
  channelLabel: "Shopify",
  orderRef: `#${ref}`,
  orderKey: ref,
  lineRef: `L${ref}`,
  productName: `Modèle ${ref}`,
  sizeLabel: "EU 42",
  gtin: "0195866123456",
  sku: null,
  imageUrl: `https://img.test/${ref}.jpg`,
  customerName: "Client",
  countryCode: "CH",
  express: false,
  orderDate: "2026-12-05T10:00:00Z",
  labelScreen: "/scan",
  key: `SHOPIFY:L${ref}:0`,
  unitNo: 1,
  unitCount: 1,
  step: "PICK",
  pair: { unitId: `75d27e3f-d85f-4def-9d00-c70be6fa60b${ref}`, shortRef: "75d27e3f", locationCode: `CH01-A-R01-T0${ref}-N01`, locationShortCode: `A-01-0${ref}-1`, ownerName: null, allocationId: null, imageUrl: null, walkSequence: Number(ref) },
  tracking: null,
  supplierRef: null,
  eta: null,
  late: false,
  ageDays: 2,
  purchasedAt: null,
  bookState: "ORDERED",
  blocked: null,
  note: null,
  ...extra,
});

const rows: ShippingRow[] = [
  row("2"),
  row("1", { express: true }),
  row("3", { bookState: "PICKED", pair: { unitId: "85d27e3f-d85f-4def-9d00-c70be6fa60b3", shortRef: "85d27e3f", locationCode: "CH01-A-R01-T03-N01", locationShortCode: "A-01-03-1", ownerName: null, allocationId: "al3", imageUrl: null, walkSequence: 3 } }),
  row("4", { step: "ARRIVED", pair: null, tracking: "1Z999", bookState: "ARRIVED" }),
  row("5", { step: "ON_THE_WAY", pair: null, tracking: "1Z555", bookState: "IN_TRANSIT" }),
];
const board: ShippingBoard = {
  available: true,
  at: "2026-12-10T10:00:00Z",
  rows,
  counts: { PICK: 3, ARRIVED: 1, ON_THE_WAY: 1, TO_BUY: 0, SUPPLIER_CANCELLED: 0, OTHER_STOCK: 0 },
  blocked: 0,
  channels: [],
  countries: [],
  warnings: [],
  reservationsEnabled: true,
};

vi.mock("../_lib/hooks", () => ({ useLoad: () => ({ data: board, error: null, loading: false, reload: async () => undefined, setData: () => undefined }) }));
vi.mock("../_lib/context", () => ({ useWarehouse: () => ({ readOnly: false, muted: true, setMuted: () => undefined }) }));

describe("picking and packing screens", () => {
  it("picking: the walk in order, a photo on every line, one discreet action, no ship button", async () => {
    const { default: Page } = await import("./page");
    const html = renderToStaticMarkup(<Page />);
    expect(html).toContain("Prélèvement");
    expect(html).toContain("Scanner l&#x27;emplacement");
    expect(html.indexOf("A-01-01-1")).toBeGreaterThan(-1);
    expect(html.indexOf("A-01-01-1")).toBeLessThan(html.indexOf("A-01-02-1"));
    expect(html).not.toContain("A-01-03-1");
    expect(html.match(/<img /g)?.length).toBe(2);
    expect(html).toContain("https://img.test/1.jpg");
    expect(html.match(/Introuvable/g)?.length).toBe(2);
    expect(html).toContain("Express");
    expect(html).not.toMatch(/Étiquette|expédier|Ancien écran/i);
  });

  it("packing: what is in the building, with its photo; a pair without a readable label can be put in its parcel by hand", async () => {
    const { default: Page } = await import("../emballage/page");
    const html = renderToStaticMarkup(<Page />);
    expect(html).toContain("Emballage");
    expect(html).toContain("Scanner un colis ou une paire");
    expect(html).toContain("À emballer");
    expect(html).toContain("https://img.test/3.jpg");
    expect(html).toContain("https://img.test/4.jpg");
    expect(html).not.toContain("https://img.test/5.jpg");
    expect(html).not.toContain("https://img.test/1.jpg");
    expect(html).not.toContain("Fermer le colis");
    expect(html).toContain("Mettre en colis");
    // No buyer or after-sales words at the packing table.
    expect(html).not.toMatch(/En retard|Compléter l&#x27;achat|Compléter l'achat|retard de livraison/i);
  });
});
