import { describe, expect, it } from "vitest";

import { chunkJsonlLines, parseBulkResultLine, toJsonl } from "./bulkMutation";

describe("toJsonl", () => {
  it("writes one JSON object per line with a trailing newline", () => {
    expect(toJsonl([{ a: 1 }, { b: "x" }])).toBe('{"a":1}\n{"b":"x"}\n');
    expect(toJsonl([])).toBe("");
  });
});

describe("chunkJsonlLines", () => {
  it("keeps every line once and remembers each chunk's offset", () => {
    const lines = Array.from({ length: 7 }, (_, i) => ({ i }));
    const chunks = chunkJsonlLines(lines, { maxLines: 3 });
    expect(chunks.map((c) => c.offset)).toEqual([0, 3, 6]);
    expect(chunks.flatMap((c) => c.lines)).toEqual(lines);
  });

  it("splits on bytes before the 100 MB cap", () => {
    const big = { s: "x".repeat(50) };
    const chunks = chunkJsonlLines([big, big, big], { maxBytes: 120 });
    expect(chunks.length).toBe(2);
    expect(chunks[0]!.lines.length).toBe(2);
    expect(chunks[1]!.offset).toBe(2);
  });
});

describe("parseBulkResultLine", () => {
  it("accepts a clean line", () => {
    const r = parseBulkResultLine({ data: { metafieldsSet: { metafields: [{ id: "1" }], userErrors: [] } }, __lineNumber: 4 });
    expect(r.lineNumber).toBe(4);
    expect(r.errors).toEqual([]);
  });

  it("collects userErrors with their field", () => {
    const r = parseBulkResultLine({
      data: { productVariantsBulkUpdate: { userErrors: [{ field: ["variants", "0", "price"], message: "invalid" }] } },
      __lineNumber: 0,
    });
    expect(r.errors).toEqual(["variants.0.price: invalid"]);
  });

  it("collects GraphQL errors of a line that never ran", () => {
    const r = parseBulkResultLine({ errors: [{ message: "Variable $x is not defined" }], __lineNumber: 2 });
    expect(r.data).toBeNull();
    expect(r.errors).toEqual(["Variable $x is not defined"]);
  });
});
