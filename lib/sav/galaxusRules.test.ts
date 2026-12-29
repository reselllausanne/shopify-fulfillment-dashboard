import { describe, expect, it, vi } from "vitest";

vi.mock("@/app/lib/prisma", () => ({ prisma: {} }));

import { galaxusRefOfQuery, galaxusRefsInText } from "./galaxusFile";
import { galaxusDraft, placeholdersLeft, templateKey } from "./galaxusReplies";
import { addWorkingDays, assessGalaxusOrder, creditNoteQuote, type GalaxusFacts, type GalaxusLineFacts, type GalaxusUnitFacts } from "./galaxusRules";
import { galaxusRow, isGalaxusSender } from "./gorgiasWidget";

const NOW = new Date("2026-12-16T10:00:00Z"); // a Wednesday

const unit = (state: string, extra: Partial<GalaxusUnitFacts> = {}): GalaxusUnitFacts => ({ index: 0, state, since: "2026-12-10T10:00:00Z", supplier: null, purchasedAt: null, eta: null, inboundTracking: null, outTracking: null, ...extra });

const line = (extra: Partial<GalaxusLineFacts> = {}): GalaxusLineFacts => ({
  id: "L1",
  lineNumber: 1,
  title: "Nike Dunk Low",
  size: "42",
  gtin: "0196153000000",
  quantity: 1,
  vatRate: 8.1,
  unitNet: 100,
  unitVat: 8.1,
  unitGross: 108.1,
  promisedBy: "2026-12-20T00:00:00Z",
  closedAt: null,
  closedReason: null,
  shipped: 0,
  invoiced: 0,
  units: [],
  ...extra,
});

const facts = (extra: Partial<GalaxusFacts> = {}): GalaxusFacts => ({
  id: "o1",
  orderNumber: "214108312",
  galaxusOrderId: "214108517",
  direct: true,
  express: false,
  orderedAt: "2026-12-08T09:00:00Z",
  customer: "Bern",
  language: "de",
  cancelledAt: null,
  cancelReason: null,
  lines: [line()],
  shipments: [],
  invoices: [],
  invoicedShipping: 0,
  cancelRequests: [],
  supplierCancelsSentAt: [],
  returns: [],
  creditNotes: [],
  ...extra,
});

const shipped = (extra: Partial<GalaxusFacts> = {}) =>
  facts({
    lines: [line({ shipped: 1, invoiced: 1, units: [unit("HANDED_OVER", { outTracking: "99.60.123456.12345678" })] })],
    shipments: [{ tracking: "99.60.123456.12345678", carrier: "Post", trackingUrl: "https://service.post.ch/track?id=99", shippedAt: "2026-12-12T15:00:00Z", toldGalaxusAt: "2026-12-12T16:00:00Z" }],
    invoices: [{ number: "GINVO-1", at: "2026-12-12T16:00:00Z", lineIds: ["L1"], shipping: 0 }],
    ...extra,
  });

const answer = (f: GalaxusFacts, topic: string) => assessGalaxusOrder(f, NOW).answers.find((a) => a.topic === topic)!;

describe("order numbers in Galaxus mails", () => {
  it("finds 9-digit numbers, not parts of longer ones", () => {
    expect(galaxusRefsInText("Order 214108517 / Auftrag 214108312, EAN 0196153000000, CHF 1'234567")).toEqual(["214108517", "214108312"]);
  });
  it("accepts a typed Galaxus number, with or without #", () => {
    expect(galaxusRefOfQuery(" #214108517 ")).toBe("214108517");
    expect(galaxusRefOfQuery("#8101")).toBeNull();
    expect(galaxusRefOfQuery("client@example.ch")).toBeNull();
  });
  it("knows Galaxus's senders", () => {
    expect(isGalaxusSender("galaxus@galaxus.ch")).toBe(true);
    expect(isGalaxusSender("accounting@digitecgalaxus.ch")).toBe(true);
    expect(isGalaxusSender("digitec@digitec.ch")).toBe(true);
    expect(isGalaxusSender("client@gmail.com")).toBe(false);
    expect(isGalaxusSender("galaxus.ch@evil.com")).toBe(false);
  });
});

describe("where a Galaxus order stands", () => {
  it("counts working days only", () => {
    expect(addWorkingDays(new Date("2026-12-18T10:00:00Z"), 1).toISOString().slice(0, 10)).toBe("2026-12-21");
  });
  it("not bought: no date, cancellation goes to Théo", () => {
    const a = assessGalaxusOrder(facts(), NOW);
    expect(a.situation).toBe("NOT_BOUGHT");
    expect(a.expectedBy).toBeNull();
    expect(answer(facts(), "CANCEL").verdict).toBe("ASK");
  });
  it("bought and on the way: a date, cancellation refused (15)", () => {
    const f = facts({ lines: [line({ units: [unit("BOUGHT", { eta: "2026-12-17T12:00:00Z" })] })] });
    const a = assessGalaxusOrder(f, NOW);
    expect(a.situation).toBe("ON_THE_WAY");
    expect(a.expectedBy?.slice(0, 10)).toBe("2026-12-22");
    expect(answer(f, "CANCEL")).toMatchObject({ verdict: "NO", template: expect.stringMatching(/^SAV 15\. /) });
  });
  it("shipped: tracking, cancellation impossible (15b), not received → Post search", () => {
    const f = shipped();
    expect(assessGalaxusOrder(f, NOW).situation).toBe("SHIPPED");
    expect(answer(f, "STATUS").template).toMatch(/^SAV G1\. /);
    expect(answer(f, "CANCEL").template).toMatch(/^SAV 15b\. /);
    expect(answer(f, "NOT_RECEIVED")).toMatchObject({ verdict: "OK", template: expect.stringMatching(/^SAV G4\. /) });
    expect(answer(f, "ADDRESS").verdict).toBe("NO");
    expect(answer(f, "CREDIT").verdict).toBe("NO");
  });
  it("bought without an arrival date: no date, never « not bought »", () => {
    const f = facts({ lines: [line({ units: [unit("BOUGHT")] })] });
    const st = answer(f, "STATUS");
    expect(st.template).toMatch(/^SAV G2b\. /);
    expect(st.todo).toMatch(/^Achetée/);
    expect(answer(facts({ lines: [line({ promisedBy: "2026-12-10T00:00:00Z" })] }), "STATUS").verdict).toBe("OK");
  });
  it("came back: the SAV makes the credit note unless Galaxus asks for a reship", () => {
    const f = shipped({ returns: [{ kind: "UNDELIVERABLE", status: "received", at: "2026-12-15T00:00:00Z", parcel: null }] });
    const a = answer(f, "CREDIT");
    expect(a.verdict).toBe("OK");
    expect(a.todo).toMatch(/renvoi/);
    expect(a.todo).not.toMatch(/Théo/);
  });
  it("late when the promised date passed and nothing left", () => {
    const f = facts({ lines: [line({ promisedBy: "2026-12-10T00:00:00Z" })] });
    expect(assessGalaxusOrder(f, NOW).late).toBe(true);
    expect(assessGalaxusOrder(shipped({ lines: [line({ shipped: 1, invoiced: 1, promisedBy: "2026-12-10T00:00:00Z" })] }), NOW).late).toBe(false);
  });
});

describe("a line sent in part", () => {
  it("the pair still here is not said shipped when the desk sent the second one (217174475)", () => {
    const f = facts({ lines: [line({ quantity: 2, shipped: 1, units: [unit("ARRIVED"), unit("CONFIRMED", { index: 1 })] })] });
    const all = JSON.stringify(assessGalaxusOrder(f, NOW));
    expect(all).toContain("chez nous, part sous 1 jour ouvrable");
    // The book is late by one: Galaxus' count still speaks.
    const late = facts({ lines: [line({ quantity: 1, shipped: 1, units: [unit("PACKED")] })] });
    expect(JSON.stringify(assessGalaxusOrder(late, NOW))).not.toContain("chez nous, part sous");
  });
});

describe("credit notes", () => {
  it("nothing invoiced: nothing to credit", () => {
    const f = facts({ cancelledAt: "2026-12-10T00:00:00Z" });
    expect(creditNoteQuote(f)).toBeNull();
    expect(answer(f, "CREDIT").todo).toMatch(/Rien n'a été facturé/);
  });
  it("invoiced then cancelled: the line and the shipping, with VAT", () => {
    const f = facts({ cancelledAt: "2026-12-14T00:00:00Z", lines: [line({ invoiced: 1 })], invoices: [{ number: "GINVO-9", at: "2026-12-12T00:00:00Z", lineIds: ["L1"], shipping: 5 }], invoicedShipping: 5 });
    const q = creditNoteQuote(f)!;
    expect(q.lines).toHaveLength(1);
    expect(q.shipping).toEqual({ net: 5, vat: 0.41 });
    expect(q.net).toBe(105);
    expect(q.gross).toBe(113.51);
    expect(q.invoices).toEqual(["GINVO-9"]);
    expect(answer(f, "CREDIT").verdict).toBe("OK");
    expect(answer(f, "CREDIT").todo).not.toMatch(/Théo/);
  });
  it("parcel back to us: the shipped units are owed", () => {
    const f = shipped({ returns: [{ kind: "UNDELIVERABLE", status: "received", at: "2026-12-15T00:00:00Z", parcel: null }] });
    const a = assessGalaxusOrder(f, NOW);
    expect(a.situation).toBe("CAME_BACK");
    expect(a.creditNote?.gross).toBe(108.1);
    expect(answer(f, "NOT_RECEIVED").template).toMatch(/^SAV G7\. /);
  });
  it("never twice: what a credit note gave back is not owed again", () => {
    const f = facts({ cancelledAt: "2026-12-14T00:00:00Z", lines: [line({ invoiced: 1 })], invoicedShipping: 5, creditNotes: [{ number: "GCN-20261215-214108517", at: "2026-12-15T00:00:00Z", amount: 113.51, lines: [{ lineId: "L1", quantity: 1 }], shipping: true, requestId: "r1" }] });
    expect(creditNoteQuote(f)).toBeNull();
    expect(answer(f, "CREDIT").todo).toMatch(/GCN-20261215-214108517/);
  });
  it("noted as already settled outside the tool: not owed, said as such", () => {
    const f = facts({ cancelledAt: "2026-12-14T00:00:00Z", lines: [line({ invoiced: 1 })], invoicedShipping: 5, creditNotes: [{ number: "", settled: true, at: "2026-12-17T00:00:00Z", amount: 113.51, lines: [{ lineId: "L1", quantity: 1 }], shipping: true, requestId: null }] });
    expect(creditNoteQuote(f)).toBeNull();
    expect(answer(f, "CREDIT").todo).toMatch(/déjà réglée/);
  });
  it("one line of two cancelled: no shipping back", () => {
    const f = facts({ lines: [line({ invoiced: 1, closedAt: "2026-12-14T00:00:00Z" }), line({ id: "L2", lineNumber: 2, invoiced: 1, shipped: 1 })], invoicedShipping: 5 });
    const q = creditNoteQuote(f)!;
    expect(q.lines.map((l) => l.lineId)).toEqual(["L1"]);
    expect(q.shipping).toBeNull();
  });
});

describe("replies to Galaxus", () => {
  it("fills the order, the parcel and the date; leaves the rest in brackets", () => {
    const f = shipped();
    const text = galaxusDraft({ key: "G1", lang: "de", facts: f, assessment: assessGalaxusOrder(f, NOW) })!;
    expect(text).toContain("214108517");
    expect(text).toContain("99.60.123456.12345678");
    expect(text).toContain("12.12.2026");
    expect(placeholdersLeft(text)).toEqual([]);
    const g4 = galaxusDraft({ key: "G4", lang: "de", facts: f, assessment: assessGalaxusOrder(f, NOW) })!;
    expect(placeholdersLeft(g4)).toEqual(["[Nr.]"]);
  });
  it("credit note templates carry the number, amount and invoice", () => {
    const f = shipped();
    const text = galaxusDraft({ key: "G3b", lang: "fr", facts: f, assessment: assessGalaxusOrder(f, NOW), creditNote: { number: "GCN-1", amount: 108.1, invoices: ["GINVO-1"] } })!;
    expect(text).toContain("GCN-1");
    expect(text).toContain("108.10");
    expect(text).toContain("GINVO-1");
  });
  it("every template a rule names exists", () => {
    const all = [facts(), shipped(), shipped({ returns: [{ kind: "UNDELIVERABLE", status: "received", at: "2026-12-15T00:00:00Z", parcel: null }] }), facts({ cancelledAt: "2026-12-10T00:00:00Z" })];
    for (const f of all) {
      for (const a of assessGalaxusOrder(f, NOW).answers) {
        if (!a.template) continue;
        const key = templateKey(a.template);
        expect(key, a.template).not.toBeNull();
        expect(galaxusDraft({ key: key!, lang: "fr", facts: f, assessment: assessGalaxusOrder(f, NOW) }), a.template).not.toBeNull();
      }
    }
  });
  it("the Gorgias card row is numbered as Galaxus quotes it", () => {
    const f = shipped();
    const row = galaxusRow({ ...f, assessment: assessGalaxusOrder(f, NOW), requests: [] }, "https://app.example");
    expect(row.numero).toBe("214108517");
    expect(row.fiche_lien).toBe("https://app.example/sav/commande?q=214108517");
    expect(row.suivi_lien).toContain("post.ch");
    expect(row.modele).toMatch(/^SAV G1\. /);
  });
});
