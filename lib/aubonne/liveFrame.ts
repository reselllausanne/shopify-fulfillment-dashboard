/**
 * Decides, from small copies of the camera picture, when to take the shot by itself:
 * a price screen is in the frame, the phone is held still, and it is not the one just taken.
 */

/** Share of the frame that must be red or white screen. */
const MIN_SCREEN = 0.25;
/** A screen carries text: a plain wall or floor does not vary this much (grey standard deviation). */
const MIN_CONTRAST = 18;
/** Mean grey change between two looks: below, the phone is still. */
const STILL = 9;
/** Above, the phone has moved on: the next still screen is another tag. */
const MOVED = 22;
/** Still looks in a row before the shot. */
const NEEDED = 3;

export type FrameState = { previous: Uint8Array | null; still: number; armed: boolean };

export const startState = (): FrameState => ({ previous: null, still: 0, armed: true });

/** `rgba`: the pixels of the small copy. */
export function seeFrame(state: FrameState, rgba: ArrayLike<number>): { state: FrameState; shoot: boolean; screen: boolean } {
  const n = rgba.length / 4;
  const grey = new Uint8Array(n);
  let coloured = 0, sum = 0, squares = 0;
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2];
    const red = r > 110 && r - g > 55 && r - b > 40;
    const white = r > 140 && g > 140 && b > 135 && Math.max(r, g, b) - Math.min(r, g, b) < 45;
    if (red || white) coloured++;
    const v = (r + g + b) / 3;
    grey[i] = v;
    sum += v;
    squares += v * v;
  }
  const screen = coloured / n >= MIN_SCREEN && Math.sqrt(Math.max(0, squares / n - (sum / n) ** 2)) >= MIN_CONTRAST;

  let change = 255;
  if (state.previous?.length === n) {
    let total = 0;
    for (let i = 0; i < n; i++) total += Math.abs(grey[i] - state.previous[i]);
    change = total / n;
  }
  // Re-armed by a real movement or by the screen leaving the frame, never by standing on the same tag.
  const armed = state.armed || !screen || (state.previous !== null && change > MOVED);
  const still = screen && change < STILL ? state.still + 1 : 0;
  const shoot = armed && still >= NEEDED;
  return { state: { previous: grey, still, armed: armed && !shoot }, shoot, screen };
}
