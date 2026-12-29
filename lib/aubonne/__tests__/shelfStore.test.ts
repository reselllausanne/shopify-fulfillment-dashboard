import { mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { answerShelfCheck, pendingWaitUntil, readShelfChecks, writeShelfChecks, type ShelfChecks } from "@/lib/aubonne/shelfStore";

describe("pendingWaitUntil", () => {
  const now = Date.parse("2026-12-15T10:00:00Z");
  it("told: 5 days after the order at most; nobody told yet: two days more", () => {
    const o = { status: "pending" as const, orderedAt: "2026-12-14T10:00:00Z", deadline: null };
    expect(pendingWaitUntil({ ...o, notifiedAt: "2026-12-14T11:00:00Z" }, now)?.toISOString()).toBe("2026-12-19T10:00:00.000Z");
    expect(pendingWaitUntil(o, now)?.toISOString()).toBe("2026-12-21T10:00:00.000Z");
  });
  it("no answer, or answered: nothing to wait for", () => {
    expect(pendingWaitUntil({ status: "no", orderedAt: "2026-12-14T10:00:00Z", deadline: null }, now)).toBeNull();
    expect(pendingWaitUntil({ status: "yes", orderedAt: "2026-12-14T10:00:00Z", deadline: null }, now)).toBeNull();
  });
});

describe("answerShelfCheck", () => {
  it("records the answer on an open check and refuses an unknown line", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "shelf-"));
    const file = path.join(dir, "aubonne-checks.json");
    const checks: ShelfChecks = {
      "line-1": { lineId: "line-1", status: "pending", orderRef: "1", title: "t", size: null, priceChf: null, orderedAt: new Date().toISOString(), deadline: null, at: new Date().toISOString(), answeredAt: null },
    };
    await writeShelfChecks(checks, file);
    expect(await answerShelfCheck("line-1", "no", file)).toBe(true);
    expect((await readShelfChecks(file))["line-1"].status).toBe("no");
    expect(await answerShelfCheck("nope", "no", file)).toBe(false);
    expect(JSON.parse(await readFile(file, "utf8"))["line-1"].answeredAt).not.toBeNull();
  });
});
