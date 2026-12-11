import { describe, expect, it, vi } from "vitest";
import {
  availableActions,
  classifyReturnForCleanup,
  countOpenByOrder,
  createSavCleanupActions,
  shopifyWriteFor,
  suggestDecision,
  type CheckFacts,
  type CleanupRow,
  type SavCleanupDeps,
  type SavCleanupRowFull,
} from "../savCleanup";

const now = new Date("2026-12-11T12:00:00Z");
const row = (over: Partial<CleanupRow> = {}): CleanupRow => ({
  id: "r1",
  platform: "shopify",
  localStatus: "pending_receipt",
  miraklStatus: "OPEN",
  externalOrderId: "#7000",
  createdAt: new Date("2026-12-05T10:00:00Z"),
  returnLabelNumber: "990100025900000105",
  rawJson: {},
  ...over,
});
const codes = (r: CleanupRow, m?: Map<string, number>) => classifyReturnForCleanup(r, now, m).map((x) => x.code);

describe("classifyReturnForCleanup", () => {
  it("leaves a fresh open return alone", () => {
    expect(codes(row())).toEqual([]);
  });

  it("flags the statuses ended on Shopify", () => {
    expect(codes(row({ localStatus: "canceled_on_shopify", miraklStatus: "CANCELED" }))).toEqual(["canceled_on_shopify"]);
    expect(codes(row({ localStatus: "closed_on_shopify", miraklStatus: "CLOSED" }))).toEqual(["closed_on_shopify"]);
    expect(codes(row({ localStatus: "missing_on_shopify", miraklStatus: null }))).toEqual(["missing_on_shopify"]);
  });

  it("flags a return waiting more than 21 days, saying when no label was ever made", () => {
    const old = new Date("2026-11-01T00:00:00Z");
    expect(codes(row({ createdAt: old }))).toEqual(["stale"]);
    const noLabel = classifyReturnForCleanup(row({ createdAt: old, returnLabelNumber: null }), now);
    expect(noLabel[0].code).toBe("stale_no_label");
    expect(noLabel[0].text).toMatch(/Aucune étiquette retour depuis 40 jours/);
    expect(codes(row({ createdAt: new Date("2026-11-25T00:00:00Z") }))).toEqual([]);
  });

  it("flags a failed receipt with its message", () => {
    const r = classifyReturnForCleanup(row({ localStatus: "failed", failureMessage: "Shopify down" }), now);
    expect(r[0]).toEqual({ code: "failed", text: "Une réception a échoué : Shopify down." });
  });

  it("flags Shopify disagreeing with us, both ways", () => {
    expect(codes(row({ miraklStatus: "CANCELED" }))).toEqual(["disagree"]);
    expect(codes(row({ localStatus: "inspected", miraklStatus: "CLOSED" }))).toEqual(["disagree"]);
    expect(codes(row({ localStatus: "completed", miraklStatus: "OPEN" }))).toEqual(["disagree"]);
    // Settled by a SAV decision: not flagged again.
    expect(codes(row({ localStatus: "completed", miraklStatus: "OPEN", rawJson: { savCleanup: { at: "2026-12-10" } } }))).toEqual([]);
  });

  it("flags Decathlon saying received while we wait", () => {
    const r = classifyReturnForCleanup(row({ platform: "decathlon", miraklStatus: "RECEIVED", createdAt: new Date("2026-07-12") }), now);
    expect(r.map((x) => x.code)).toEqual(["stale", "disagree"]);
    expect(r[1].text).toMatch(/Decathlon dit « RECEIVED »/);
  });

  it("flags two open returns on one order", () => {
    const a = row({ id: "a" });
    const b = row({ id: "b", localStatus: "missing_on_shopify" });
    const done = row({ id: "c", localStatus: "completed", miraklStatus: "CLOSED" });
    const m = countOpenByOrder([a, b, done]);
    expect(m.get("#7000")).toBe(2);
    expect(codes(a, m)).toEqual(["duplicate"]);
    expect(codes(done, m)).toEqual([]);
  });

  it("flags an action left in progress", () => {
    expect(codes(row({ localStatus: "refunding", updatedAt: new Date("2026-12-11T10:00:00Z") }))).toEqual(["stuck"]);
    expect(codes(row({ localStatus: "refunding", updatedAt: new Date("2026-12-11T11:55:00Z") }))).toEqual([]);
  });
});

const facts = (over: Partial<CheckFacts> = {}): CheckFacts => ({
  localStatus: "pending_receipt",
  platform: "shopify",
  createdAt: "2026-10-20T10:00:00Z",
  ageDays: 52,
  hasLabel: true,
  receivedHere: null,
  inspected: false,
  refundedByApp: false,
  shopify: { found: true, status: "OPEN", closedAt: null, orderCancelledAt: null, financialStatus: "PAID", refundsSinceReturn: [], storeCreditsSinceReturn: [] },
  parcel: { status: "NOT_YET_SENT", text: "Pas encore remis", lastScanAt: null },
  ...over,
});

describe("suggestDecision", () => {
  it("says already refunded on Shopify → close", () => {
    const s = suggestDecision(facts({ shopify: { ...facts().shopify!, status: "CLOSED", refundsSinceReturn: [{ at: "2026-11-12T09:00:00Z", amount: 120, currency: "CHF", method: "en avoir", note: null }] } }));
    expect(s.action).toBe("close_done");
    expect(s.text).toMatch(/Déjà remboursé sur Shopify le 12\.11\.2026 : 120\.00 CHF, en avoir/);
  });

  it("says never sent for 52 days → close without refund", () => {
    expect(suggestDecision(facts())).toMatchObject({ action: "close_no_refund" });
    expect(suggestDecision(facts()).text).toMatch(/jamais envoyé depuis 52 j/);
  });

  it("says delivered here, not checked → check", () => {
    expect(suggestDecision(facts({ receivedHere: { at: "2026-11-02T00:00:00Z", how: "scan retour à l'entrepôt" } })).action).toBe("mark_received");
    expect(suggestDecision(facts({ parcel: { status: "DELIVERED", text: "Distribué", lastScanAt: null } })).action).toBe("ask_theo");
  });

  it("says wait while the parcel moves, cancel when Shopify cancelled", () => {
    expect(suggestDecision(facts({ parcel: { status: "ON_GOING_DELIVERY", text: "En route", lastScanAt: null } })).action).toBe("wait");
    expect(suggestDecision(facts({ parcel: null, shopify: { ...facts().shopify!, status: "CANCELED" } })).action).toBe("cancel");
    expect(suggestDecision(facts({ parcel: null, shopify: { ...facts().shopify!, found: false, status: null } })).action).toBe("cancel");
  });

  it("never suggests a second refund on a checked pair already refunded", () => {
    const s = suggestDecision(facts({ localStatus: "inspected", shopify: { ...facts().shopify!, refundsSinceReturn: [{ at: "2026-11-12T09:00:00Z", amount: 50, currency: "CHF", method: "TWINT", note: null }] } }));
    expect(s.action).toBe("close_done");
    expect(suggestDecision(facts({ localStatus: "inspected" })).action).toBe("refund");
  });
});

describe("availableActions / shopifyWriteFor", () => {
  it("offers only what fits the state", () => {
    expect(availableActions(row())).toEqual(["close_done", "close_no_refund", "mark_received", "cancel"]);
    expect(availableActions(row({ localStatus: "inspected" }))).toEqual(["close_done", "close_no_refund"]);
    expect(availableActions(row({ localStatus: "rejected" }))).toEqual(["reopen"]);
    expect(availableActions(row({ localStatus: "completed", rawJson: { opsRefund: { amount: "10" } } }))).toEqual([]);
    expect(availableActions(row({ localStatus: "refunding" }))).toEqual([]);
    expect(availableActions(row({ localStatus: "closed_on_shopify" }))).toContain("reopen");
  });

  it("maps each action to the Shopify write it would need", () => {
    expect(shopifyWriteFor("close_done", "shopify", "OPEN").write?.mutation).toBe("returnClose");
    expect(shopifyWriteFor("close_done", "shopify", "CLOSED").write).toBeNull();
    expect(shopifyWriteFor("cancel", "shopify", "REQUESTED").write?.mutation).toBe("returnCancel");
    expect(shopifyWriteFor("reopen", "shopify", "CLOSED").write?.mutation).toBe("returnReopen");
    expect(shopifyWriteFor("reopen", "shopify", "CANCELED").write).toBeNull();
    expect(shopifyWriteFor("mark_received", "shopify", "OPEN").write).toBeNull();
    expect(shopifyWriteFor("close_done", "decathlon", "RECEIVED").write).toBeNull();
  });
});

function harness(start: Partial<SavCleanupRowFull> = {}, opts: { enabled?: boolean; live?: string | null; evidence?: boolean } = {}) {
  let current: SavCleanupRowFull = { ...(row() as SavCleanupRowFull), externalReturnId: "gid://shopify/Return/1", auditLogJson: [], ...start };
  const shopifyWrite = vi.fn(async () => ({ status: "CLOSED" }));
  const deps: SavCleanupDeps = {
    findRow: async () => current,
    updateIfStatus: vi.fn(async (_id, from, data) => {
      if (current.localStatus !== from) return 0;
      current = { ...current, ...(data as any) };
      return 1;
    }),
    liveStatus: async () => (opts.live === undefined ? "OPEN" : opts.live),
    evidenceHere: async () => (opts.evidence ? { how: "scan retour à l'entrepôt", at: "2026-12-01T00:00:00Z" } : null),
    shopifyWrite,
    shopifyEnabled: () => opts.enabled ?? false,
    now: () => now,
  };
  return { actions: createSavCleanupActions(deps), deps, shopifyWrite, get: () => current };
}

describe("SAV cleanup actions", () => {
  it("needs a reason", async () => {
    const h = harness();
    await expect(h.actions.run({ id: "r1", action: "close_done", reason: " ", by: "SAV", confirm: true })).rejects.toThrow(/raison/);
  });

  it("previews without writing, then closes locally and journals", async () => {
    const h = harness({ localStatus: "closed_on_shopify", miraklStatus: "CLOSED" }, { live: "CLOSED" });
    const preview = await h.actions.run({ id: "r1", action: "close_done", reason: "remboursé à la main le 12.11", by: "SAV" });
    expect(preview.done).toBe(false);
    expect(preview.plan.local).toMatch(/→ « terminé »/);
    expect(h.deps.updateIfStatus).not.toHaveBeenCalled();

    const done = await h.actions.run({ id: "r1", action: "close_done", reason: "remboursé à la main le 12.11", by: "SAV", confirm: true, opKey: "k1" });
    expect(done.done).toBe(true);
    const r = h.get() as any;
    expect(r.localStatus).toBe("completed");
    expect(r.processStep).toBe("close_done");
    expect(r.auditLogJson.at(-1)).toMatchObject({ step: "sav_cleanup", action: "close_done", reason: "remboursé à la main le 12.11", by: "SAV", fromLocalStatus: "closed_on_shopify", shopify: null, opKey: "k1" });
    expect(h.shopifyWrite).not.toHaveBeenCalled();
  });

  it("is idempotent on the same opKey", async () => {
    const h = harness();
    await h.actions.run({ id: "r1", action: "close_no_refund", reason: "jamais envoyé", by: "SAV", confirm: true, opKey: "k2" });
    const again = await h.actions.run({ id: "r1", action: "close_no_refund", reason: "jamais envoyé", by: "SAV", confirm: true, opKey: "k2" });
    expect(again.repeated).toBe(true);
    expect(h.deps.updateIfStatus).toHaveBeenCalledTimes(1);
    expect((h.get() as any).localStatus).toBe("rejected");
  });

  it("refuses a Shopify write while SAV_ACTIONS_ENABLED is off, and sends it once when on", async () => {
    const off = harness();
    await expect(off.actions.run({ id: "r1", action: "close_done", reason: "déjà traité", by: "SAV", confirm: true, withShopify: true })).rejects.toThrow(/coupées/);
    expect(off.shopifyWrite).not.toHaveBeenCalled();

    const on = harness({}, { enabled: true });
    const preview = await on.actions.run({ id: "r1", action: "close_done", reason: "déjà traité", by: "SAV", withShopify: true });
    expect(preview.plan.shopifyNote).toMatch(/returnClose/);
    expect(on.shopifyWrite).not.toHaveBeenCalled();
    await on.actions.run({ id: "r1", action: "close_done", reason: "déjà traité", by: "SAV", confirm: true, withShopify: true });
    expect(on.shopifyWrite).toHaveBeenCalledWith("returnClose", "gid://shopify/Return/1");
    expect((on.get() as any).miraklStatus).toBe("CLOSED");
  });

  it("marks received only with proof the parcel is here, and never restocks", async () => {
    const none = harness();
    await expect(none.actions.run({ id: "r1", action: "mark_received", reason: "client dit envoyé", condition: "ok", by: "SAV", confirm: true })).rejects.toThrow(/demande à Théo/);
    const here = harness({}, { evidence: true });
    await here.actions.run({ id: "r1", action: "mark_received", reason: "trouvé au dépôt", condition: "worn", by: "SAV", confirm: true });
    const r = here.get() as any;
    expect(r.localStatus).toBe("inspected");
    expect(r.rawJson.opsInspection).toMatchObject({ condition: "worn", restocked: false, bySav: true });
  });

  it("reopens to the right step, but never a file refunded by the app", async () => {
    const h = harness({ localStatus: "rejected" });
    await h.actions.run({ id: "r1", action: "reopen", reason: "colis arrivé finalement", by: "SAV", confirm: true });
    expect((h.get() as any).localStatus).toBe("pending_receipt");
    const inspected = harness({ localStatus: "rejected", rawJson: { opsInspection: { condition: "ok" } } });
    await inspected.actions.run({ id: "r1", action: "reopen", reason: "erreur de refus", by: "SAV", confirm: true });
    expect((inspected.get() as any).localStatus).toBe("inspected");
    const refunded = harness({ localStatus: "completed", rawJson: { opsRefund: { amount: "10" } } });
    await expect(refunded.actions.run({ id: "r1", action: "reopen", reason: "test", by: "SAV", confirm: true })).rejects.toThrow(/2e remboursement/);
  });

  it("loses cleanly to a concurrent change", async () => {
    const h = harness();
    (h.deps.updateIfStatus as any).mockResolvedValueOnce(0);
    await expect(h.actions.run({ id: "r1", action: "cancel", reason: "annulé", by: "SAV", confirm: true })).rejects.toThrow(/changé d'état/);
  });
});
