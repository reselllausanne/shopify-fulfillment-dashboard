import { describe, expect, it } from "vitest";
import { dueSlot, parseSlots } from "./loop";

const at = (iso: string) => new Date(iso);
const slots = parseSlots(undefined); // 08:30, 15:30 Zurich

describe("pass times", () => {
  it("reads HH:MM lists, drops the rest, falls back to 08:30 and 15:30", () => {
    expect(slots).toEqual([510, 930]);
    expect(parseSlots("15:30, 7:05,bad,25:00,07:05")).toEqual([425, 930]);
    expect(parseSlots("nonsense")).toEqual([510, 930]);
  });
});

describe("is a pass due", () => {
  // 2026-12-10 is a Thursday; Zurich is UTC+1 in December.
  it("waits for the first slot of a business day", () => {
    expect(dueSlot(at("2026-12-10T07:00:00Z"), slots, null)).toBeNull(); // 08:00 Zurich
    expect(dueSlot(at("2026-12-10T07:31:00Z"), slots, null)).toBe(510); // 08:31 Zurich
  });

  it("does not run twice for the same slot, runs again at the next one", () => {
    const morning = at("2026-12-10T07:35:00Z");
    expect(dueSlot(at("2026-12-10T09:00:00Z"), slots, morning)).toBeNull();
    expect(dueSlot(at("2026-12-10T14:31:00Z"), slots, morning)).toBe(930);
    expect(dueSlot(at("2026-12-10T16:00:00Z"), slots, at("2026-12-10T14:32:00Z"))).toBeNull();
  });

  it("catches up a slot missed during a restart, once", () => {
    const yesterdayEvening = at("2026-12-09T14:31:00Z");
    expect(dueSlot(at("2026-12-10T11:00:00Z"), slots, yesterdayEvening)).toBe(510);
  });

  it("stays quiet on weekends and Vaud public holidays", () => {
    expect(dueSlot(at("2026-12-12T10:00:00Z"), slots, null)).toBeNull(); // Saturday
    expect(dueSlot(at("2026-12-25T10:00:00Z"), slots, null)).toBeNull(); // Christmas, a Friday
    expect(dueSlot(at("2026-12-28T10:00:00Z"), slots, null)).toBe(510); // Monday
  });

  it("follows the summer clock", () => {
    // 2026-07-01: Zurich is UTC+2, 08:30 Zurich = 06:30 UTC.
    expect(dueSlot(at("2026-07-01T06:20:00Z"), slots, null)).toBeNull();
    expect(dueSlot(at("2026-07-01T06:31:00Z"), slots, null)).toBe(510);
  });
});
