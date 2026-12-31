import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { appendScan, readPhoto, readScans, savePhoto, scansCsv, type ScanEntry } from "../scanLog";

const item = (priceChf: number): ScanEntry["items"][number] => ({
  styleColor: "HF7052-010", name: "AIR MAX; GS", priceChf, retailChf: 130, code: "INCONNU", buy: [], maybe: [], inStore: [],
  maxBuyChf: null, shelfKnown: true, note: null, shelf: [{ gtin: "1", sizeEu: "38", level: "LOW" }, { gtin: "2", sizeEu: "39", level: "OOS" }],
});

describe("scan log", () => {
  let dir = "";
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it("keeps photos and lines, exports the latest price per style", async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "scan-"));
    process.env.AUBONNE_SCAN_DIR = dir;
    const id = await savePhoto(Buffer.from("x"));
    expect((await readPhoto(id))?.toString()).toBe("x");
    expect(await readPhoto("../../etc/passwd")).toBeNull();
    await appendScan({ id, at: "a", items: [item(55)], error: null });
    await appendScan({ id: "second", at: "b", items: [item(45)], error: null });
    const csv = scansCsv(await readScans()).split("\n");
    await appendScan({ id: "second", at: "b", items: [item(45)], error: null });
    expect(await readScans()).toHaveLength(2);
    expect(csv).toHaveLength(2);
    expect(csv[1]).toBe('b;HF7052-010;"AIR MAX; GS";45;130;INCONNU;38:LOW;;38=1 39=2');
  });
});
