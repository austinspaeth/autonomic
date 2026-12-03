import { cancelBody, cancelCode, CANCEL_REASONS, reportErrors, reportsDevice } from '../cancelSurvey';

const NOW = Date.parse('2026-12-02T12:00:00Z');

describe('cancelCode', () => {
  it('maps every reason and action onto the letter the lambda speaks', () => {
    expect([...CANCEL_REASONS.map((r) => cancelCode(r.key)), cancelCode('other'), cancelCode('ratherNot')].join('')).toBe('ENTAMOBRW');
    expect(['shown', 'dismissed', 'promo', 'reminder', 'email', 'store'].map(cancelCode).join('')).toBe('SXPDHC');
    expect(cancelCode('nope')).toBeUndefined();
  });
});

describe('cancelBody', () => {
  it('sends typed words, trimmed and capped', () => {
    expect(cancelBody('otherApp', { text: '  Bearable  ' })).toEqual({ reason: 'O', text: 'Bearable' });
    expect(cancelBody('other', { text: 'x'.repeat(400) })?.text).toHaveLength(300);
  });

  it('sends nothing a counter already says', () => {
    expect(cancelBody('expensive', {})).toBeNull();
    expect(cancelBody('other', { text: '   ' })).toBeNull();
  });

  it('attaches the device report only for technical and accuracy reasons', () => {
    const log = [{ at: '2026-11-30T12:00:00Z', tag: 'health.read', msg: 'failed at /var/mobile/x/y/z.db', n: 4 }];
    const t = cancelBody('technical', { specs: { os: 'ios', model: 'iPhone18,1' }, log, nowMs: NOW });
    expect(t?.reason).toBe('T');
    expect(t?.report?.specs).toEqual({ os: 'ios', model: 'iPhone18,1' });
    expect(t?.report?.errors[0]).toMatchObject({ tag: 'health.read', n: 4, ageDays: 2, fatal: false });
    expect(t?.report?.errors[0].msg).not.toContain('/var/mobile');
    expect(cancelBody('better', { specs: { os: 'ios' }, log })).toBeNull();
    expect(reportsDevice('accuracy')).toBe(true);
    expect(reportsDevice('missingFeature')).toBe(false);
  });
});

describe('reportErrors', () => {
  it('keeps the newest entries and reads an unparseable time as unknown', () => {
    const log = Array.from({ length: 30 }, (_, i) => ({ at: 'nope', tag: `t${i}`, msg: 'm' }));
    const out = reportErrors(log, NOW);
    expect(out).toHaveLength(25);
    expect(out[24].tag).toBe('t29');
    expect(out[0].ageDays).toBeNull();
  });
});
