import {
  cohortCode,
  doorCode,
  easternDay,
  featureCode,
  findingCode,
  isFirstBaseline,
  morningPromptCode,
  strapCardCode,
  readingKindCode,
  logCode,
  reportCode,
  pdfCode,
  methodCode,
  pingUrl,
  platformCode,
  resolveCohort,
  shouldPingOpen,
  notifyCode,
  surfaceCode,
  tierCode,
  versionCode,
} from '../ping';

const at = (iso: string) => Date.parse(iso);

describe('cohort ping wire format', () => {
  it('encodes an ISO date as D{MMDDYY}{platform}', () => {
    expect(cohortCode('2026-08-21', 'I')).toBe('D082126I');
    expect(cohortCode('2026-01-05', 'A')).toBe('D010526A');
    expect(cohortCode('2025-12-31')).toBe('D123125U');
  });

  it('maps the two platforms the app ships on', () => {
    expect(platformCode('ios')).toBe('I');
    expect(platformCode('android')).toBe('A');
    expect(platformCode('web')).toBe('U');
    expect(platformCode(undefined)).toBe('U');
  });

  it('builds the four routes', () => {
    expect(pingUrl('open', '2026-08-21', 'I')).toBe('https://api.autonomic.care/ping/open/D082126I');
    expect(pingUrl('sub', '2026-08-21', 'A')).toBe('https://api.autonomic.care/ping/sub/D082126A');
    expect(pingUrl('act', '2026-08-21', 'I', 'B')).toBe('https://api.autonomic.care/ping/act/D082126IB');
    // The daily reading route carries the sensor too — see the header of
    // ../ping for why that costs the open/hrv symmetry nothing.
    expect(pingUrl('hrv', '2026-08-21', 'I', 'G')).toBe('https://api.autonomic.care/ping/hrv/D082126IG');
  });

  // Both READING routes name their sensor. Activation says how somebody took
  // their first reading ever; the daily route says what they were using on a
  // given day, and with no identifier here the gap between those two mixes is
  // the only way to ask whether a sensor keeps the people it starts.
  it('carries the sensor letter on the daily reading route too', () => {
    expect(pingUrl('hrv', '2026-08-21', 'I', 'F')).toBe('https://api.autonomic.care/ping/hrv/D082126IF');
    expect(pingUrl('hrv', '2026-08-21', 'A', 'W')).toBe('https://api.autonomic.care/ping/hrv/D082126AW');
  });

  // A build that cannot name the sensor still counts the reading: the letter is
  // dropped rather than guessed, and the server pools those under '?'.
  it('still sends a reading ping when the sensor is unknown', () => {
    expect(pingUrl('hrv', '2026-08-21', 'I', methodCode('mystery-sensor')))
      .toBe('https://api.autonomic.care/ping/hrv/D082126I');
  });

  it('appends the capture method only when there is one', () => {
    expect(cohortCode('2026-08-21', 'I', 'W')).toBe('D082126IW');
    // How a sale was known rides last, tagged, and only when there is one.
    expect(cohortCode('2026-08-21', 'A', 'Y', 'P', '1.31.2', 'V')).toBe('D082126AY-TP-V1.31.2-EV');
    expect(cohortCode('2026-08-21', 'A', 'Y', 'P', '1.31.2', 'S')).toBe('D082126AY-TP-V1.31.2-ES');
    expect(cohortCode('2026-08-21', 'A', 'Y', 'P', '1.31.2')).toBe('D082126AY-TP-V1.31.2');
    expect(cohortCode('2026-08-21', 'I')).toBe('D082126I');
    expect(pingUrl('act', '2026-08-21', 'A')).toBe('https://api.autonomic.care/ping/act/D082126A');
  });

  it('maps every capture source onto a method letter', () => {
    expect(methodCode('watch')).toBe('W');
    expect(methodCode('polar')).toBe('B');
    expect(methodCode('camera')).toBe('F');
    expect(methodCode('garmin')).toBe('G');
    expect(methodCode('something-else')).toBeUndefined();
    expect(methodCode(undefined)).toBeUndefined();
  });

  it('maps every locked surface onto a letter, in the sensor slot', () => {
    expect(surfaceCode('progress')).toBe('R');
    expect(surfaceCode('insights')).toBe('I');
    expect(surfaceCode('pots')).toBe('P');
    expect(surfaceCode('pacing')).toBe('B');
    expect(surfaceCode('outlook-ai')).toBe('O');
    expect(surfaceCode('metric-ai')).toBe('M');
    expect(surfaceCode('insights-ai')).toBe('N');
    expect(surfaceCode('reports-ai')).toBe('T');
    expect(surfaceCode('reports-pdf')).toBe('D');
    expect(surfaceCode('settings')).toBe('S');
    expect(surfaceCode('nowhere')).toBeUndefined();
    expect(pingUrl('pay', '2026-08-21', 'I', 'R'))
      .toBe('https://api.autonomic.care/ping/pay/D082126IR');
  });

  it('gives every route that carries a letter its own alphabet', () => {
    expect(notifyCode('reminder')).toBe('M');
    expect(notifyCode('crash')).toBe('C');
    expect(notifyCode('pacing')).toBe('P');
    expect(notifyCode('something-else')).toBeUndefined();
    // The capture pair: two routes, one alphabet, so a completion rate can be
    // read per sensor.
    expect(pingUrl('cap', '2026-08-21', 'I', 'B'))
      .toBe('https://api.autonomic.care/ping/cap/D082126IB');
    expect(pingUrl('hrv', '2026-08-21', 'I', 'B'))
      .toBe('https://api.autonomic.care/ping/hrv/D082126IB');
    // The offer funnel: three routes, one alphabet, read against each other.
    expect(pingUrl('osh', '2026-08-21', 'I', 'A'))
      .toBe('https://api.autonomic.care/ping/osh/D082126IA');
    expect(pingUrl('oac', '2026-08-21', 'I', 'F'))
      .toBe('https://api.autonomic.care/ping/oac/D082126IF');
    // And the one route with nothing to say beyond "this install had a failure".
    expect(pingUrl('err', '2026-08-21', 'A'))
      .toBe('https://api.autonomic.care/ping/err/D082126A');
  });

  it('names what was logged, and only the readings that were asked about', () => {
    expect(logCode('sleep')).toBe('S');
    expect(logCode('activities')).toBe('A');
    expect(logCode('meds')).toBe('M');
    expect(logCode('symptoms')).toBe('Y');
    expect(logCode('water')).toBe('W');
    expect(logCode('salt')).toBe('N');
    expect(logCode('bowel')).toBe('B');
    expect(logCode('readings', 'bp')).toBe('P');
    expect(logCode('readings', 'restingHr')).toBe('R');
    // Other reading types have their own routes (capture, POTS) and send nothing
    // here, rather than a letterless ping nobody can read.
    expect(logCode('readings', 'hrv')).toBeUndefined();
    expect(logCode('readings')).toBeUndefined();
    expect(logCode('triggers')).toBeUndefined();
    expect(pingUrl('log', '2026-08-21', 'I', 'S'))
      .toBe('https://api.autonomic.care/ping/log/D082126IS');
  });

  it('names the feature, the finding and the AI report', () => {
    expect(featureCode('milestones')).toBe('M');
    expect(featureCode('protocol')).toBe('P');
    expect(featureCode('cycle')).toBe('C');
    expect(featureCode('cpap')).toBe('A');
    // The pacing budget, opened by somebody who can read it. The locked half of
    // that same tap is `see` B, and the two must stay separate letters on
    // separate routes: pooled they are only "somebody tapped the strip", which
    // is the one thing about the pacing wall nobody was asking.
    expect(featureCode('pacing')).toBe('B');
    expect(featureCode('settings')).toBeUndefined();
    expect(findingCode('early')).toBe('E');
    expect(findingCode('unconfirmed')).toBe('U');
    expect(findingCode('change')).toBe('C');
    expect(findingCode('correlation')).toBe('R');
    expect(findingCode('watch')).toBeUndefined();
    expect(reportCode('data')).toBe('D');
    expect(reportCode('overall')).toBe('H');
    expect(reportCode('doctor')).toBe('C');
    expect(reportCode('other')).toBeUndefined();
    // The same three reports from the Report tab carry their own letters.
    expect(reportCode('data', 'reports')).toBe('X');
    expect(reportCode('overall', 'reports')).toBe('F');
    expect(reportCode('doctor', 'reports')).toBe('M');
    expect(reportCode('data', 'insights')).toBe('D');
    expect(reportCode('other', 'reports')).toBeUndefined();
    expect([reportCode('appointment'), reportCode('appointment', 'reports')]).toEqual(['P', 'Q']);
    expect([reportCode('crash'), reportCode('crash', 'reports')]).toEqual(['K', 'L']);
    expect([reportCode('impact'), reportCode('impact', 'reports')]).toEqual(['I', 'J']);
    // The doctor PDFs share the route, and no letter may collide with an AI report's.
    const pdf = ['visit', 'stand', 'meds', 'symptoms'].map(pdfCode);
    expect(pdf).toEqual(['A', 'S', 'E', 'Y']);
    expect(pdfCode('other')).toBeUndefined();
    const ai = ['data', 'overall', 'doctor', 'appointment', 'crash', 'impact']
      .flatMap((r) => [reportCode(r), reportCode(r, 'reports')]);
    expect(pdf.filter((l) => ai.includes(l))).toEqual([]);
    expect(pingUrl('rpt', '2026-08-21', 'A', 'C', 'P', '1.28.0'))
      .toBe('https://api.autonomic.care/ping/rpt/D082126AC-TP-V1.28.0');
  });

  it('names the kind of reading, and the morning baseline apart from later ones', () => {
    expect(readingKindCode('hrv', true)).toBe('M');
    expect(readingKindCode('hrv', false)).toBe('B');
    expect(readingKindCode('breathHrv', true)).toBe('T');
    expect(readingKindCode('breathHrv', false)).toBe('T');
    expect(readingKindCode('bp', true)).toBeUndefined();
    expect(pingUrl('rdg', '2026-08-21', 'I', 'M', 'T', '1.30.0'))
      .toBe('https://api.autonomic.care/ping/rdg/D082126IM-TT-V1.30.0');
  });

  it('sends the review ask with no letter', () => {
    expect(pingUrl('rvw', '2026-08-21', 'A', undefined, 'F', '1.31.0'))
      .toBe('https://api.autonomic.care/ping/rvw/D082126A-TF-V1.31.0');
  });

  it('decides the day\'s first baseline from trusted baselines only', () => {
    expect(isFirstBaseline(undefined)).toBe(true);
    expect(isFirstBaseline([])).toBe(true);
    // A training reading earlier in the day does not take the morning slot.
    expect(isFirstBaseline([{ id: 'a', type: 'breathHrv' }])).toBe(true);
    expect(isFirstBaseline([{ id: 'a', type: 'hrv' }])).toBe(false);
    // A short imported sample never counted as anybody's morning reading.
    expect(isFirstBaseline([{ id: 'a', type: 'hrv', imported: true, durationSec: 60 }])).toBe(true);
    // A caller that already wrote the reading excludes it.
    expect(isFirstBaseline([{ id: 'a', type: 'hrv' }], 'a')).toBe(true);
    expect(isFirstBaseline([{ id: 'a', type: 'hrv' }, { id: 'b', type: 'hrv' }], 'b')).toBe(false);
  });

  it('maps the morning prompt card outcomes onto letters', () => {
    expect(morningPromptCode('shown')).toBe('S');
    expect(morningPromptCode('take')).toBe('T');
    expect(morningPromptCode('notToday')).toBeUndefined();
    expect(morningPromptCode('closed')).toBe('X');
    expect(morningPromptCode('other')).toBeUndefined();
    expect(strapCardCode('camera')).toBe('C');
    expect(strapCardCode('garmin')).toBe('G');
    expect(strapCardCode('tapped')).toBe('T');
    expect(strapCardCode('closed')).toBeUndefined();
  });

  it('maps a tier onto a letter, and anything unknown onto free', () => {
    expect(tierCode('free')).toBe('F');
    expect(tierCode('trial')).toBe('T');
    expect(tierCode('pro')).toBe('P');
    expect(tierCode(undefined)).toBe('F');
    expect(tierCode('something-else')).toBe('F');
  });

  it('sends only a version it can vouch for', () => {
    expect(versionCode('1.26.0')).toBe('1.26.0');
    expect(versionCode('1.26')).toBe('1.26');
    expect(versionCode('2')).toBe('2');
    expect(versionCode('2.3.0.2')).toBe('2.3.0.2');
    expect(versionCode('2.3.0.2.1')).toBeUndefined();
    // A key nobody can read is worse than a key that is absent.
    expect(versionCode('1.26.0-beta.3')).toBeUndefined();
    expect(versionCode('')).toBeUndefined();
    expect(versionCode(undefined)).toBeUndefined();
  });

  it('appends tier and version as tagged tokens, in a fixed order', () => {
    expect(cohortCode('2026-08-21', 'I', 'G', 'P', '1.26.0')).toBe('D082126IG-TP-V1.26.0');
    // Every field after the head is independently optional, which is the whole
    // point of tagging them: no token can be mistaken for a missing one.
    expect(cohortCode('2026-08-21', 'I', undefined, 'F', '1.26.0')).toBe('D082126I-TF-V1.26.0');
    expect(cohortCode('2026-08-21', 'I', 'G', 'P')).toBe('D082126IG-TP');
    expect(cohortCode('2026-08-21', 'I', 'G', undefined, '1.26.0')).toBe('D082126IG-V1.26.0');
    // An unusable version drops out rather than corrupting the code.
    expect(cohortCode('2026-08-21', 'I', undefined, 'T', 'nightly')).toBe('D082126I-TT');
    // And a build sending nothing new is byte-identical to the old format.
    expect(cohortCode('2026-08-21', 'I', 'G')).toBe('D082126IG');
  });
});

describe('eastern days', () => {
  it('is UTC-4 while daylight time is in force', () => {
    // 03:30 UTC on the 22nd is still 23:30 on the 21st in New York.
    expect(easternDay(at('2026-08-22T03:30:00Z'))).toBe('2026-08-21');
    expect(easternDay(at('2026-08-22T04:30:00Z'))).toBe('2026-08-22');
  });

  it('is UTC-5 while standard time is in force', () => {
    expect(easternDay(at('2026-01-02T04:30:00Z'))).toBe('2026-01-01');
    expect(easternDay(at('2026-01-02T05:30:00Z'))).toBe('2026-01-02');
  });

  it('switches on the US transition days, not on the equinox', () => {
    // 2026: DST starts Mar 8, ends Nov 1.
    expect(easternDay(at('2026-03-08T06:59:00Z'))).toBe('2026-03-08');   // still EST
    expect(easternDay(at('2026-03-08T07:01:00Z'))).toBe('2026-03-08');   // now EDT
    expect(easternDay(at('2026-03-09T04:30:00Z'))).toBe('2026-03-09');   // EDT: 00:30 local
    expect(easternDay(at('2026-11-01T05:30:00Z'))).toBe('2026-11-01');   // EDT: 01:30 local
    expect(easternDay(at('2026-11-02T04:30:00Z'))).toBe('2026-11-01');   // EST: 23:30 local
  });

  it('agrees with the platform timezone database', () => {
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
    });
    for (let i = 0; i < 800; i++) {
      const ms = at('2026-01-01T00:00:00Z') + i * 6 * 3600_000 + 37 * 60_000;
      expect(easternDay(ms)).toBe(fmt.format(new Date(ms)));
    }
  });
});

describe('once per Eastern day', () => {
  it('buckets by the server\'s day, not the phone\'s local midnight', () => {
    // 23:30 Eastern on the 21st is already the 22nd in Sydney and in UTC; the
    // server counts the 21st, so the client must dedupe against the 21st too.
    expect(shouldPingOpen('2026-08-21', at('2026-08-22T03:30:00Z'))).toBe(false);
    expect(shouldPingOpen('2026-08-21', at('2026-08-22T04:30:00Z'))).toBe(true);
  });

  it('pings once and then not again until the day turns over', () => {
    expect(shouldPingOpen(undefined, at('2026-08-21T13:00:00Z'))).toBe(true);
    expect(shouldPingOpen('2026-08-21', at('2026-08-21T13:00:00Z'))).toBe(false);
    expect(shouldPingOpen('2026-08-21', at('2026-08-22T03:59:00Z'))).toBe(false);
    expect(shouldPingOpen('2026-08-21', at('2026-08-22T04:00:01Z'))).toBe(true);
  });
});

describe('cohort resolution', () => {
  const now = at('2026-08-21T12:00:00Z');

  it('uses the install birthday, not today', () => {
    expect(resolveCohort(undefined, '2026-03-04T18:22:00.000Z', now)).toBe('2026-03-04');
  });

  it('reads the birthday as an Eastern day', () => {
    // Stamped at 22:00 in New York, which UTC already calls the next morning.
    expect(resolveCohort(undefined, '2026-03-05T02:00:00.000Z', now)).toBe('2026-03-04');
  });

  it('never moves an install once its cohort is frozen', () => {
    expect(resolveCohort('2026-03-04', '2026-08-01T00:00:00.000Z', now)).toBe('2026-03-04');
  });

  it('falls back to today when the stamp is missing or in the future', () => {
    expect(resolveCohort(undefined, undefined, now)).toBe('2026-08-21');
    expect(resolveCohort(undefined, 'not-a-date', now)).toBe('2026-08-21');
    // Clock rolled back after stamping: a future birthday is not a cohort.
    expect(resolveCohort(undefined, '2027-01-01T00:00:00.000Z', now)).toBe('2026-08-21');
  });
});

describe('the door a purchase came through', () => {
  it('names the offer card, or the wall behind the paywall', () => {
    expect(doorCode('annual')).toBe('A');
    expect(doorCode('founder')).toBe('F');
    expect(doorCode('paywall', 'I')).toBe('I');
    expect(doorCode('paywall', 'S')).toBe('S');
  });

  // An unknown door is left off, never guessed: a paywall whose wall this
  // session does not hold, or a purchase with no buy tap behind it.
  it('says nothing when the door is not known', () => {
    expect(doorCode('paywall')).toBeUndefined();
    expect(doorCode(undefined, 'I')).toBeUndefined();
  });

  it('rides last on the code, tagged, after the evidence', () => {
    expect(cohortCode('2026-08-21', 'A', 'Y', 'T', '1.32.0', 'V', 'I')).toBe('D082126AY-TT-V1.32.0-EV-WI');
    expect(cohortCode('2026-08-21', 'I', 'F', 'T', '1.32.0', 'V', 'F')).toBe('D082126IF-TT-V1.32.0-EV-WF');
    expect(cohortCode('2026-08-21', 'A', 'Y', 'T', '1.32.0', 'S')).toBe('D082126AY-TT-V1.32.0-ES');
  });

  it('sends a saved reading on its own route, with the sensor', () => {
    expect(pingUrl('sav', '2026-08-21', 'A', methodCode('camera'))).toBe('https://api.autonomic.care/ping/sav/D082126AF');
  });
});
