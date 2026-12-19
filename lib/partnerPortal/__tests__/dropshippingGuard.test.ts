import { afterEach, describe, expect, it } from "vitest";
import { dropshippingGuard } from "../dropshippingGuard";

describe("dropshippingGuard", () => {
  const saved = process.env.PARTNER_DROPSHIP_KEYS;
  afterEach(() => {
    if (saved === undefined) delete process.env.PARTNER_DROPSHIP_KEYS;
    else process.env.PARTNER_DROPSHIP_KEYS = saved;
  });

  it("lets NER through by default and refuses every other partner with a 403", async () => {
    delete process.env.PARTNER_DROPSHIP_KEYS;
    expect(dropshippingGuard({ partnerKey: "NER" })).toBeNull();
    for (const key of ["XNT", "TONY", "MLO", "PNV", "THE", "", null, undefined]) {
      const res = dropshippingGuard({ partnerKey: key as string | null | undefined });
      expect(res?.status).toBe(403);
      expect((await res!.json()).code).toBe("DROPSHIPPING_LOCKED");
    }
  });

  it("follows PARTNER_DROPSHIP_KEYS when it is set", () => {
    process.env.PARTNER_DROPSHIP_KEYS = "NER, tony";
    expect(dropshippingGuard({ partnerKey: "TONY" })).toBeNull();
    expect(dropshippingGuard({ partnerKey: "XNT" })?.status).toBe(403);
  });
});
