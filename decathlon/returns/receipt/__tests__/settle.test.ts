import { beforeEach, describe, expect, it, vi } from "vitest";

const { rows, mockClose, mockOpen } = vi.hoisted(() => ({ rows: new Map<string, any>(), mockClose: vi.fn(), mockOpen: vi.fn() }));

/** A small table: the claim, the steps and the audit log are really kept from one try to the next. */
vi.mock("@/app/lib/prisma", () => {
  const update = async ({ where, data }: any) => Object.assign(rows.get(where.id), data, { updatedAt: new Date() });
  const tx = { $queryRawUnsafe: async (_sql: string, id: string) => (rows.has(id) ? [{ ...rows.get(id) }] : []), marketplaceReturn: { update } };
  return {
    prisma: {
      $transaction: async (fn: any) => fn(tx),
      marketplaceReturn: { update, findMany: async ({ where }: any) => [...rows.values()].filter((r) => where.localStatus.in.includes(r.localStatus)).map((r) => ({ ...r })) },
    },
  };
});
vi.mock("@/lib/sav/tasks", () => ({ closeReturnTasksForFile: (...a: any[]) => mockClose(...a) }));
vi.mock("@/shopify/returns/opsReturnFlow", () => ({ openTaskForInspectedFile: (...a: any[]) => mockOpen(...a) }));

import { refundAmountFor } from "../process";
import { settleInspectedDecathlonReturns } from "../settle";
import { canSettleDecathlonReturn } from "../settleRule";

const RETURN_ID = "6f993845-bccd-4c74-ab1a-5262ef4947d6";
const hoursAgo = (n: number) => new Date(Date.now() - n * 3_600_000);

function file(over: Record<string, unknown> = {}) {
  const r = {
    id: "r1", platform: "decathlon", externalReturnId: RETURN_ID, externalOrderId: "CH1-A", externalOrderLineId: "CH1-A-1", returnAmount: 143, currency: "CHF", quantity: 1, apiSource: "rt11",
    localStatus: "inspected", processStep: "awaiting_refund", miraklStatus: "IN_PROGRESS", failureMessage: null, auditLogJson: [{ at: hoursAgo(1).toISOString(), step: "ops_return_inspected", ok: true }],
    receiveActionId: null, refundIdsJson: null, closeActionId: null, receivedAt: hoursAgo(1), updatedAt: hoursAgo(1), rawJson: { opsInspection: { condition: "ok", restocked: true } }, ...over,
  };
  rows.set(r.id, r);
  return r;
}

/** Decathlon, as far as a return is concerned. */
function mirakl(opts: { refund?: (n: number) => void; total?: number; quantity?: number } = {}) {
  const line = { order_line_id: "CH1-A-1", total_price: opts.total ?? 143, quantity: opts.quantity ?? 1, refunds: [] as any[] };
  const state = { value: "IN_PROGRESS" };
  let tries = 0;
  return {
    line,
    state,
    getOrder: vi.fn(async () => structuredClone({ orders: [{ order_lines: [line] }] })),
    receiveReturnsRt25: vi.fn(async ([id]: string[]) => {
      if (state.value !== "IN_PROGRESS") return { return_errors: [{ id, message: "Return is in invalid state" }] };
      state.value = "RECEIVED";
      return { return_success: [{ id }] };
    }),
    refundOrderLines: vi.fn(async (body: any) => {
      tries += 1;
      opts.refund?.(tries);
      line.refunds.push({ amount: body.refunds[0].amount, quantity: body.refunds[0].quantity });
      return { refunds: [{ refund_id: `rf${tries}` }] };
    }),
    closeReturnsRt27: vi.fn(async ([id]: string[]) => {
      state.value = "CLOSED";
      return { return_success: [{ id }] };
    }),
    listReturnsRt11: vi.fn(async () => ({ data: [{ id: RETURN_ID, state: state.value }] })),
  };
}
const settle = (client: any) => settleInspectedDecathlonReturns({ client });
/** The next try comes 30 minutes after a refusal. */
const later = () => {
  const log = rows.get("r1").auditLogJson;
  log.at(-1).at = hoursAgo(1).toISOString();
};
const refused = (message: string) => () => {
  throw new Error(`Mirakl request failed (400): ${message}`);
};

beforeEach(() => {
  rows.clear();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.stubEnv("RETURN_AUTOMATION_DRY_RUN", "false");
  mockClose.mockResolvedValue(1);
  mockOpen.mockResolvedValue({ id: "t1" });
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

describe("a Decathlon return checked « ok » is refunded by itself", () => {
  it("receives, refunds what the customer paid, closes, and closes the customer-service task", async () => {
    file();
    const api = mirakl();
    const [r] = await settle(api);
    expect(r).toMatchObject({ ok: true, localStatus: "completed", processStep: "close_done" });
    expect(api.refundOrderLines.mock.calls[0][0]).toMatchObject({ order_tax_mode: "TAX_INCLUDED", refunds: [{ order_line_id: "CH1-A-1", amount: 143, quantity: 1 }] });
    expect(api.state.value).toBe("CLOSED");
    expect(mockClose).toHaveBeenCalledWith("r1", expect.stringContaining("Remboursé automatiquement"), "Decathlon");
    expect(await settle(api)).toEqual([]);
    expect(api.refundOrderLines).toHaveBeenCalledTimes(1);
  });

  it("never touches a pair not ok, an undelivered parcel, another channel, nor anything in rehearsal", async () => {
    file({ rawJson: { opsInspection: { condition: "worn", restocked: false } } });
    file({ id: "r2", rawJson: { kind: "UNDELIVERABLE", opsInspection: { restocked: true } } });
    file({ id: "r3", platform: "galaxus" });
    const api = mirakl();
    expect(await settle(api)).toEqual([]);
    vi.stubEnv("RETURN_AUTOMATION_DRY_RUN", "true");
    file();
    expect(await settle(api)).toEqual([]);
    expect(api.receiveReturnsRt25).not.toHaveBeenCalled();
    expect(rows.get("r1").localStatus).toBe("inspected");
  });

  it("tries again until Decathlon's balance allows it, without a second task, without filling the log", async () => {
    file();
    const api = mirakl({ refund: (n) => n <= 3 && refused("The shop does not have a sufficient PAYABLE balance for the refund")() });
    expect((await settle(api))[0]).toMatchObject({ ok: false, localStatus: "inspected" });
    // Too early for a second try.
    expect(await settle(api)).toEqual([]);
    for (let i = 0; i < 2; i += 1) {
      later();
      expect((await settle(api))[0].ok).toBe(false);
    }
    expect(rows.get("r1").auditLogJson.filter((e: any) => e.ok === false)).toHaveLength(1);
    expect(mockOpen).not.toHaveBeenCalled();
    later();
    expect((await settle(api))[0].ok).toBe(true);
    expect(api.line.refunds).toHaveLength(1);
    expect(rows.get("r1")).toMatchObject({ localStatus: "completed", failureMessage: null });
  });

  it("tells customer service after a day of refusals", async () => {
    file({ receivedAt: hoursAgo(30) });
    await settle(mirakl({ refund: refused("Refund not allowed") }));
    expect(mockOpen).toHaveBeenCalledTimes(1);
    expect(mockOpen.mock.calls[0][2].note).toMatch(/portail Decathlon/);
  });

  it("does not refund twice when the answer of the first refund was lost", async () => {
    file();
    const api = mirakl();
    api.refundOrderLines.mockImplementationOnce(async (body: any) => {
      api.line.refunds.push({ amount: body.refunds[0].amount, quantity: 1 });
      throw new Error("fetch failed");
    });
    expect((await settle(api))[0].ok).toBe(false);
    later();
    expect((await settle(api))[0].ok).toBe(true);
    expect(api.refundOrderLines).toHaveBeenCalledTimes(1);
  });

  it("the same with two pairs on the line: the lost one counts, the other pair stays the customer's", async () => {
    file({ returnAmount: 143 });
    const api = mirakl({ total: 286, quantity: 2 });
    api.refundOrderLines.mockImplementationOnce(async (body: any) => {
      api.line.refunds.push({ amount: body.refunds[0].amount, quantity: 1 });
      throw new Error("socket hang up");
    });
    await settle(api);
    later();
    expect((await settle(api))[0].ok).toBe(true);
    expect(api.line.refunds).toEqual([{ amount: 143, quantity: 1 }]);
  });

  it("refunds when the return was closed on the portal without refund, and closes when it was refunded there", async () => {
    file();
    const api = mirakl();
    api.state.value = "CLOSED";
    api.closeReturnsRt27.mockResolvedValue({ return_errors: [{ id: RETURN_ID, message: "Return is in invalid state" }] } as any);
    expect((await settle(api))[0].ok).toBe(true);
    expect(api.line.refunds).toHaveLength(1);

    file();
    const portal = mirakl();
    portal.line.refunds.push({ amount: 143, quantity: 1 });
    expect((await settle(portal))[0].ok).toBe(true);
    expect(portal.refundOrderLines).not.toHaveBeenCalled();
  });

  it("takes again a return left in the middle by a stopped server, not one being refunded now", async () => {
    file({ localStatus: "processing", processStep: "receive_done", updatedAt: hoursAgo(0) });
    const api = mirakl();
    expect((await settle(api))[0]).toMatchObject({ ok: false, message: expect.stringContaining("already being processed") });
    file({ localStatus: "processing", processStep: "receive_done", updatedAt: hoursAgo(1) });
    expect((await settle(api))[0].ok).toBe(true);
  });
});

describe("refundAmountFor", () => {
  const facts = { total: 286, quantity: 2, refundedAmount: 0, refundedQuantity: 0 };
  it("gives the returned share, never more than what is left, and stops on a partial refund", () => {
    expect(refundAmountFor(facts, 1, 143, null)).toEqual({ done: false, amount: 143 });
    expect(refundAmountFor(facts, 2, 286, null)).toEqual({ done: false, amount: 286 });
    // Another pair of the line refunded earlier says nothing about this one.
    expect(refundAmountFor({ ...facts, refundedAmount: 143, refundedQuantity: 1 }, 1, 143, null)).toEqual({ done: false, amount: 143 });
    expect(refundAmountFor({ ...facts, refundedAmount: 20 }, 2, 286, null)).toEqual({ done: false, amount: 266 });
    expect(refundAmountFor({ ...facts, refundedAmount: 286, refundedQuantity: 2 }, 1, 143, null)).toEqual({ done: true });
    expect(() => refundAmountFor({ total: 143, quantity: 1, refundedAmount: 30, refundedQuantity: 1 }, 1, 143, null)).toThrow(/by hand/);
  });
});

it("only the desk's « ok » opens the way", () => {
  const base = { platform: "decathlon", localStatus: "inspected", externalReturnId: RETURN_ID, rawJson: { opsInspection: { restocked: true } } };
  expect(canSettleDecathlonReturn(base)).toBe(true);
  expect(canSettleDecathlonReturn({ ...base, localStatus: "pending_receipt" })).toBe(false);
  expect(canSettleDecathlonReturn({ ...base, externalReturnId: "undeliverable:99" })).toBe(false);
  expect(canSettleDecathlonReturn({ ...base, rawJson: null })).toBe(false);
});
