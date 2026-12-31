import { describe, expect, it, vi } from "vitest";
vi.mock("@/app/lib/prisma", () => ({ prisma: {} }));
import { lineIsScannedSize } from "./scannedPairSize";

const on42 = { gtins: ["810126727619", "0810126727619"], sizes: ["EU 42"], skus: ["3ME10101430", "STX_810126727619"] };
const line = (size: string | null, over = {}) => ({ sku: "3ME10101430", size, barcode: null as string | null, productName: "On Running Cloudtilt Black Ivory", ...over });

describe("lineIsScannedSize", () => {
  it("a 42 box never goes to an order of another size with the same SKU (#7990)", () => {
    expect(lineIsScannedSize(line("44", { barcode: "810126727640" }), on42)).toBe(false);
    expect(lineIsScannedSize(line("44"), on42)).toBe(false);
    expect(lineIsScannedSize(line("42.5"), on42)).toBe(false);
    expect(lineIsScannedSize(line("42", { barcode: "0810126727619" }), on42)).toBe(true);
    expect(lineIsScannedSize(line("EU 42"), on42)).toBe(true);
  });
  it("keeps a second barcode of the same size", () => {
    expect(lineIsScannedSize(line("42", { barcode: "7615537002118" }), on42)).toBe(true);
  });
  it("model code only: other sizes of MODEL-<size> are left out", () => {
    const pair = { gtins: ["1"], sizes: ["EU 41 1/3"], skus: ["JR3733"] };
    expect(lineIsScannedSize(line("42", { sku: "JR3733-42" }), pair)).toBe(false);
    expect(lineIsScannedSize(line("41 1/3", { sku: "JR3733-41 1/3" }), pair)).toBe(true);
  });
  it("trusts a SKU that holds its size, and articles without a size", () => {
    expect(lineIsScannedSize(line("42.5", { sku: "DM0032-106-42.5" }), { gtins: ["1"], sizes: [], skus: ["DM0032-106-42.5"] })).toBe(true);
    for (const s of [null, "Default Title", "One Size", "OS"]) expect(lineIsScannedSize(line(s), { gtins: ["1"], sizes: [], skus: [] })).toBe(true);
  });
  it("letters are sizes too", () => {
    const m = { gtins: ["460025524125"], sizes: ["M"], skus: ["160BT212012F"] };
    expect(lineIsScannedSize(line("L", { sku: "160BT212012F" }), m)).toBe(false);
    expect(lineIsScannedSize(line("M", { sku: "160BT212012F" }), m)).toBe(true);
  });
  it("unknown size of the box: no guess on a sized line", () => {
    expect(lineIsScannedSize(line("44"), { gtins: ["1"], sizes: [], skus: ["3ME10101430"] })).toBe(false);
  });
});
