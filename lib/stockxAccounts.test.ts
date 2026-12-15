import { describe, expect, it } from "vitest";
import {
  activeStockxAccounts,
  isStockxAccountActive,
  parseStockxAccounts,
  primaryStockxAccount,
} from "@/lib/stockxAccounts";

const env = (o: Record<string, string>) => o as unknown as NodeJS.ProcessEnv;

describe("stockx accounts", () => {
  it("defaults to the single galaxus account", () => {
    expect(parseStockxAccounts(undefined)).toEqual(["galaxus"]);
    expect(parseStockxAccounts("")).toEqual(["galaxus"]);
    expect(parseStockxAccounts("nonsense")).toEqual(["galaxus"]);
    expect(isStockxAccountActive("default", env({}))).toBe(false);
    expect(primaryStockxAccount(env({}))).toBe("galaxus");
  });
  it("restores the two-account mode from STOCKX_ACCOUNTS", () => {
    expect(parseStockxAccounts("default,galaxus")).toEqual(["default", "galaxus"]);
    expect(parseStockxAccounts("both")).toEqual(["default", "galaxus"]);
    expect(parseStockxAccounts(" Shopify , GALAXUS ")).toEqual(["default", "galaxus"]);
    expect(activeStockxAccounts(env({ STOCKX_ACCOUNTS: "default" }))).toEqual(["default"]);
    expect(primaryStockxAccount(env({ STOCKX_ACCOUNTS: "default" }))).toBe("default");
    expect(primaryStockxAccount(env({ STOCKX_ACCOUNTS: "default,galaxus" }))).toBe("galaxus");
  });
});
