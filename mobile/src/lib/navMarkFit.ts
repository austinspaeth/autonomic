/**
 * Does the brand mark fit at the left end of the floating tab bar?
 *
 * The bar sizes to its content and is capped at the screen width less its
 * gutters. On a narrow phone, or with an OS text size large enough to widen
 * the tab labels, the content can outgrow that cap; the mark is the only thing
 * in the bar that does nothing, so it is what gives way and every control
 * stays reachable.
 *
 * The answer is a PURE function of measurements that do not depend on whether
 * the mark is currently mounted: `controlsW` is the width of the block holding
 * the tabs and the settings cog, measured as ONE view, and the mark's slot is a
 * constant. It used to be read off the row the mark sits in, and latched once
 * false — and hiding the mark shrank that row, so the evidence that it would
 * fit again was gone and only a cold start brought it back. A latch, a stale
 * pair of separate `onLayout` readings, or a transient layout pass could each
 * hide it for the rest of the session. Nothing here can stick: every layout
 * re-asks the same question of the same inputs, in both directions.
 */

/** Tolerance before calling the content too wide: sub-pixel rounding, not overflow. */
export const MARK_FIT_SLACK = 0.5;

/** Horizontal room the mark takes in the row: its Pressable's padding (8 + 4),
 *  the mark itself, the Pressable's marginRight (2) and the row's gap (2). */
export const markSlotWidth = (markW: number): number => 8 + markW + 4 + 2 + 2;

export interface MarkFitInput {
  /** The shell's maxWidth (screen width less the gutters), border included. */
  avail: number;
  /** The shell's total horizontal border (1px each side). */
  border: number;
  /** The row's padding on EACH side. */
  pad: number;
  /** Measured width of the tabs + cog block; 0 while unmeasured. */
  controlsW: number;
  /** Width of the mark's slot (`markSlotWidth`). */
  slotW: number;
}

export function navMarkFits({ avail, border, pad, controlsW, slotW }: MarkFitInput): boolean {
  // Unmeasured: show the mark, as a cold start always has.
  if (!(controlsW > 0) || !(avail > 0)) return true;
  const needed = pad * 2 + slotW + controlsW;
  return needed <= avail - border + MARK_FIT_SLACK;
}
