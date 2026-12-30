import { describe, expect, it } from "vitest";
import { seeFrame, startState, type FrameState } from "../liveFrame";

/** 100 pixels: a red screen with white text, its text shifted by `shift`; or a plain grey wall. */
const tag = (shift = 0) =>
  Array.from({ length: 100 }, (_, i) => (((i + shift) % 10) < 3 ? [240, 240, 240, 255] : [200, 30, 40, 255])).flat();
const wall = () => Array.from({ length: 100 }, () => [200, 200, 200, 255]).flat();

function run(frames: number[][], state: FrameState = startState()) {
  const shots: number[] = [];
  frames.forEach((f, i) => {
    const next = seeFrame(state, f);
    state = next.state;
    if (next.shoot) shots.push(i);
  });
  return shots;
}

describe("seeFrame", () => {
  it("takes one shot once a tag is held still, and only one", () => {
    expect(run(Array(12).fill(tag()))).toEqual([3]);
  });

  it("takes the next tag after the phone has moved", () => {
    expect(run([...Array(5).fill(tag()), tag(5), ...Array(5).fill(tag(5))])).toEqual([3, 8]);
  });

  it("takes the same tag again once it has left the frame", () => {
    expect(run([...Array(5).fill(tag()), wall(), ...Array(5).fill(tag())])).toEqual([3, 9]);
  });

  it("ignores a plain wall and a moving phone", () => {
    expect(run(Array(10).fill(wall()))).toEqual([]);
    expect(run([0, 5, 0, 5, 0, 5].map((s) => tag(s)))).toEqual([]);
  });
});
