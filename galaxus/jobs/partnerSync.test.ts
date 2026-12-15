import { describe, expect, it, vi } from "vitest";

const queryRaw = vi.fn();
vi.mock("@/app/lib/prisma", () => ({ prisma: { $queryRaw: (...args: unknown[]) => queryRaw(...args) } }));

import { loadLatestPartnerUploadIds } from "@/galaxus/jobs/partnerSync";

describe("loadLatestPartnerUploadIds", () => {
  it("returns one newest upload id per partner", async () => {
    queryRaw.mockResolvedValueOnce([{ id: "u-ner" }, { id: "u-xnt" }]);
    await expect(loadLatestPartnerUploadIds()).resolves.toEqual(["u-ner", "u-xnt"]);
    const sql = String((queryRaw.mock.calls[0][0] as { strings?: string[]; sql?: string }).sql ?? "");
    expect(sql).toContain("DISTINCT ON");
    expect(sql).toContain("DESC");
  });

  it("scopes to one partner key when given", async () => {
    queryRaw.mockResolvedValueOnce([{ id: "u-ner" }]);
    await loadLatestPartnerUploadIds("NER");
    const q = queryRaw.mock.calls[1][0] as { sql: string; values: unknown[] };
    expect(q.values).toContain("ner");
  });
});
