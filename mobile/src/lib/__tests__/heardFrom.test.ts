import { EMPTY_HEARD_FROM, heardFromDue, parseHeardFromMemory, type HeardFromMoment } from '../heardFrom';
import { heardFromCode } from '../ping';

const calm: HeardFromMoment = {
  memory: EMPTY_HEARD_FROM, hasReading: true, journalFocused: true, sheetDepth: 0, capturing: false, active: true,
};

describe('heardFromDue', () => {
  it('raises the card on a calm Journal once there is a reading', () => {
    expect(heardFromDue(calm)).toBe(true);
  });

  it('never asks twice, whether it was answered or closed', () => {
    expect(heardFromDue({ ...calm, memory: { asked: true } })).toBe(false);
  });

  it('waits for a new install to complete a reading', () => {
    expect(heardFromDue({ ...calm, hasReading: false })).toBe(false);
  });

  it('waits until the Journal is all there is on screen', () => {
    expect(heardFromDue({ ...calm, journalFocused: false })).toBe(false);
    expect(heardFromDue({ ...calm, sheetDepth: 1 })).toBe(false);
    expect(heardFromDue({ ...calm, capturing: true })).toBe(false);
    expect(heardFromDue({ ...calm, active: false })).toBe(false);
  });
});

describe('parseHeardFromMemory', () => {
  it('reads what the shell writes, and is total over junk', () => {
    expect(parseHeardFromMemory(JSON.stringify({ asked: true }))).toEqual({ asked: true });
    expect(parseHeardFromMemory(null)).toEqual(EMPTY_HEARD_FROM);
    expect(parseHeardFromMemory('{')).toEqual(EMPTY_HEARD_FROM);
    expect(parseHeardFromMemory('null')).toEqual(EMPTY_HEARD_FROM);
  });
});

describe('heardFromCode', () => {
  it('maps every outcome onto the letter the lambda speaks', () => {
    expect(heardFromCode('shown')).toBe('S');
    expect(heardFromCode('facebook')).toBe('F');
    expect(heardFromCode('store')).toBe('A');
    expect(heardFromCode('google')).toBe('G');
    expect(heardFromCode('tiktok')).toBe('T');
    expect(heardFromCode('instagram')).toBe('I');
    expect(heardFromCode('reddit')).toBe('E');
    expect(heardFromCode('doctor')).toBe('D');
    expect(heardFromCode('friend')).toBe('R');
    expect(heardFromCode('other')).toBe('O');
    expect(heardFromCode('dismissed')).toBe('X');
    expect(heardFromCode('youtube')).toBeUndefined();
  });
});
