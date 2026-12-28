import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const dir = vi.hoisted(() => {
  const d = `${process.env.TMPDIR ?? "/tmp"}/buyer-alive-${process.pid}-${Math.random().toString(36).slice(2)}`;
  process.env.STOCKX_BUYER_DIR = d;
  return d;
});
import { buyerDownMessage, OFF_BY_HAND_REMIND_MS, PAUSED_TOO_LONG_MS, readBuyerFacts, SILENT_MS, type BuyerFacts } from "./aliveWatch";
import { startBuyer, stopBuyer } from "./control";
import { isOn, PAUSE_MAX_MS, readPause } from "./ledger";

const NOW = Date.parse("2026-12-28T20:00:00Z");
const facts = (o: Partial<BuyerFacts> = {}): BuyerFacts => ({ on: true, offByHand: null, halted: false, pause: null, heartbeatAt: NOW - 60_000, ...o });
const file = (n: string) => path.join(dir, n);
const age = async (n: string, ms: number) => fs.utimes(file(n), new Date(Date.now() - ms), new Date(Date.now() - ms));

beforeEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
  await fs.mkdir(dir, { recursive: true });
});
afterAll(() => fs.rm(dir, { recursive: true, force: true }));

describe("buyerDownMessage", () => {
  it("says nothing while the buyer lives, is halted (rings by itself), or logs in", () => {
    expect(buyerDownMessage(facts(), NOW)).toBeNull();
    expect(buyerDownMessage(facts({ halted: true, heartbeatAt: null }), NOW)).toBeNull();
    expect(buyerDownMessage(facts({ pause: { reason: "reconnexion StockX", at: NOW }, heartbeatAt: NOW - 40 * 60_000 }), NOW)).toBeNull();
  });

  it("2026-12-28: switched off by nobody → rings at once", () => {
    expect(buyerDownMessage(facts({ on: false }), NOW)).toMatchObject({ priority: "high", dedupeKey: "buyer-down:unknown" });
  });

  it("rings when it is on and silent, or when a pause does not end", () => {
    expect(buyerDownMessage(facts({ heartbeatAt: NOW - SILENT_MS - 1 }), NOW)?.dedupeKey).toBe("buyer-down:silent");
    expect(buyerDownMessage(facts({ pause: { reason: "x", at: NOW }, heartbeatAt: NOW - PAUSED_TOO_LONG_MS - 1 }), NOW)?.dedupeKey).toBe("buyer-down:paused");
  });

  it("switched off by hand: only a reminder after 12 h, with the reason", () => {
    expect(buyerDownMessage(facts({ on: false, offByHand: { at: NOW - OFF_BY_HAND_REMIND_MS + 1, reason: null } }), NOW)).toBeNull();
    expect(buyerDownMessage(facts({ on: false, offByHand: { at: NOW - OFF_BY_HAND_REMIND_MS, reason: "manettes GTA" } }), NOW)?.message).toBe("Éteints à la main depuis 12 h (manettes GTA). Les commandes attendent.");
  });
});

describe("the switch, on real files", () => {
  it("a pause stops the buyer without touching its switch, and ends when the file goes", async () => {
    await startBuyer();
    await fs.writeFile(file("buyer.pause"), "reconnexion StockX\n");
    expect(await isOn()).toBe(false);
    expect((await readPause())?.reason).toBe("reconnexion StockX");
    expect((await readBuyerFacts()).on).toBe(true);
    await fs.rm(file("buyer.pause"));
    expect(await isOn()).toBe(true);
  });

  it("a pause left behind by a repair that died ends by itself", async () => {
    await startBuyer();
    await fs.writeFile(file("buyer.pause"), "x");
    await age("buyer.pause", PAUSE_MAX_MS + 1_000);
    expect(await isOn()).toBe(true);
  });

  it("stop leaves a note, start removes it", async () => {
    await startBuyer();
    await stopBuyer("manettes GTA");
    expect(await readBuyerFacts()).toMatchObject({ on: false, offByHand: { reason: "manettes GTA" } });
    await startBuyer();
    expect(await readBuyerFacts()).toMatchObject({ on: true, offByHand: null });
  });

  it("just switched on: the old heartbeat does not ring", async () => {
    await fs.writeFile(file("buyer.heartbeat"), "0");
    await age("buyer.heartbeat", 3 * 3_600_000);
    await startBuyer();
    expect(buyerDownMessage(await readBuyerFacts(), Date.now())).toBeNull();
    await age("buyer.on", 3 * 3_600_000);
    expect(buyerDownMessage(await readBuyerFacts(), Date.now())?.dedupeKey).toBe("buyer-down:silent");
  });
});
