import { grantAddedText, grantUntilText, isPlausibleCode, normalizeCode } from '../accessCode';

describe('access codes', () => {
  it('reads one code however it was typed', () => {
    expect(normalizeCode('k7wq-m2xd')).toBe('K7WQM2XD');
    expect(normalizeCode(' K7WQ M2XD ')).toBe('K7WQM2XD');
  });

  it('only offers to send something that could be a code', () => {
    expect(isPlausibleCode('')).toBe(false);
    expect(isPlausibleCode('abc-12')).toBe(false);
    expect(isPlausibleCode('abc-123')).toBe(true);
    expect(isPlausibleCode('x'.repeat(25))).toBe(false);
  });

  it('any active code reads as Pro, whatever it is worth', () => {
    expect(grantAddedText()).toBe('Code accepted. You have Pro.');
  });

  it('says when a code ends, quietly, and nothing for a forever code', () => {
    const now = new Date(2026, 11, 13, 12).getTime();
    expect(grantUntilText(new Date(2027, 2, 4, 12).getTime(), now)).toBe('Pro until March 4, 2027');
    expect(grantUntilText(now + 30 * 86_400_000, now)).toBe('Pro until January 12, 2027');
    expect(grantUntilText(now + 999 * 86_400_000, now)).toBeNull();
    expect(grantUntilText(now - 1, now)).toBeNull();
    expect(grantUntilText(NaN, now)).toBeNull();
  });
});
