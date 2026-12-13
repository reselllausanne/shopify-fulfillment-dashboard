import { afterEach, describe, expect, it } from "vitest";
import { opsMailMuted } from "../opsMail";

describe("opsMailMuted", () => {
  afterEach(() => { delete process.env.OPS_MAIL_ENABLED; });
  it("mutes operator mail only, unless switched back on", () => {
    expect(opsMailMuted("[Resell OPS] StockX: 1 alerte(s)")).toBe(true);
    expect(opsMailMuted("Vos coordonnées bancaires ont été enregistrées")).toBe(false);
    process.env.OPS_MAIL_ENABLED = "1";
    expect(opsMailMuted("[Resell] x")).toBe(false);
  });
});
