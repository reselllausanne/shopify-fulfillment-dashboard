import { describe, expect, it } from "vitest";
import { boughtElsewhere, orderConflicts, planBookSteps, unitWarning, type BookLineFacts, type BookOrderFacts, type BookUnitFacts } from "../bookPlan";

const NOW = new Date("2026-12-10T15:00:00Z");
const ORDERED_AT = new Date("2026-12-10T10:00:00Z");
const EXPECTED = new Date("2026-12-24T10:00:00Z");
const REF = "CF-20261210-01";

const unit = (id: string, patch: Partial<BookUnitFacts> = {}): BookUnitFacts => ({
  id,
  state: "ORDERED",
  supplierName: null,
  supplierRef: null,
  tracking: null,
  eta: null,
  purchasedAt: null,
  supplyCancelledAt: null,
  ...patch,
});
const line = (id: string, unitId: string | null, patch: Partial<BookLineFacts> = {}): BookLineFacts => ({ id, status: "OPEN", receivedAt: null, orderBookUnitId: unitId, ...patch });
const order = (patch: Partial<BookOrderFacts> = {}): BookOrderFacts => ({
  reference: REF,
  status: "ORDERED",
  supplierName: "Fournisseur Chine",
  orderedAt: ORDERED_AT,
  expectedAt: EXPECTED,
  shippedAt: null,
  trackingNumber: null,
  ...patch,
});
const units = (...list: BookUnitFacts[]) => new Map(list.map((u) => [u.id, u]));

/** The unit as setUnitSupply leaves it after a write (what the next run compares with). */
const ours = (id: string, patch: Partial<BookUnitFacts> = {}) =>
  unit(id, { state: "BOUGHT", supplierName: "Fournisseur Chine", supplierRef: REF, purchasedAt: ORDERED_AT, eta: EXPECTED, ...patch });

describe("what the order book hears from a supplier order", () => {
  it("hears nothing from a draft", () => {
    expect(planBookSteps(order({ status: "DRAFT" }), [line("l1", "u1")], units(unit("u1")), NOW)).toEqual([]);
  });

  it("writes the purchase on each customer pair once the order is sent", () => {
    const steps = planBookSteps(order(), [line("l1", "u1"), line("l2", null)], units(unit("u1")), NOW);
    expect(steps).toEqual([
      {
        kind: "supply",
        lineId: "l1",
        unitId: "u1",
        write: {
          supplierName: "Fournisseur Chine",
          supplierRef: REF,
          purchasedAt: ORDERED_AT,
          eta: EXPECTED,
          tracking: null,
          note: `Commande fournisseur ${REF} (Fournisseur Chine) : commandée.`,
        },
      },
    ]);
  });

  it("writes nothing the second time", () => {
    expect(planBookSteps(order(), [line("l1", "u1")], units(ours("u1")), NOW)).toEqual([]);
    expect(planBookSteps(order({ status: "PAID" }), [line("l1", "u1")], units(ours("u1")), NOW)).toEqual([]);
  });

  it("puts the pair on its way when the supplier ships, with the parcel number when there is one", () => {
    const shippedAt = new Date("2026-12-12T08:00:00Z");
    const [step] = planBookSteps(order({ status: "SHIPPED", shippedAt, trackingNumber: "LP123CN" }), [line("l1", "u1")], units(ours("u1")), NOW);
    expect(step).toMatchObject({ kind: "supply", write: { tracking: "LP123CN", shippedAt, note: `Commande fournisseur ${REF} : expédiée par le fournisseur, colis LP123CN.` } });
    const [silent] = planBookSteps(order({ status: "SHIPPED", shippedAt }), [line("l1", "u1")], units(ours("u1")), NOW);
    expect(silent).toMatchObject({ kind: "supply", write: { tracking: null, shippedAt } });
    // Once in transit with that number, nothing more.
    expect(planBookSteps(order({ status: "SHIPPED", shippedAt, trackingNumber: "LP123CN" }), [line("l1", "u1")], units(ours("u1", { state: "IN_TRANSIT", tracking: "LP123CN" })), NOW)).toEqual([]);
  });

  it("says arrived when the line is received", () => {
    const receivedAt = new Date("2026-12-20T09:00:00Z");
    const [step] = planBookSteps(order({ status: "RECEIVED", shippedAt: NOW, trackingNumber: "LP123CN" }), [line("l1", "u1", { status: "RECEIVED", receivedAt })], units(ours("u1", { state: "IN_TRANSIT", tracking: "LP123CN" })), NOW);
    expect(step).toMatchObject({ kind: "supply", write: { deliveredAt: receivedAt, note: `Commande fournisseur ${REF} : paire reçue.` } });
    expect(planBookSteps(order({ status: "RECEIVED", shippedAt: NOW, trackingNumber: "LP123CN" }), [line("l1", "u1", { status: "RECEIVED", receivedAt })], units(ours("u1", { state: "ARRIVED", tracking: "LP123CN" })), NOW)).toEqual([]);
  });

  it("follows a new expected date or parcel number typed later", () => {
    const later = new Date("2026-12-30T10:00:00Z");
    const [step] = planBookSteps(order({ expectedAt: later }), [line("l1", "u1")], units(ours("u1")), NOW);
    expect(step).toMatchObject({ kind: "supply", write: { eta: later, note: `Commande fournisseur ${REF} mise à jour (fournisseur, dates, suivi).` } });
  });

  it("takes over a purchase that fell through, clearing its old parcel and date", () => {
    const old = unit("u1", { supplierName: "STOCKX", supplierRef: "03-ABC", tracking: "1Z999", eta: new Date("2026-12-01T00:00:00Z"), supplyCancelledAt: new Date("2026-12-05T00:00:00Z") });
    const [step] = planBookSteps(order({ expectedAt: null }), [line("l1", "u1")], units(old), NOW);
    expect(step).toMatchObject({ kind: "supply", write: { supplierRef: REF, tracking: null, eta: null } });
  });

  it("never takes a pair bought elsewhere, nor one already served, gone or cancelled", () => {
    const steps = planBookSteps(
      order(),
      [line("l1", "u1"), line("l2", "u2"), line("l3", "u3"), line("l4", "u4"), line("l5", "missing")],
      units(
        unit("u1", { state: "BOUGHT", supplierName: "STOCKX", supplierRef: "03-ABC" }),
        unit("u2", { state: "CANCELLED" }),
        unit("u3", { state: "PICKED" }),
        unit("u4", { state: "CONFIRMED" })
      ),
      NOW
    );
    expect(steps.map((s) => [s.kind, s.lineId, s.kind === "skip" ? s.text : ""])).toEqual([
      ["skip", "l1", "Déjà achetée ailleurs (STOCKX 03-ABC) : rien écrit."],
      ["skip", "l2", "Commande client annulée : la paire ira en stock."],
      ["skip", "l3", "Déjà servie depuis le stock (prélevée) : la paire ira en stock."],
      ["skip", "l4", "Déjà partie chez le client : la paire ira en stock."],
      ["skip", "l5", "Paire introuvable dans le carnet."],
    ]);
  });

  it("says nothing once a received pair went on to its customer, and still warns when the pair was not ours", () => {
    const receivedAt = new Date("2026-12-20T09:00:00Z");
    const received = (id: string, unitId: string) => line(id, unitId, { status: "RECEIVED", receivedAt });
    const done = order({ status: "RECEIVED" });
    // Our pair, picked, packed, sent, delivered: the normal end of the line.
    expect(
      planBookSteps(
        done,
        [received("l1", "u1"), received("l2", "u2"), received("l3", "u3"), received("l4", "u4")],
        units(ours("u1", { state: "PICKED" }), ours("u2", { state: "PACKED" }), ours("u3", { state: "CONFIRMED" }), ours("u4", { state: "DELIVERED" })),
        NOW
      )
    ).toEqual([]);
    // Served from the shelves while the purchase on the pair was someone else's: our pair does go to stock.
    expect(planBookSteps(done, [received("l1", "u1")], units(unit("u1", { state: "PICKED", supplierName: "STOCKX", supplierRef: "03-ABC" })), NOW)).toEqual([
      { kind: "skip", lineId: "l1", unitId: "u1", text: "Déjà servie depuis le stock (prélevée) : la paire ira en stock." },
    ]);
    // The customer cancelled after our pair arrived: it goes to stock.
    expect(planBookSteps(done, [received("l1", "u1")], units(ours("u1", { state: "CANCELLED" })), NOW)).toEqual([
      { kind: "skip", lineId: "l1", unitId: "u1", text: "Commande client annulée : la paire ira en stock." },
    ]);
  });

  it("gives the pair back to « à acheter » when its line is cancelled, only if the purchase is still ours", () => {
    const cancelled = line("l1", "u1", { status: "CANCELLED" });
    expect(planBookSteps(order({ status: "CANCELLED" }), [cancelled], units(ours("u1")), NOW)).toEqual([
      { kind: "cancel", lineId: "l1", unitId: "u1", note: `Commande fournisseur ${REF} : ligne annulée, paire à racheter.` },
    ]);
    expect(planBookSteps(order(), [cancelled], units(ours("u1", { state: "IN_TRANSIT" })), NOW)).toHaveLength(1);
    // Already given back, arrived anyway, or bought by someone else: nothing to undo.
    expect(planBookSteps(order(), [cancelled], units(ours("u1", { state: "ORDERED", supplyCancelledAt: NOW })), NOW)).toEqual([]);
    expect(planBookSteps(order(), [cancelled], units(ours("u1", { state: "ARRIVED" })), NOW)).toEqual([]);
    expect(planBookSteps(order(), [cancelled], units(unit("u1", { state: "BOUGHT", supplierName: "STOCKX", supplierRef: "03-ABC" })), NOW)).toEqual([]);
    // Never in the book: a cancelled line says nothing.
    expect(planBookSteps(order(), [line("l1", "gone", { status: "CANCELLED" })], units(), NOW)).toEqual([]);
  });
});

describe("pairs bought elsewhere", () => {
  it("are those with another live purchase", () => {
    expect(boughtElsewhere(unit("u", { state: "BOUGHT", supplierName: "STOCKX", supplierRef: "03-ABC" }), REF)).toBe("STOCKX 03-ABC");
    expect(boughtElsewhere(unit("u", { state: "BOUGHT", supplierName: "NER" }), REF)).toBe("NER");
    expect(boughtElsewhere(unit("u", { state: "BOUGHT", supplierRef: REF.toLowerCase() }), REF)).toBeNull();
    expect(boughtElsewhere(unit("u", { state: "ORDERED", supplierName: "STOCKX", supplierRef: "03-ABC", supplyCancelledAt: NOW }), REF)).toBeNull();
    expect(boughtElsewhere(unit("u", { state: "BOUGHT", supplierName: "STOCKX", supplierRef: "03-ABC", supplyCancelledAt: NOW }), REF)).toBeNull();
    expect(boughtElsewhere(unit("u", { state: "IN_STOCK" }), REF)).toBeNull();
  });

  it("stop a draft from being sent and are shown next to their line", () => {
    const list = units(unit("u1", { state: "IN_TRANSIT", supplierName: "STOCKX", supplierRef: "03-XYZ" }), unit("u2"));
    expect(orderConflicts([line("l1", "u1"), line("l2", "u2"), line("l3", "u1", { status: "CANCELLED" })], list, REF)).toEqual([{ lineId: "l1", text: "STOCKX 03-XYZ" }]);
    expect(unitWarning(list.get("u1") ?? null, REF, { status: "OPEN" })).toBe("Déjà achetée ailleurs (STOCKX 03-XYZ).");
    expect(unitWarning(list.get("u2") ?? null, REF, { status: "OPEN" })).toBeNull();
    expect(unitWarning(null, REF, { status: "OPEN" })).toBe("Paire introuvable dans le carnet.");
    expect(unitWarning(unit("u", { state: "CANCELLED" }), REF, { status: "CANCELLED" })).toBeNull();
  });

  it("are not confused with a received pair that went on to its customer", () => {
    expect(unitWarning(ours("u", { state: "DELIVERED" }), REF, { status: "RECEIVED" })).toBeNull();
    expect(unitWarning(ours("u", { state: "PICKED" }), REF, { status: "RECEIVED" })).toBeNull();
    // Still said while the line is expected, or when the pair is not ours, or when the customer cancelled.
    expect(unitWarning(ours("u", { state: "PICKED" }), REF, { status: "OPEN" })).toBe("Déjà servie depuis le stock (prélevée) : la paire ira en stock.");
    expect(unitWarning(unit("u", { state: "CONFIRMED", supplierName: "STOCKX", supplierRef: "03-ABC" }), REF, { status: "RECEIVED" })).toBe("Déjà partie chez le client : la paire ira en stock.");
    expect(unitWarning(ours("u", { state: "CANCELLED" }), REF, { status: "RECEIVED" })).toBe("Commande client annulée : la paire ira en stock.");
  });
});
