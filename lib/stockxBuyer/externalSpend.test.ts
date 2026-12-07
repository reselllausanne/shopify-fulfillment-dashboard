import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { recordExternalSpend, sumExternalSpend, sumExternalSpendSince } from "./externalSpend";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("sumExternalSpend", () => {
  it("sums rows since a time and skips junk", () => {
    const raw = [
      JSON.stringify({ at: "2026-12-07T21:00:00Z", totalChf: 100.5 }),
      JSON.stringify({ at: "2026-12-07T23:00:00Z", totalChf: 50 }),
      JSON.stringify({ at: "2026-12-08T09:15:00Z", totalChf: 0 }),
      JSON.stringify({ at: "bad", totalChf: 10 }),
      "{not json",
      "",
    ].join("\n");
    expect(sumExternalSpend(raw, Date.parse("2026-12-07T22:00:00Z"))).toEqual({ totalChf: 50, count: 1 });
    expect(sumExternalSpend(raw, 0)).toEqual({ totalChf: 150.5, count: 2 });
  });
});

describe("recordExternalSpend", () => {
  it("appends one line per purchase and ignores non-positive totals", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ext-spend-"));
    dirs.push(dir);
    const file = path.join(dir, "sub", "external-spend.jsonl");
    await recordExternalSpend({ source: "express_daily_buy", orderRef: "#8045", stockxOrderNumber: "01-X", totalChf: 212.345 }, file);
    await recordExternalSpend({ source: "confirm", orderRef: null, stockxOrderNumber: null, totalChf: NaN }, file);
    await recordExternalSpend({ source: "confirm", orderRef: "#1", stockxOrderNumber: null, totalChf: 80 }, file);
    const lines = readFileSync(file, "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0])).toMatchObject({ source: "express_daily_buy", orderRef: "#8045", totalChf: 212.35 });
    expect(await sumExternalSpendSince(0, file)).toEqual({ totalChf: 292.35, count: 2 });
    expect(await sumExternalSpendSince(0, path.join(dir, "missing.jsonl"))).toEqual({ totalChf: 0, count: 0 });
  });
});
