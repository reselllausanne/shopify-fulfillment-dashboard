import { describe, expect, it } from "vitest";
import type { OpsTaskDto } from "@/lib/ops/opsTasks";
import { allocateShelf, type GoneSale, type Shelf, type ShelfPair } from "../allocation";
import type { BookUnit } from "../book";
import { sectionOf } from "../todoEntries";
import { restockMessage, restockNtfyEnabled } from "../restock";
import { goneSales } from "../shelf";
import { describeUnits, groupToBuy, indexTasks, isOurSupply, issueOf, reasonWords, taskFor, type TodoGroup, type TodoUnit } from "../todo";
import { entriesOf } from "../todoEntries";
import { CHANNELS } from "../types";

describe("the buyer's reason codes in words", () => {
  it("translates the codes it knows, the rebuy ones too, and leaves plain words alone", () => {
    expect(reasonWords("warehouse_out_of_queue")).toMatch(/hors de la file/);
    expect(reasonWords("no_awb")).toBe("Achat StockX confirmé, aucun numéro de colis reçu.");
    expect(reasonWords("rebuy_no_sellers")).toBe("Rachat après annulation : aucun vendeur sur stockx à cette taille.");
    expect(reasonWords("Trop cher")).toBe("Trop cher");
    expect(reasonWords("some_new_code")).toBe("some new code");
  });
});

const now = new Date("2026-12-09T12:00:00Z");
const ago = (d: number) => new Date(now.getTime() - d * 86_400_000);
const unit = (patch: Partial<Parameters<typeof issueOf>[0]> = {}) => ({
  state: "ORDERED",
  stateAt: ago(2),
  stateSource: "CHANNEL",
  orderedAt: ago(2),
  supplierRef: null,
  supplierName: null,
  tracking: null,
  eta: null,
  purchasedAt: null,
  supplyCancelledAt: null,
  ...patch,
});

describe("why an order needs a person today", () => {
  it("names the pairs nobody bought and the purchases that fell through", () => {
    expect(issueOf(unit(), now)).toMatchObject({ kind: "TO_BUY", text: "Pas encore achetée, commandée il y a 2 j." });
    expect(issueOf(unit({ orderedAt: now }), now)).toMatchObject({ kind: "TO_BUY", text: "Pas encore achetée." });
    expect(issueOf(unit({ supplyCancelledAt: ago(1), supplierRef: "03-1" }), now)?.kind).toBe("SUPPLIER_CANCELLED");
  });

  it("waits for a purchase, then asks after two weeks without a parcel number", () => {
    expect(issueOf(unit({ state: "BOUGHT", purchasedAt: ago(3), supplierName: "STOCKX" }), now)).toBeNull();
    expect(issueOf(unit({ state: "BOUGHT", orderedAt: ago(16), purchasedAt: ago(15), supplierName: "STOCKX" }), now)).toMatchObject({ kind: "NO_TRACKING", text: "Achetée il y a 15 j (STOCKX), toujours sans numéro de colis." });
  });

  it("flags a promised delivery that passed and an order open too long, but not a pair already here", () => {
    expect(issueOf(unit({ state: "IN_TRANSIT", tracking: "1Z1", eta: ago(2) }), now)?.kind).toBe("LATE");
    expect(issueOf(unit({ state: "IN_TRANSIT", tracking: "1Z1", eta: ago(0.5) }), now)).toBeNull();
    expect(issueOf(unit({ state: "IN_TRANSIT", tracking: "1Z1", orderedAt: ago(25), purchasedAt: ago(3) }), now)).toMatchObject({ kind: "OLD", text: "Commande ouverte depuis 25 j." });
    // Bought long ago and still not here: late, like its row in « Commandes ouvertes ».
    expect(issueOf(unit({ state: "IN_TRANSIT", tracking: "1Z1", orderedAt: ago(15), purchasedAt: ago(14) }), now)?.kind).toBe("LATE");
    expect(issueOf(unit({ state: "IN_STOCK", orderedAt: ago(25) }), now)).toBeNull();
  });

  it("a pair the supplier calls delivered, never scanned at the desk after a working day, is to be looked for", () => {
    // now is Wednesday 2026-12-09 12:00. Delivered (system) Monday the 7th: two working days, flagged.
    const delivered = (patch: Partial<Parameters<typeof issueOf>[0]> = {}) => unit({ state: "ARRIVED", stateAt: ago(2), stateSource: "SYSTEM", supplierName: "STOCKX", supplierRef: "03-ABCD", tracking: "1Z1", purchasedAt: ago(6), ...patch });
    expect(issueOf(delivered(), now)).toEqual({ kind: "ARRIVED_UNSCANNED", text: "Livrée selon le fournisseur le 07.12 (STOCKX), jamais scannée : à chercher au dépôt." });
    expect(issueOf(delivered({ stateSource: "CHANNEL" }), now)?.kind).toBe("ARRIVED_UNSCANNED");
    // Delivered Tuesday the 8th: one working day, still on its way to the desk.
    expect(issueOf(delivered({ stateAt: ago(1) }), now)).toBeNull();
    // Scanned at the desk, or said by a person: the pair is accounted for.
    expect(issueOf(delivered({ stateSource: "SCAN" }), now)).toBeNull();
    expect(issueOf(delivered({ stateSource: "OPERATOR" }), now)).toBeNull();
    // Delivered Friday the 4th, looked at Monday the 7th: one working day only (the week-end does not count).
    const monday = new Date("2026-12-07T12:00:00Z");
    expect(issueOf(delivered({ stateAt: new Date("2026-12-04T12:00:00Z") }), monday)).toBeNull();
    expect(issueOf(delivered({ stateAt: new Date("2026-12-03T12:00:00Z") }), monday)?.kind).toBe("ARRIVED_UNSCANNED");
  });
});

const task = (patch: Partial<OpsTaskDto>): OpsTaskDto =>
  ({
    id: "t",
    type: "buyer_refused",
    reason: "Trop cher",
    severity: "normal",
    channel: "shopify",
    orderRef: "#8101",
    lineKey: "shopify:123",
    unitIndex: 0,
    lineId: "123",
    galaxusOrderId: null,
    product: { name: "", variant: "", sku: "", size: "", ean: "", hue: 0 },
    orderCreatedAt: now.toISOString(),
    ageHours: 1,
    slaHours: 24,
    cause: "",
    explanation: "",
    suggestedAction: "",
    actions: ["release"],
    ownerRole: "logistics",
    numbers: { sellChf: 200, bestBuyChf: 230, bestLane: "STANDARD", gapPct: -15, liveLanes: null, checkedAt: null },
    rank: 1,
    express: false,
    stockxOrderNumber: null,
    links: { dashboard: "", shopifyAdmin: null },
    history: [],
    ...patch,
  }) as OpsTaskDto;

describe("the buyer's word on a unit of the book", () => {
  it("finds a Shopify task by line item, a Galaxus task by line and unit, and falls back on the order", () => {
    const idx = indexTasks([
      task({}),
      task({ channel: "galaxus_dd", orderRef: "215746777", lineKey: "galaxus:L9:1", lineId: "L9", unitIndex: 1, reason: "Pas de vendeur", rank: 2 }),
      task({ channel: "galaxus_wh", orderRef: "210096829", lineKey: "galaxus:210096829:0", lineId: null, reason: "Introuvable", rank: 3 }),
    ]);
    expect(taskFor({ channel: "SHOPIFY", lineRef: "gid://shopify/LineItem/123", unitIndex: 1, orderRef: "#8101" }, idx)?.reason).toBe("Trop cher");
    expect(taskFor({ channel: "GALAXUS_DIRECT", lineRef: "L9", unitIndex: 1, orderRef: "215746777" }, idx)?.reason).toBe("Pas de vendeur");
    expect(taskFor({ channel: "GALAXUS_DIRECT", lineRef: "L9", unitIndex: 0, orderRef: "215746777" }, idx)?.reason).toBe("Pas de vendeur");
    expect(taskFor({ channel: "GALAXUS_WAREHOUSE", lineRef: "L77", unitIndex: 0, orderRef: "210096829" }, idx)?.reason).toBe("Introuvable");
    expect(taskFor({ channel: "DECATHLON", lineRef: "D1", unitIndex: 0, orderRef: "D-1" }, idx)).toBeNull();
    expect(taskFor({ channel: "SHOPIFY", lineRef: "gid://shopify/LineItem/123", unitIndex: 0, orderRef: "#8101" }, idx)).toMatchObject({ sellChf: 200, bestBuyChf: 230, gapPct: -15 });
    // Another line of the same order does not inherit the line's verdict (Alo Yoga on the Ugg of 211105460).
    expect(taskFor({ channel: "GALAXUS_DIRECT", lineRef: "L10", unitIndex: 0, orderRef: "215746777" }, idx)).toBeNull();
  });
});

describe("isOurSupply: partner lines are not ours to buy or track", () => {
  it("keeps StockX, depositor and unkeyed Galaxus lines, every Shopify and Decathlon line", () => {
    expect(isOurSupply({ channel: "GALAXUS_DIRECT", sku: "STX_198689558940" })).toBe(true);
    expect(isOurSupply({ channel: "GALAXUS_WAREHOUSE", sku: "REI_123" })).toBe(true);
    expect(isOurSupply({ channel: "GALAXUS_DIRECT", sku: null })).toBe(true);
    expect(isOurSupply({ channel: "SHOPIFY", sku: "NER_1" })).toBe(true);
    expect(isOurSupply({ channel: "DECATHLON", sku: "NER_1" })).toBe(true);
  });
  it("leaves NER lines out on both Galaxus channels, as the book names them", () => {
    // The book never writes "GALAXUS": the rule compared with that word and let every NER line through.
    for (const channel of CHANNELS.filter((c) => c.startsWith("GALAXUS"))) {
      expect(isOurSupply({ channel, sku: "NER_194513843725" })).toBe(false);
      expect(isOurSupply({ channel, sku: " ner_0198605137129" })).toBe(false);
    }
    expect(CHANNELS.filter((c) => c.startsWith("GALAXUS"))).toEqual(["GALAXUS_DIRECT", "GALAXUS_WAREHOUSE"]);
  });
  it("drops the NER units from the to-do, whatever their state", () => {
    const ner = bookUnit({ id: "n1", channel: "GALAXUS_DIRECT", sku: "NER_700053334021", state: "BOUGHT", supplierName: "NER", orderedAt: ago(41) });
    const rei = bookUnit({ id: "r1", channel: "GALAXUS_DIRECT", sku: "REI_6974370800598", state: "BOUGHT", supplierName: "REI", orderedAt: ago(41) });
    expect(describeUnits([ner, rei], null, now).rows.map((r) => r.unit.id)).toEqual(["r1"]);
  });
});

// ───────────────────────────── Shelves ─────────────────────────────

function bookUnit(patch: Partial<BookUnit> = {}): BookUnit {
  return {
    id: "u",
    channel: "GALAXUS_WAREHOUSE",
    orderRef: "215946626",
    orderKey: "o1",
    channelOrderId: null,
    lineRef: "L1",
    unitIndex: 0,
    productName: "Arc'teryx Bird Head Toque (One size)",
    sizeLabel: null,
    gtin: "623555572947",
    sku: "STX_623555572947",
    imageUrl: null,
    customerName: null,
    countryCode: "CH",
    express: false,
    orderedAt: ago(1),
    state: "ORDERED",
    stateAt: now,
    stateSource: "CHANNEL",
    supplierName: null,
    supplierRef: null,
    purchasedAt: null,
    tracking: null,
    eta: null,
    supplyCancelledAt: null,
    supplySource: null,
    outTracking: null,
    note: null,
    firstSeenAt: now,
    lastSeenAt: now,
    closedAt: null,
    ...patch,
  } as BookUnit;
}
const pair = (unitId: string, patch: Partial<ShelfPair> = {}): ShelfPair => ({ unitId, gtin: "0623555572947", receivedAt: ago(7), heldBy: null, ...patch });
const shelfOf = (pairs: ShelfPair[], gone: GoneSale[] = [], known: string[] = ["623555572947"]): Shelf => ({ pairs, gone, known: new Set(known) });
const beanies = (n: number, patch: Partial<BookUnit> = {}) => Array.from({ length: n }, (_, i) => bookUnit({ id: `b${i}`, unitIndex: i, ...patch }));

describe("a pair on the shelves serves one sold unit, never two", () => {
  it("sold eight times with nothing on the shelves: eight to buy, none to pick", () => {
    const a = allocateShelf(beanies(8), shelfOf([]));
    expect(a.served.size).toBe(0);
    expect(a.short.size).toBe(8);
  });
  it("gives the pairs to the oldest orders first, across channels, and leaves the rest short", () => {
    const sold = [
      ...beanies(8, { orderedAt: ago(1) }),
      bookUnit({ id: "old-shop", channel: "SHOPIFY", lineRef: "S1", orderRef: "#8001", orderedAt: ago(5) }),
      bookUnit({ id: "old-direct", channel: "GALAXUS_DIRECT", lineRef: "D1", orderRef: "215000001", orderedAt: ago(3) }),
    ];
    const a = allocateShelf(sold, shelfOf([pair("p1"), pair("p2"), pair("p3")]));
    expect([...a.served.keys()]).toEqual(["old-shop", "old-direct", "b0"]);
    expect(new Set(a.served.values()).size).toBe(3);
    expect(a.short.size).toBe(7);
    expect(a.products.get("623555572947")).toEqual({ present: 3, gone: 0, served: 3, short: 7 });
  });
  it("counts a sale that left without its pair against the stock: the shelf does not offer pairs that are gone", () => {
    // Three pairs counted present, four sales shipped from our stock since they were received, none recorded out.
    const gone = [1, 2, 3, 4].map((d) => ({ gtin: "623555572947", orderedAt: ago(d + 1) }));
    const a = allocateShelf(beanies(8), shelfOf([pair("p1"), pair("p2"), pair("p3")], gone));
    expect(a.served.size).toBe(0);
    expect(a.short.size).toBe(8);
    expect(a.products.get("623555572947")).toMatchObject({ present: 3, gone: 3, short: 8 });
    // A sale ordered before the pair was even received did not take it.
    const before = allocateShelf(beanies(2), shelfOf([pair("p1", { receivedAt: ago(2) })], [{ gtin: "623555572947", orderedAt: ago(9) }]));
    expect(before.served.size).toBe(1);
  });
  it("keeps a reserved pair for its line, and never lends a free pair to a unit already in hand", () => {
    const sold = [
      bookUnit({ id: "a", lineRef: "LA", orderedAt: ago(9) }),
      bookUnit({ id: "b", lineRef: "LB", orderedAt: ago(2) }),
      bookUnit({ id: "c", lineRef: "LC", orderedAt: ago(1), state: "PACKED" }),
    ];
    const a = allocateShelf(sold, shelfOf([pair("held", { heldBy: "GALAXUS_WAREHOUSE:LB" })]));
    expect([...a.served]).toEqual([["b", "held"]]);
    expect([...a.short]).toEqual(["a"]);
    const b = allocateShelf(sold, shelfOf([pair("free")]));
    expect([...b.served]).toEqual([["a", "free"]]);
    expect([...b.short]).toEqual(["b"]);
  });
  it("leaves bought, travelling and arrived units out: their own pair is coming", () => {
    const sold = [bookUnit({ id: "bought", state: "BOUGHT", orderedAt: ago(9) }), bookUnit({ id: "arrived", state: "ARRIVED", orderedAt: ago(8) }), bookUnit({ id: "open", orderedAt: ago(1) })];
    const a = allocateShelf(sold, shelfOf([pair("p1")]));
    expect([...a.served.keys()]).toEqual(["open"]);
    expect(a.short.size).toBe(0);
  });
  it("cannot serve a unit without a barcode", () => {
    const a = allocateShelf([bookUnit({ id: "x", gtin: null })], shelfOf([pair("p1")]));
    expect([...a.short]).toEqual(["x"]);
  });
});

describe("the to-do once the shelves are counted", () => {
  it("lists only the units no pair can serve, as one line per article with its quantity", () => {
    const open = [...beanies(8), bookUnit({ id: "lowmel", gtin: "196565724373", productName: "Ugg Lowmel (39)", sku: "STX_196565724373", lineRef: "L9" })];
    const { rows, allocation } = describeUnits(open, shelfOf([pair("p1"), pair("p2"), pair("p3")]), now);
    expect(rows.map((r) => r.unit.id)).toEqual(["b3", "b4", "b5", "b6", "b7", "lowmel"]);
    expect(rows.filter((r) => r.oversold).length).toBe(5);
    // The Lowmel was never on our shelves: to buy, but not a restock.
    expect(rows.at(-1)).toMatchObject({ oversold: false, issue: { kind: "TO_BUY" } });
    expect(groupToBuy(rows, allocation)).toEqual([expect.objectContaining({ key: "g:623555572947", quantity: 5, oversold: 5, onShelf: 3, orders: 1, productName: "Arc'teryx Bird Head Toque (One size)" })]);
  });
  it("never puts a unit linked to our own stock among the units to buy, labelled pair or not", () => {
    // Shopify #8160 (Air Max Plus Lisboa): sold from physical stock (PHYS- link), no labelled pair in the warehouse.
    const stock = bookUnit({ id: "s", state: "IN_STOCK", orderedAt: ago(30) });
    expect(describeUnits([stock], shelfOf([pair("p1")]), now).rows).toEqual([]);
    // No pair on the shelves: nothing to buy, but after days it stays in the list as an old order.
    expect(describeUnits([stock], shelfOf([], [], []), now).rows.map((r) => r.issue.kind)).toEqual(["OLD"]);
    expect(describeUnits([bookUnit({ id: "n", state: "IN_STOCK", orderedAt: ago(1) })], shelfOf([], [], []), now).rows).toEqual([]);
    // It still takes the pair there is: an order behind it is short, not served twice.
    const { rows, allocation } = describeUnits([stock, bookUnit({ id: "o", lineRef: "L2", orderedAt: ago(1) })], shelfOf([pair("p1")]), now);
    expect(allocation?.served.get("s")).toBe("p1");
    expect(rows.map((r) => [r.unit.id, r.issue.kind])).toEqual([["o", "TO_BUY"]]);
  });
  it("judges units on their purchase alone where the warehouse is not installed", () => {
    const { rows, allocation } = describeUnits([...beanies(2), bookUnit({ id: "s", state: "IN_STOCK", lineRef: "L2" })], null, now);
    expect(allocation).toBeNull();
    expect(rows.map((r) => [r.unit.id, r.issue.kind, r.oversold])).toEqual([["b0", "TO_BUY", false], ["b1", "TO_BUY", false]]);
  });
  it("groups by barcode whatever the zeros in front, by name and size without one, and counts the orders", () => {
    const rows = describeUnits(
      [
        bookUnit({ id: "a", gtin: "0623555572947", orderRef: "1", lineRef: "A", orderedAt: ago(4), express: true }),
        bookUnit({ id: "b", gtin: "623555572947", orderRef: "2", lineRef: "B", channel: "SHOPIFY" }),
        bookUnit({ id: "c", gtin: null, productName: "Chaussettes", sizeLabel: "L", orderRef: "3", lineRef: "C" }),
        bookUnit({ id: "d", gtin: null, productName: "chaussettes ", sizeLabel: "l", orderRef: "3", lineRef: "C", unitIndex: 1 }),
        bookUnit({ id: "e", gtin: null, productName: "Chaussettes", sizeLabel: "M", orderRef: "4", lineRef: "E" }),
      ],
      shelfOf([], [], []),
      now
    );
    const groups = groupToBuy(rows.rows, rows.allocation);
    expect(groups.map((g) => [g.key, g.quantity, g.orders, g.express, g.oversold])).toEqual([
      ["g:623555572947", 2, 2, 1, 0],
      ["n:chaussettes|l", 2, 1, 0, 0],
    ]);
    expect(groups[0].oldestOrderedAt).toBe(ago(4).toISOString());
  });
});

describe("units of a line that left from our stock without their pair", () => {
  const left = (id: string, lineRef: string, unitIndex: number, gtin: string | null = "623555572947") => ({ id, channel: "GALAXUS_DIRECT", lineRef, unitIndex, gtin, orderedAt: ago(3) });
  it("keeps those beyond the pairs the warehouse recorded out, and only sales from our own stock", () => {
    const units = [left("a", "L1", 0), left("b", "L1", 1), left("c", "L2", 0), left("d", "L3", 0), left("e", "L4", 0, null)];
    const gone = goneSales(units, (u) => u.id !== "d", new Map([["GALAXUS_DIRECT:L1", 1], ["GALAXUS_DIRECT:L2", 1]]));
    expect(gone).toEqual([{ gtin: "623555572947", orderedAt: ago(3) }]);
  });
});

describe("the restock notice", () => {
  const group = (patch: Partial<TodoGroup>): TodoGroup => ({ key: "g:1", productName: "Bonnet", sizeLabel: null, gtin: "1", imageUrl: null, quantity: 1, orders: 1, express: 0, oldestOrderedAt: now.toISOString(), onShelf: 0, oversold: 0, ...patch });
  it("says nothing when nothing is sold beyond the stock", () => {
    expect(restockMessage([group({ quantity: 4 })])).toBeNull();
  });
  it("is one message for all articles, with the same key as long as the articles are the same", () => {
    const a = restockMessage([group({ key: "g:1", oversold: 15, quantity: 15 }), group({ key: "g:2", productName: "Sac", sizeLabel: "32 l", oversold: 3, quantity: 4 }), group({ key: "g:3", quantity: 9 })]);
    expect(a).toMatchObject({ title: "Réassort : 18 unités à commander", message: "15 × Bonnet\n3 × Sac 32 l" });
    const sameArticles = restockMessage([group({ key: "g:2", oversold: 5 }), group({ key: "g:1", oversold: 16 })]);
    expect(sameArticles?.dedupeKey).toBe(a?.dedupeKey);
    expect(restockMessage([group({ key: "g:1", oversold: 16 })])?.dedupeKey).not.toBe(a?.dedupeKey);
  });
  it("is off unless asked for", () => {
    expect(restockNtfyEnabled({} as NodeJS.ProcessEnv)).toBe(false);
    expect(restockNtfyEnabled({ ORDERBOOK_RESTOCK_NTFY: "1" } as unknown as NodeJS.ProcessEnv)).toBe(true);
  });
});

describe("the to-do as shown: one line per article to buy", () => {
  const row = (id: string, groupKey: string, kind: "TO_BUY" | "LATE", oversold = false) => ({ id, groupKey, oversold, issue: { kind, text: "" } }) as unknown as TodoUnit;
  const group = (key: string) => ({ key }) as unknown as TodoGroup;

  it("folds the units to buy of one article and keeps the others apart", () => {
    const rows = [row("a", "g:1", "TO_BUY", true), row("b", "g:2", "TO_BUY"), row("c", "g:1", "TO_BUY", true), row("d", "g:1", "LATE")];
    const shown = entriesOf(rows, [group("g:1")], false);
    expect(shown.map((e) => (e.group ? `${e.group.key}×${e.units.length}` : e.u.id))).toEqual(["g:1×2", "b", "d"]);
  });

  it("leaves a lone unit as a plain line unless it is sold beyond the stock", () => {
    expect(entriesOf([row("a", "g:1", "TO_BUY")], [group("g:1")], false)[0].group).toBeNull();
    expect(entriesOf([row("a", "g:1", "TO_BUY", true)], [group("g:1")], false)[0].group).not.toBeNull();
  });

  it("puts the articles sold beyond the stock first under « À acheter », the rest in their order", () => {
    const rows = [row("a", "g:1", "TO_BUY"), row("b", "g:2", "TO_BUY", true), row("c", "g:3", "TO_BUY"), row("d", "g:2", "TO_BUY", true)];
    const shown = entriesOf(rows, [group("g:2")], true);
    expect(shown.map((e) => (e.group ? e.group.key : e.u.id))).toEqual(["g:2", "a", "c"]);
  });
});

describe("sectionOf (owner's dashboard)", () => {
  const base = { issue: { kind: "TO_BUY" as const, text: "" } };
  it("every pair still to buy is under purchases, whatever its age or the buyer's verdict", () => {
    expect(sectionOf(base)).toBe("TO_BUY");
    expect(sectionOf({ issue: { kind: "SUPPLIER_CANCELLED", text: "" } })).toBe("TO_BUY");
  });
  it("what went wrong after the purchase is a problem", () => {
    for (const kind of ["NO_TRACKING", "LATE", "OLD"] as const) expect(sectionOf({ issue: { kind, text: "" } })).toBe("PROBLEM");
  });
});
