import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import type { WarehouseDb } from "../db";
import {
  notifyUnitReceived,
  notifyUnitVoided,
  setReceivedUnitListener,
  setVoidedUnitListener,
  type ReceivedUnitFacts,
  type VoidedUnitFacts,
} from "../receiveHook";

// The listener is plugged in by the API route (the supplier orders); here a stand-in, the database is never read.
const db = {} as WarehouseDb;
const FACTS: ReceivedUnitFacts = { unitId: "U1", batchId: "B1", gtin: "0195866123456", size: "EU 42.5", actor: "logistics" };
const VOIDED: VoidedUnitFacts = { unitId: "U1", actor: "logistics" };

let logged: MockInstance<typeof console.error>;
beforeEach(() => {
  logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  setReceivedUnitListener(null);
  setVoidedUnitListener(null);
  logged.mockRestore();
});

describe("what the reception tells the rest of the app (receiveHook)", () => {
  it("without a listener (tests, scripts) nothing happens", async () => {
    await expect(notifyUnitReceived(db, FACTS)).resolves.toBeUndefined();
    expect(logged).not.toHaveBeenCalled();
  });

  it("hands the listener the database and the pair just received", async () => {
    const listener = vi.fn(async () => "done");
    setReceivedUnitListener(listener);
    await notifyUnitReceived(db, FACTS);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(db, FACTS);
  });

  it("a listener that fails, even before its first await, never throws into the reception", async () => {
    setReceivedUnitListener(() => {
      throw new Error("connection refused");
    });
    await expect(notifyUnitReceived(db, FACTS)).resolves.toBeUndefined();
    setReceivedUnitListener(async () => {
      throw new Error("boom");
    });
    await expect(notifyUnitReceived(db, FACTS)).resolves.toBeUndefined();
    // The listener logs its own failures; the module writes to the log from api/http.ts only (C22).
    expect(logged).not.toHaveBeenCalled();
  });

  it("stops waiting after its time; the listener finishes on its own", async () => {
    let release: () => void = () => undefined;
    let finished = false;
    setReceivedUnitListener(async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      finished = true;
    });
    await notifyUnitReceived(db, FACTS, 5);
    expect(finished).toBe(false);
    release();
    await vi.waitFor(() => expect(finished).toBe(true));
    expect(logged).not.toHaveBeenCalled();
  });
});

describe("what a cancelled scan tells the rest of the app (receiveHook)", () => {
  it("without a listener (tests, scripts) nothing happens", async () => {
    await expect(notifyUnitVoided(db, VOIDED)).resolves.toBeUndefined();
    expect(logged).not.toHaveBeenCalled();
  });

  it("hands its own listener the database and the pair, never the reception's listener", async () => {
    const received = vi.fn(async () => "done");
    const voided = vi.fn(async () => "done");
    setReceivedUnitListener(received);
    setVoidedUnitListener(voided);
    await notifyUnitVoided(db, VOIDED);
    expect(voided).toHaveBeenCalledTimes(1);
    expect(voided).toHaveBeenCalledWith(db, VOIDED);
    expect(received).not.toHaveBeenCalled();
    await notifyUnitReceived(db, FACTS);
    expect(received).toHaveBeenCalledTimes(1);
    expect(voided).toHaveBeenCalledTimes(1);
  });

  it("a listener that fails, even before its first await, never throws into the cancellation", async () => {
    setVoidedUnitListener(() => {
      throw new Error("connection refused");
    });
    await expect(notifyUnitVoided(db, VOIDED)).resolves.toBeUndefined();
    setVoidedUnitListener(async () => {
      throw new Error("boom");
    });
    await expect(notifyUnitVoided(db, VOIDED)).resolves.toBeUndefined();
    expect(logged).not.toHaveBeenCalled();
  });

  it("stops waiting after its time; the listener finishes on its own", async () => {
    let release: () => void = () => undefined;
    let finished = false;
    setVoidedUnitListener(async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      finished = true;
    });
    await notifyUnitVoided(db, VOIDED, 5);
    expect(finished).toBe(false);
    release();
    await vi.waitFor(() => expect(finished).toBe(true));
  });
});
