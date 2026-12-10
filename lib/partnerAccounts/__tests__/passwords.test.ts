import { pbkdf2Sync, randomBytes } from "crypto";
import { describe, expect, it } from "vitest";
import { UNUSABLE_PASSWORD_HASH, checkPasswordStrength, hashPassword, verifyPasswordHash } from "../passwords";

describe("passwords", () => {
  it("hashes with scrypt and verifies in constant time terms (right and wrong)", async () => {
    const hash = await hashPassword("correct horse battery");
    expect(hash.startsWith("scrypt$16384$8$1$")).toBe(true);
    expect(await verifyPasswordHash("correct horse battery", hash)).toEqual({ ok: true, needsRehash: false });
    expect((await verifyPasswordHash("wrong horse battery", hash)).ok).toBe(false);
  });

  it("uses a fresh salt each time", async () => {
    expect(await hashPassword("same password 1")).not.toBe(await hashPassword("same password 1"));
  });

  it("still verifies the legacy formats and asks for an upgrade", async () => {
    const salt = randomBytes(8).toString("hex");
    const derived = pbkdf2Sync("legacy-secret", salt, 120000, 32, "sha256").toString("hex");
    expect(await verifyPasswordHash("legacy-secret", `${salt}:${derived}`)).toEqual({ ok: true, needsRehash: true });
    const derivedIter = pbkdf2Sync("legacy-secret", salt, 1000, 32, "sha256").toString("hex");
    expect(await verifyPasswordHash("legacy-secret", `pbkdf2$1000$${salt}$${derivedIter}`)).toEqual({ ok: true, needsRehash: true });
    expect(await verifyPasswordHash("legacy-secret", "plain:legacy-secret")).toEqual({ ok: true, needsRehash: true });
    expect((await verifyPasswordHash("other", "plain:legacy-secret")).ok).toBe(false);
  });

  it("never verifies against the invited placeholder or garbage", async () => {
    expect((await verifyPasswordHash(UNUSABLE_PASSWORD_HASH, UNUSABLE_PASSWORD_HASH)).ok).toBe(false);
    expect((await verifyPasswordHash("!", "!")).ok).toBe(false);
    expect((await verifyPasswordHash("x", "")).ok).toBe(false);
    expect((await verifyPasswordHash("x", "scrypt$abc")).ok).toBe(false);
    expect((await verifyPasswordHash("x", "scrypt$999999999$8$1$AAAA$AAAA")).ok).toBe(false);
  });

  it("applies the strength rules", () => {
    expect(checkPasswordStrength("short")?.code).toBe("PASSWORD_TOO_SHORT");
    expect(checkPasswordStrength("a".repeat(201))?.code).toBe("PASSWORD_TOO_LONG");
    expect(checkPasswordStrength("aaaaaaaaaaaa")?.code).toBe("PASSWORD_TOO_SIMPLE");
    expect(checkPasswordStrength("jane@example.com", { email: "jane@example.com" })?.code).toBe("PASSWORD_TOO_SIMPLE");
    expect(checkPasswordStrength("my-password-1234")?.code).toBe("PASSWORD_TOO_SIMPLE");
    expect(checkPasswordStrength("Tr0ub4dor&3 horse")).toBeNull();
  });
});
