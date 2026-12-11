import type { Prisma } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { RECEIVE_AUTO, entry, historyOf, withEntry } from "../history";
import type { HistoryEntry } from "../types";

/**
 * The order's history stays readable on a big order: one step per pair scanned at the reception must never push out
 * who created, sent, paid or cancelled it.
 */

const at = (n: number) => new Date(Date.UTC(2026, 11, 1, 8, 0, n));
const json = (entries: HistoryEntry[]) => entries as unknown as Prisma.JsonValue;
const scans = (from: number, count: number) => Array.from({ length: count }, (_, i) => entry(at(from + i), "logistics", RECEIVE_AUTO, { note: `scan ${from + i}` }));

describe("order history", () => {
  it("appends below the cap", () => {
    const before = [entry(at(0), "admin", "CREATE", { to: "DRAFT" })];
    const after = historyOf(withEntry(json(before), entry(at(1), "admin", "STATUS", { from: "DRAFT", to: "ORDERED" })) as Prisma.JsonValue);
    expect(after.map((e) => e.action)).toEqual(["CREATE", "STATUS"]);
  });

  it("past 200 steps, the oldest automatic receptions make room: the people's steps stay", () => {
    const people = [
      entry(at(0), "admin", "CREATE", { to: "DRAFT" }),
      entry(at(1), "admin", "STATUS", { from: "DRAFT", to: "ORDERED" }),
      entry(at(2), "admin", "STATUS", { from: "ORDERED", to: "PAID" }),
    ];
    let history = json([...people, ...scans(10, 197)]);
    for (let i = 0; i < 5; i += 1) history = withEntry(history, entry(at(500 + i), "logistics", RECEIVE_AUTO, { note: `late scan ${i}` })) as Prisma.JsonValue;
    const after = historyOf(history);
    expect(after).toHaveLength(200);
    expect(after.slice(0, 3)).toEqual(people);
    expect(after[3].note).toBe("scan 15");
    expect(after[after.length - 1].note).toBe("late scan 4");
  });

  it("a step by a person past the cap is kept, the oldest scan goes", () => {
    const history = json([entry(at(0), "admin", "CREATE"), ...scans(10, 199)]);
    const after = historyOf(withEntry(history, entry(at(900), "admin", "CANCEL_LINE", { note: "Ligne 3 annulée." })) as Prisma.JsonValue);
    expect(after).toHaveLength(200);
    expect(after[0].action).toBe("CREATE");
    expect(after[1].note).toBe("scan 11");
    expect(after[after.length - 1]).toMatchObject({ action: "CANCEL_LINE", note: "Ligne 3 annulée." });
  });

  it("without automatic receptions to drop, the oldest steps go, as before", () => {
    const history = json(Array.from({ length: 200 }, (_, i) => entry(at(i), "admin", "EDIT", { note: `edit ${i}` })));
    const after = historyOf(withEntry(history, entry(at(999), "admin", "EDIT", { note: "edit last" })) as Prisma.JsonValue);
    expect(after).toHaveLength(200);
    expect(after[0].note).toBe("edit 1");
    expect(after[after.length - 1].note).toBe("edit last");
  });
});
