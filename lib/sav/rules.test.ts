import { describe, expect, it } from "vitest";
import { draftReply, REPLY_LABELS, type Lang, type ReplyKind } from "./replies";
import type { SavReturnFile } from "./returnFiles";
import { assessOrder, businessDaysBetween, isOrderLate, settledBySav, type Decision, type LineStage, type SavLine, type SavOrder } from "./rules";

const NOW = new Date("2026-12-08T10:00:00Z"); // a Tuesday

const line = (stage: LineStage, patch: Partial<SavLine> = {}): SavLine => ({
  id: "l1",
  title: "Nike Dunk Low",
  size: "42",
  quantity: 1,
  unitPrice: 150,
  stage,
  shippedAt: stage === "SHIPPED" ? "2026-12-01T09:00:00Z" : null,
  deliveredAt: stage === "SHIPPED" ? "2026-12-03T09:00:00Z" : null,
  trackingNumber: stage === "SHIPPED" ? "99.00.123456.12345678" : null,
  trackingUrl: null,
  etaEnd: null,
  returnStatus: null,
  ...patch,
});
const order = (lines: SavLine[], patch: Partial<SavOrder> = {}): SavOrder => ({
  name: "#8101",
  createdAt: "2026-12-04T09:00:00Z",
  currency: "CHF",
  totalPaid: lines.reduce((s, l) => s + l.unitPrice * l.quantity, 0),
  totalRefunded: 0,
  shippingPaid: 0,
  express: false,
  cancelledAt: null,
  financialStatus: "PAID",
  lines,
  ...patch,
});
const pick = (o: SavOrder, action: Decision["action"], opts: Parameters<typeof assessOrder>[1] = {}) => {
  const d = assessOrder(o, { now: NOW, ...opts }).decisions.find((x) => x.action === action);
  if (!d) throw new Error(`no decision ${action}`);
  return d;
};

describe("working days and lateness", () => {
  it("counts Monday to Friday only", () => {
    expect(businessDaysBetween(new Date("2026-12-04T09:00:00Z"), new Date("2026-12-08T10:00:00Z"))).toBe(2); // Fri → Tue
    expect(businessDaysBetween(NOW, NOW)).toBe(0);
  });
  it("an order is late after 10 working days (4 with express), never once everything left", () => {
    expect(isOrderLate(order([line("BOUGHT")], { createdAt: "2026-11-20T09:00:00Z" }), NOW)).toBe(true);
    expect(isOrderLate(order([line("BOUGHT")], { createdAt: "2026-11-30T09:00:00Z" }), NOW)).toBe(false);
    expect(isOrderLate(order([line("BOUGHT")], { createdAt: "2026-11-30T09:00:00Z", express: true }), NOW)).toBe(true);
    expect(isOrderLate(order([line("SHIPPED")], { createdAt: "2026-10-01T09:00:00Z" }), NOW)).toBe(false);
  });
});

describe("cancel and refund", () => {
  it("is free while nothing is bought, or when the pair comes from our own stock", () => {
    expect(pick(order([line("NOT_BOUGHT")]), "CANCEL")).toMatchObject({ verdict: "OK", amount: 150 });
    const stock = pick(order([line("IN_STOCK")]), "CANCEL");
    expect(stock.verdict).toBe("OK");
    expect(stock.steps.join(" ")).toMatch(/remettre en place/);
  });
  it("needs the owner once the pair is bought for the customer, unless the order is late or misses a deadline", () => {
    expect(pick(order([line("BOUGHT")]), "CANCEL").verdict).toBe("ASK");
    expect(pick(order([line("ARRIVED")]), "CANCEL").verdict).toBe("ASK");
    expect(pick(order([line("BOUGHT")], { createdAt: "2026-11-20T09:00:00Z" }), "CANCEL").verdict).toBe("OK");
    expect(pick(order([line("BOUGHT", { etaEnd: "2026-12-20T00:00:00Z" })]), "CANCEL", { customerDeadline: "2026-12-15T00:00:00Z" }).verdict).toBe("OK");
    expect(pick(order([line("BOUGHT", { etaEnd: "2026-12-10T00:00:00Z" })]), "CANCEL", { customerDeadline: "2026-12-15T00:00:00Z" }).verdict).toBe("ASK");
  });
  it("is refused once the parcel left, and offered when our sourcing failed", () => {
    expect(pick(order([line("SHIPPED")]), "CANCEL").verdict).toBe("NO");
    expect(pick(order([line("SUPPLIER_CANCELLED")]), "CANCEL").verdict).toBe("OK");
    // The machine owns a cancelled supply (lib/unbuyableRefund): nothing to ask, nothing to write.
    const rebuy = pick(order([line("SUPPLIER_CANCELLED")]), "REBUY");
    expect(rebuy.verdict).toBe("OK");
    expect(rebuy.title).toMatch(/^Automatique/);
    expect(rebuy.steps[0]).toMatch(/Ne rien écrire/);
  });
  it("promises no automatic refund on orders from before it started", () => {
    const old = order([line("SUPPLIER_CANCELLED", { noAutoRefund: true })]);
    const rebuy = pick(old, "REBUY");
    expect(rebuy.title).toMatch(/^À racheter ailleurs ou rembourser/);
    expect(`${rebuy.reason} ${pick(old, "CANCEL").reason}`).not.toMatch(/dans les 5 jours|Remboursement automatique/);
  });
  it("says nothing to do on a cancelled order", () => {
    const a = assessOrder(order([line("REMOVED")], { cancelledAt: "2026-12-05T08:00:00Z", totalRefunded: 150 }), { now: NOW });
    expect(a.decisions).toEqual([]);
    expect(a.headline).toMatch(/annulée le 2026-12-05/);
  });
});

describe("returns", () => {
  it("is open for 14 days after delivery: card in full, store credit +10 CHF (rule of 2026-12-20)", () => {
    const d = pick(order([line("SHIPPED")]), "RETURN");
    expect(d).toMatchObject({ verdict: "OK", amount: 150 });
    expect(d.reason).toMatch(/jusqu'au 17\.12\.2026/);
    expect(d.reason).toMatch(/Remboursement intégral sur la carte, 150\.00 CHF/);
    expect(d.reason).toMatch(/160\.00 CHF \(bonus de 10\.00 CHF\)/);
    expect(d.steps.join(" ")).toMatch(/150\.00 CHF sur la carte, ou 160\.00 CHF en avoir/);
  });
  it("refunds an EU customer in full on the card", () => {
    const d = pick(order([line("SHIPPED")], { shippingCountry: "FR" }), "RETURN");
    expect(d).toMatchObject({ verdict: "OK", amount: 150 });
    expect(d.reason).toMatch(/UE : remboursement intégral/);
  });
  it("day 14 after delivery is in time, day 15 needs the owner", () => {
    const delivered = { deliveredAt: "2026-11-24T09:00:00Z" };
    expect(pick(order([line("SHIPPED", delivered)]), "RETURN").verdict).toBe("OK"); // 24.11 → 08.12 = 14 days
    expect(pick(order([line("SHIPPED", { deliveredAt: "2026-11-23T09:00:00Z" })]), "RETURN")).toMatchObject({ verdict: "ASK", reason: expect.stringMatching(/il y a 15 jours/) });
  });
  it("asks the owner after the window, refuses twice and before shipping", () => {
    expect(pick(order([line("SHIPPED", { deliveredAt: "2026-11-10T09:00:00Z" })]), "RETURN").verdict).toBe("ASK");
    expect(pick(order([line("SHIPPED", { returnStatus: "en attente de réception" })]), "RETURN").verdict).toBe("NO");
    expect(assessOrder(order([line("BOUGHT")]), { now: NOW }).decisions.some((d) => d.action === "RETURN")).toBe(false);
  });
  it("a wrong or damaged item is the owner's call, a parcel 10 days out opens an inquiry", () => {
    expect(pick(order([line("SHIPPED")]), "WRONG_ITEM").verdict).toBe("ASK");
    expect(assessOrder(order([line("SHIPPED")]), { now: NOW }).decisions.some((d) => d.action === "LOST_PARCEL")).toBe(false);
    expect(pick(order([line("SHIPPED", { shippedAt: "2026-11-20T09:00:00Z" })]), "LOST_PARCEL").verdict).toBe("ASK");
  });
});

describe("address, shipping fees, goodwill", () => {
  it("changes the address until everything has left", () => {
    expect(pick(order([line("BOUGHT")]), "ADDRESS_CHANGE").verdict).toBe("OK");
    expect(pick(order([line("SHIPPED"), line("BOUGHT", { id: "l2" })]), "ADDRESS_CHANGE").reason).toMatch(/ce qui reste/);
    expect(pick(order([line("SHIPPED")]), "ADDRESS_CHANGE").verdict).toBe("NO");
  });
  it("refunds a paid express only when the order is late", () => {
    const o = order([line("BOUGHT")], { express: true, shippingPaid: 15 });
    expect(pick({ ...o, createdAt: "2026-12-07T09:00:00Z" }, "REFUND_SHIPPING").verdict).toBe("ASK");
    expect(pick({ ...o, createdAt: "2026-11-27T09:00:00Z" }, "REFUND_SHIPPING")).toMatchObject({ verdict: "OK", amount: 15 });
    expect(assessOrder(order([line("BOUGHT")]), { now: NOW }).decisions.some((d) => d.action === "REFUND_SHIPPING")).toBe(false);
  });
  describe("the delivery refund of an EU withdrawal (whole order back, parcel with us)", () => {
    const back = (over: Partial<SavReturnFile> = {}): SavReturnFile => ({
      id: "r1",
      name: "#8101-R1",
      status: "contrôlé, remboursement à faire",
      localStatus: "inspected",
      createdAt: "2026-12-06T10:00:00Z",
      requestedAt: "2026-12-06T10:00:00Z",
      label: null,
      reasonCode: "SIZE_TOO_SMALL",
      reasonLabel: "Taille trop petite",
      currency: "CHF",
      items: [{ title: "Nike Dunk Low", size: "42", sku: null, quantity: 1, unitPrice: 150, lineId: "l1", priceFromOrder: true }],
      lineIds: ["l1"],
      deliveredAt: "2026-12-03T09:00:00Z",
      inspection: { condition: "ok", restocked: true, note: null },
      refund: null,
      undeliverable: false,
      exchange: null,
      ...over,
    });
    const eu = (patch: Partial<SavOrder> = {}, lines: SavLine[] = [line("SHIPPED")]) => order(lines, { shippingCountry: "DE", shippingPaid: 34, ...patch });
    const offered = (o: SavOrder, returns: SavReturnFile[]) => assessOrder(o, { now: NOW, returns }).decisions.find((d) => d.action === "REFUND_SHIPPING") ?? null;

    it("is offered in that exact case, for what is left of the delivery paid, without Théo", () => {
      expect(offered(eu(), [back()])).toMatchObject({ verdict: "OK", lineId: null, amount: 34, title: "Rembourser la livraison (rétractation UE)" });
      // Store credit or card is the customer's choice at the refund: the delivery is owed either way. Still offered
      // once the return itself is refunded (the shop then shows the line as removed).
      expect(offered(eu({}, [line("REMOVED")]), [back({ localStatus: "completed", refund: { method: "original", amount: 150 } })])).toMatchObject({ verdict: "OK", amount: 34 });
      // Part of the delivery already refunded: only the rest.
      expect(offered(eu({ shippingRefunded: 10 }), [back()])?.amount).toBe(24);
    });
    it("is not offered for a partial return, an exchange, a defect, a Swiss order or an express order", () => {
      const two = [line("SHIPPED"), line("SHIPPED", { id: "l2", title: "adidas Samba" })];
      expect(offered(eu({}, two), [back()])).toBeNull();
      expect(offered(eu(), [back({ exchange: { state: "REQUESTED", word: "échange demandé", sizes: ["43"], forced: false } as SavReturnFile["exchange"] })])).toBeNull();
      expect(offered(eu(), [back({ reasonCode: "DEFECTIVE" })])).toBeNull();
      expect(offered(eu({ shippingCountry: "CH" }), [back()])).toBeNull();
      expect(offered(eu({ shippingCountry: "LI" }), [back()])).toBeNull();
      expect(offered(eu({ shippingCountry: null }), [back()])).toBeNull();
      // Express paid: the express rule alone decides (late or Théo), the withdrawal never opens the whole express refund.
      expect(offered(eu({ express: true, createdAt: "2026-12-07T09:00:00Z" }), [back()])).toMatchObject({ verdict: "ASK", title: "Rembourser la livraison express" });
    });
    it("is not offered with nothing to refund, before the parcel is back, for a refused file or with no return file", () => {
      expect(offered(eu({ shippingPaid: 0 }), [back()])).toBeNull();
      expect(offered(eu({ shippingRefunded: 34 }), [back()])).toBeNull();
      expect(offered(eu(), [back({ localStatus: "pending_receipt" })])).toBeNull();
      expect(offered(eu(), [back({ localStatus: "rejected" })])).toBeNull();
      expect(offered(eu(), [back({ undeliverable: true })])).toBeNull();
      expect(offered(eu(), [])).toBeNull();
      expect(assessOrder(eu(), { now: NOW }).decisions.some((d) => d.action === "REFUND_SHIPPING")).toBe(false);
    });
  });
  it("caps the goodwill refund at 20 CHF and 10 % of what is still paid", () => {
    expect(pick(order([line("SHIPPED")]), "GESTURE").amount).toBe(15);
    expect(pick(order([line("SHIPPED", { unitPrice: 400 })]), "GESTURE").amount).toBe(20);
  });
  it("lists what she can do first", () => {
    const verdicts = assessOrder(order([line("SHIPPED"), line("BOUGHT", { id: "l2" })]), { now: NOW }).decisions.map((d) => d.verdict);
    expect([...verdicts].sort((a, b) => "OK ASK NO".indexOf(a) - "OK ASK NO".indexOf(b))).toEqual(verdicts);
  });
});

describe("reply drafts", () => {
  const o = order([line("BOUGHT", { etaEnd: "2026-12-12T00:00:00Z" }), line("SHIPPED", { id: "l2", title: "adidas Samba OG" })]);
  it("never names a supplier, in any language or situation", () => {
    for (const kind of Object.keys(REPLY_LABELS) as ReplyKind[]) {
      for (const lang of ["fr", "de", "en"] as Lang[]) {
        const text = draftReply({ kind, lang, order: o, customerFirstName: "Camille", amount: 150 });
        expect(text).not.toMatch(/stockx|goat|klekt|alias/i);
        expect(text).toContain("#8101".slice(0, kind === "RETURN_HOW" ? 0 : 5));
        expect(text.split("\n")[0]).toMatch(/Camille/);
      }
    }
  });
  it("a refund reply gives the amount, the date and the bank delay", () => {
    const text = draftReply({ kind: "REFUND_DONE", lang: "fr", order: o, amount: 135, refundDate: "2026-12-08T09:00:00Z" });
    expect(text).toMatch(/135\.00 CHF/);
    expect(text).toMatch(/08\.12\.2026/);
    expect(text).toMatch(/3 à 5 jours ouvrés/);
  });
  it("the status says arrived-and-checked, not 'on its way', once the pair is with us", () => {
    const arrived = draftReply({ kind: "STATUS", lang: "fr", order: order([line("ARRIVED")]) });
    expect(arrived).toMatch(/arrivé chez nous/);
    expect(arrived).toMatch(/1 à 2 jours ouvrés/);
    expect(draftReply({ kind: "STATUS", lang: "de", order: o })).toMatch(/voraussichtliche Ankunft bis 12\.12\.2026/);
  });
});

describe("late order compensation (Théo, 2026-12-15)", () => {
  const LATE = { createdAt: "2026-11-20T09:00:00Z" };
  it("refunds the express price minus the standard price, however large, without asking Théo", () => {
    const o = order([line("BOUGHT", { express: true, unitPrice: 260, standardUnitPrice: 190 })], { ...LATE, express: true });
    const g = pick(o, "GESTURE");
    expect(g.amount).toBe(70);
    expect(g.title).toBe("Geste pour retard");
    expect(g.reason).toMatch(/express 260\.00 − standard 190\.00 = 70\.00/);
  });
  it("refunds 20 CHF flat when there is no express difference (standard order, same price, price unknown)", () => {
    expect(pick(order([line("BOUGHT")], LATE), "GESTURE").amount).toBe(20);
    expect(pick(order([line("BOUGHT", { express: true, unitPrice: 150, standardUnitPrice: 150 })], LATE), "GESTURE").amount).toBe(20);
    expect(pick(order([line("BOUGHT", { express: true, standardUnitPrice: null })], LATE), "GESTURE").amount).toBe(20);
  });
  it("adds the flat amount only once, next to the express differences", () => {
    const o = order([line("BOUGHT", { id: "a", express: true, unitPrice: 200, standardUnitPrice: 170 }), line("BOUGHT", { id: "b" })], LATE);
    expect(pick(o, "GESTURE").amount).toBe(50);
  });
  it("never goes past what is left to refund on the order", () => {
    const o = order([line("BOUGHT", { express: true, unitPrice: 30, standardUnitPrice: 5 })], { ...LATE, totalPaid: 30, totalRefunded: 20 });
    expect(pick(o, "GESTURE").amount).toBe(10);
  });
  it("keeps the ordinary goodwill ceiling (10 %, 20 CHF max) when the order is not late", () => {
    expect(pick(order([line("BOUGHT", { express: true, unitPrice: 260, standardUnitPrice: 190 })], { createdAt: "2026-12-07T09:00:00Z" }), "GESTURE").amount).toBe(20);
  });
});

describe("the SAV settles it alone (Théo, 2026-12-26)", () => {
  const settled = (o: SavOrder) => settledBySav(assessOrder(o, { now: NOW }));
  const cases: [string, SavOrder, Decision["action"]][] = [
    ["a pair bought and on its way", order([line("BOUGHT")]), "CANCEL"],
    ["a pair already with us", order([line("ARRIVED")]), "CANCEL"],
    ["a return after the 14 days", order([line("SHIPPED", { deliveredAt: "2026-11-20T09:00:00Z" })]), "RETURN"],
    ["a wrong or damaged article", order([line("SHIPPED")]), "WRONG_ITEM"],
    ["a parcel never received", order([line("SHIPPED", { shippedAt: "2026-11-20T09:00:00Z" })]), "LOST_PARCEL"],
    ["an express fee on an order in time", order([line("BOUGHT")], { express: true, shippingPaid: 15, createdAt: "2026-12-07T09:00:00Z" }), "REFUND_SHIPPING"],
  ];
  it.each(cases)("%s is hers to do", (_name, o, action) => {
    const d = settled(o).decisions.find((x) => x.action === action)!;
    expect(d.verdict).toBe("OK");
    expect(d.steps.length).toBeGreaterThan(0);
  });
  it("nothing she can do sends her to Théo any more, and no ASK is left", () => {
    for (const [, o] of cases) {
      const open = settled(o).decisions.filter((d) => d.verdict !== "NO");
      expect(open.some((d) => d.verdict === "ASK")).toBe(false);
      for (const d of open) expect(`${d.reason} ${d.steps.join(" ")}`).not.toMatch(/Théo/);
    }
  });
  it("what is not possible stays closed: a parcel already gone is not cancelled", () => {
    expect(settled(order([line("SHIPPED")])).decisions.find((d) => d.action === "CANCEL")!.verdict).toBe("NO");
  });
});
