import { describe, expect, it } from "vitest";
import { slugKindConflict } from "./slugSanity";

describe("slugKindConflict", () => {
  it.each([
    ["Jordan 4 Retro Black Cat (2025)", "nike-jordan-black-cat-premium-basketball-black"],
    ["Nike Dunk Low Panda", "nike-dunk-low-panda-backpack"],
  ])("blocks %s → %s", (title, slug) => {
    expect(slugKindConflict(title, slug)).not.toBeNull();
  });

  it.each([
    ["Nike Varsity Elite Backpack White/Black", "nike-varsity-elite-backpack-white-black"],
    ["Sprayground Drip Check Shark Backpack Black", "sprayground-drip-check-shark-backpack-black"],
    ["adidas CTT Chinese Track Top 3.1 Gender Neutral", "adidas-ctt-chinese-track-top-31-gender-neutral-jacket-asia-sizing-purple"],
    ["Bearbrick Andy Warhol x JEAN-MICHEL BASQUIAT #2 1000%", "bearbrick-andy-warhol-x-jean-michel-basquiat-2-1000"],
    ["Jordan 11 Retro Low Diffused Blue", "air-jordan-11-retro-low-midnight-navy-2024"],
    ["Nike Air Max 97 Black University Red (2022)", "nike-air-max-97-bred"],
    ["Nike 24.7 Recovery Boot Black Anthracite", "nike-247-recovery-boot-black-anthracite"],
    ["Jordan 11 Low TD Black Anthracite Metallic Silver", "air-jordan-11-low-td-cleat-patent-black"],
  ])("keeps %s", (title, slug) => {
    expect(slugKindConflict(title, slug)).toBeNull();
  });
});
