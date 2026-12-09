import { describe, expect, it } from "vitest";
import { isConfirmationSubject, mailMatchesTitle, titleTokens } from "./gmailConfirmation";

describe("gmail confirmation proof", () => {
  it("matches FR confirmation subject for the same product", () => {
    expect(isConfirmationSubject("👍 Commande confirmée : Jordan 37 Low Siren Red")).toBe(true);
    expect(isConfirmationSubject("Commande en livraison Xpress confirmée : UGG Lowmel Chestnut (Women's)")).toBe(true);
    expect(isConfirmationSubject("Nous recherchons un nouveau vendeur pour ta commande")).toBe(false);
  });
  it("matches title tokens and ignores size parentheses", () => {
    expect(titleTokens("Jordan 37 Low Siren Red (49.5)")).toEqual(["jordan", "low", "siren", "red"]);
    expect(mailMatchesTitle("Commande confirmée : Jordan 37 Low Siren Red", "", "Jordan 37 Low Siren Red (49.5)")).toBe(true);
  });
  it("does not match a different product", () => {
    expect(
      mailMatchesTitle("Commande confirmée : Nike Dunk Low Black Canvas", "", 'Timberland 6" Premium Waterproof Boot Brown (44)')
    ).toBe(false);
  });
});
