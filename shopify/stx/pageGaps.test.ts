import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { goneVariants, readGaps, writeGaps } from "./pageGaps";

describe("sizes a page does not have", () => {
  it("are kept between passes, and looked for again after a day and a half", () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "gaps-")), "sub", "gaps.json");
    expect(readGaps(file).size).toBe(0);
    const now = 1_800_000_000_000;
    writeGaps(file, new Map([["stx_a", now], ["stx_b", now - 40 * 3_600_000]]));
    expect([...readGaps(file, now).keys()]).toEqual(["stx_a"]);
  });

  it("reads which size of a refused line is gone, and only that one", () => {
    const line = { variants: [{ id: "v0" }, { id: "v1" }, { id: "v2" }] };
    expect(goneVariants(line, "variants.0.id: Product variant does not exist; variants.2.id: Product variant does not exist")).toEqual(["v0", "v2"]);
    expect(goneVariants(line, "Throttled")).toEqual([]);
    expect(goneVariants(undefined, "variants.0.id: Product variant does not exist")).toEqual([]);
  });
});
