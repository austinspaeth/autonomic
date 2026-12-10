import { MARK_FIT_SLACK, markSlotWidth, navMarkFits } from '../navMarkFit';

// The real bar: 1px border each side, PAD 5, a 20pt brand mark (651.59 x 348.34).
const MARK_W = (20 * 651.59) / 348.34;
const SLOT = markSlotWidth(MARK_W);
const base = { border: 2, pad: 5, slotW: SLOT };
/** Controls width that makes the whole content exactly `limit + delta` wide. */
const controlsFor = (avail: number, delta: number) => avail - 2 + delta - 10 - SLOT;

describe('navMarkFits', () => {
  it('slot width counts padding, margin and the row gap', () => {
    expect(SLOT).toBeCloseTo(MARK_W + 16, 6);
  });

  it('shows the mark on a 430pt and a 390pt iPhone at default text size', () => {
    // Journal / Progress / Insight tabs + cog, about 285pt of controls.
    expect(navMarkFits({ ...base, avail: 430 - 24, controlsW: 285 })).toBe(true);
    expect(navMarkFits({ ...base, avail: 390 - 24, controlsW: 285 })).toBe(true);
  });

  it('gives way when the content with the mark genuinely overflows', () => {
    expect(navMarkFits({ ...base, avail: 320 - 24, controlsW: 285 })).toBe(false);
    // Large text: same phone, wider labels.
    expect(navMarkFits({ ...base, avail: 390 - 24, controlsW: 330 })).toBe(false);
  });

  it('comes back by itself once it fits again (no latch)', () => {
    const avail = 390 - 24;
    expect(navMarkFits({ ...base, avail, controlsW: 330 })).toBe(false);
    // Text size back to default: nothing else changed, no remount needed.
    expect(navMarkFits({ ...base, avail, controlsW: 285 })).toBe(true);
  });

  it('decides on the edge by one @3x pixel, with the rounding slack', () => {
    const avail = 390 - 24;
    expect(navMarkFits({ ...base, avail, controlsW: controlsFor(avail, -0.34) })).toBe(true);
    expect(navMarkFits({ ...base, avail, controlsW: controlsFor(avail, MARK_FIT_SLACK) })).toBe(true);
    expect(navMarkFits({ ...base, avail, controlsW: controlsFor(avail, MARK_FIT_SLACK + 0.34) })).toBe(false);
  });

  it('shows the mark while unmeasured', () => {
    expect(navMarkFits({ ...base, avail: 366, controlsW: 0 })).toBe(true);
    expect(navMarkFits({ ...base, avail: 0, controlsW: 285 })).toBe(true);
    expect(navMarkFits({ ...base, avail: 366, controlsW: NaN })).toBe(true);
  });
});
