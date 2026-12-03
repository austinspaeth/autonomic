import {
  NATIVE_BG_CRASH_TAG, NATIVE_BG_HANG_TAG, NATIVE_CRASH_TAG, NATIVE_EXIT_TAG, NATIVE_HANG_TAG, NATIVE_SWALLOWED_TAG, isFatalNativeCrash, type NativeCrash, describeNativeCrash, formatNativeStack, MAX_FRAMES, parseNativeCrashes, tagForNativeCrash,
} from '../nativeCrash';
import { MAX_FAULT_MSG, redactMessage } from '../../errorReport';

/** What CrashLog.swift writes for a signal crash and for a hang. */
const IOS_CRASH: NativeCrash = {
  at: 1760400000000,
  kind: 'crash',
  source: 'metrickit',
  type: 'SIGSEGV',
  message: 'Namespace SIGNAL, Code 0xb | libswiftCore +0x1a2b < Autonomic +0x3c4d',
  frame: 'libswiftCore +0x1a2b < Autonomic +0x3c4d',
  version: '1.33.0',
};
const IOS_HANG: NativeCrash = {
  at: 1760400000000,
  kind: 'hang',
  source: 'metrickit',
  type: 'Hang',
  message: 'main thread hung 6s | Autonomic +0x3c4d',
  version: '1.33.0',
};

/** The crash this whole path was built for, exactly as Android words it. */
const GARMIN_CRASH = {
  at: 1757371482764,
  thread: 'main',
  type: 'android.os.BadParcelableException',
  message: 'ClassNotFoundException when unmarshalling: com.garmin.android.connectiq.IQDevice',
  causeType: 'java.lang.ClassNotFoundException',
  causeMessage: 'com.garmin.android.connectiq.IQDevice',
  frame: 'android.os.Parcel.readParcelableCreator(Parcel.java:3164)',
};

describe('parseNativeCrashes', () => {
  it('reads the rows the native handler writes', () => {
    const list = parseNativeCrashes(JSON.stringify([GARMIN_CRASH]));
    expect(list).toHaveLength(1);
    expect(list[0].type).toBe('android.os.BadParcelableException');
    expect(list[0].causeType).toBe('java.lang.ClassNotFoundException');
    expect(list[0].at).toBe(1757371482764);
  });

  it('never throws on anything the file could actually contain', () => {
    // A process dying mid-write, an older build's format, an empty read.
    expect(parseNativeCrashes('')).toEqual([]);
    expect(parseNativeCrashes(null)).toEqual([]);
    expect(parseNativeCrashes(undefined)).toEqual([]);
    expect(parseNativeCrashes('[{"type":"a.B","message":"x"')).toEqual([]);
    expect(parseNativeCrashes('{"type":"a.B"}')).toEqual([]);
    expect(parseNativeCrashes('[null,3,"x",[]]')).toEqual([]);
  });

  it('drops rows with nothing identifying in them', () => {
    // Would report as "unknown native crash", which is a dashboard row nobody
    // can ever act on.
    expect(parseNativeCrashes('[{"at":1,"thread":"main"}]')).toEqual([]);
  });

  it('ignores fields of the wrong type rather than carrying them', () => {
    const list = parseNativeCrashes('[{"type":"a.B","message":42,"at":"nope"}]');
    expect(list).toHaveLength(1);
    expect(list[0].message).toBeUndefined();
    expect(list[0].at).toBeUndefined();
  });

  it('reads an Android row as a Java crash, which is what every older build wrote', () => {
    const [c] = parseNativeCrashes(JSON.stringify([GARMIN_CRASH]));
    expect(c.kind).toBe('crash');
    expect(c.source).toBe('java');
    expect(c.version).toBeUndefined();
    expect(tagForNativeCrash(c)).toBe(NATIVE_CRASH_TAG);
  });

  it('reads the rows the iOS module writes from MetricKit', () => {
    const list = parseNativeCrashes(JSON.stringify([IOS_CRASH, IOS_HANG]));
    expect(list).toHaveLength(2);
    expect(list[0].source).toBe('metrickit');
    expect(list[0].kind).toBe('crash');
    expect(list[0].version).toBe('1.33.0');
    expect(tagForNativeCrash(list[0])).toBe(NATIVE_CRASH_TAG);
    expect(list[1].kind).toBe('hang');
    expect(tagForNativeCrash(list[1])).toBe(NATIVE_HANG_TAG);
  });
});

describe('describeNativeCrash', () => {
  it('leads with the exception and keeps the root cause', () => {
    expect(describeNativeCrash(GARMIN_CRASH)).toBe(
      'BadParcelableException: ClassNotFoundException when unmarshalling: '
      + 'com.garmin.android.connectiq.IQDevice '
      + '(cause: ClassNotFoundException: com.garmin.android.connectiq.IQDevice)',
    );
  });

  it('drops the package from class names but never from the message', () => {
    // The package is noise on the exception type and IS the finding inside the
    // message — that asymmetry is the whole point of the formatting.
    const line = describeNativeCrash(GARMIN_CRASH);
    expect(line).not.toContain('android.os.BadParcelableException');
    expect(line).toContain('com.garmin.android.connectiq.IQDevice');
  });

  it('survives redaction with the diagnosis intact', () => {
    // The one guard that matters for the /fault route: this message is the
    // entire bug report, so if redaction ate the class name the row would be
    // useless. Dotted names break into segments too short for the id rule and
    // carry no digit runs, so they pass through whole.
    const redacted = redactMessage(describeNativeCrash(GARMIN_CRASH));
    expect(redacted).toContain('BadParcelableException');
    expect(redacted).toContain('com.garmin.android.connectiq.IQDevice');
    expect(redacted).not.toContain('<id>');
  });

  it('names the build that crashed, which is not the build that reports it', () => {
    expect(describeNativeCrash(IOS_CRASH))
      .toBe('SIGSEGV: Namespace SIGNAL, Code 0xb | libswiftCore +0x1a2b < Autonomic +0x3c4d [v1.33.0]');
  });

  it('keeps a signal row and an ObjC exception row whole through redaction', () => {
    // Hex offsets have letters in them and the version is short: neither reads
    // as an id or a digit run to the fault redaction.
    const signal = redactMessage(describeNativeCrash(IOS_CRASH));
    expect(signal).toBe(describeNativeCrash(IOS_CRASH));
    // An ObjC exception's own words LEAD the message (CrashLog.swift orders
    // the parts that way), so the 140-character cap eats the frame and the
    // version before it can eat the finding.
    const objc = redactMessage(describeNativeCrash({
      ...IOS_CRASH, type: 'SIGABRT',
      causeType: 'NSInvalidArgumentException',
      message: '-[__NSCFString objectForKey:]: unrecognized selector sent to instance 0x12 | Namespace SIGNAL, Code 0x6 | libobjc +0x1a2b < Autonomic +0x3c4d',
    }));
    expect(objc).toContain('SIGABRT');
    expect(objc).toContain('unrecognized selector');
    expect(objc).toContain('Namespace SIGNAL');
  });

  it('keeps a long exception class whole: it is a name, not an id', () => {
    // The Fabric mounting crash reached the dashboard as `<id>: Unable to find
    // viewState…` because its 31-letter class tripped the long-token rule.
    const line = describeNativeCrash({
      type: 'com.facebook.react.bridge.RetryableMountingLayerException',
      message: 'Unable to find viewState for tag 118. Surface stopped: false',
    });
    expect(redactMessage(line)).toBe('RetryableMountingLayerException: Unable to find viewState for tag 118. Surface stopped: false');
  });

  it('copes with a crash carrying no message and no cause', () => {
    expect(describeNativeCrash({ type: 'java.lang.NullPointerException' }))
      .toBe('NullPointerException');
    expect(describeNativeCrash({})).toBe('unknown native crash');
  });

  it('truncates a pathological native string', () => {
    const line = describeNativeCrash({ type: 'a.B', message: 'x'.repeat(5000) });
    expect(line.length).toBeLessThanOrEqual(220);
    expect(line.endsWith('…')).toBe(true);
  });
});

// The one Java exception the Android handler survives (HrSampleCrash.kt). It
// must not file as a fatal native.crash: the app carried on.
describe('a swallowed exception', () => {
  const raw = JSON.stringify([{
    at: 1, thread: 'DefaultDispatcher-worker-3', kind: 'swallowed', source: 'java',
    type: 'java.lang.IllegalArgumentException', message: 'record samples should not be empty',
  }]);

  it('parses as swallowed, under its own non-fatal tag', () => {
    const [c] = parseNativeCrashes(raw);
    expect(c.kind).toBe('swallowed');
    expect(tagForNativeCrash(c)).toBe(NATIVE_SWALLOWED_TAG);
    expect(isFatalNativeCrash(c)).toBe(false);
  });

  it('still describes the signature the heart-rate breaker matches on', () => {
    const [c] = parseNativeCrashes(raw);
    expect(describeNativeCrash(c)).toContain('record samples should not be empty');
  });

  it('leaves an ordinary crash fatal', () => {
    const [c] = parseNativeCrashes(JSON.stringify([{ type: 'java.lang.NullPointerException', message: 'x' }]));
    expect(isFatalNativeCrash(c)).toBe(true);
    expect(tagForNativeCrash(c)).toBe(NATIVE_CRASH_TAG);
  });
});

// iOS MetricKit's exit tally (CrashLog.swift writes kind: 'exit'). The parser
// used to drop the kind, so a memory-kill tally filed as a fatal native.crash.
test('an exit tally parses as exit, under its own non-fatal tag', () => {
  const [c] = parseNativeCrashes(JSON.stringify([{
    at: 1, kind: 'exit', source: 'metrickit', type: 'AppExit', message: 'fgMemLimit 2',
  }]));
  expect(c.kind).toBe('exit');
  expect(tagForNativeCrash(c)).toBe(NATIVE_EXIT_TAG);
  expect(isFatalNativeCrash(c)).toBe(false);
});

// A process iOS launched with no scene (HealthKit delivery, a BGTask) is
// labelled by CrashLog.swift from modules/background-launch's pid ledger.
describe('background launches', () => {
  const row = (extra: object) => parseNativeCrashes(JSON.stringify([{
    at: 1, kind: 'crash', source: 'metrickit', type: 'SIGTRAP',
    message: 'Namespace SIGNAL | Autonomic +0xe3e4', version: '2.0.0', ...extra,
  }]))[0];

  test('a background crash files under its own tag and stays fatal', () => {
    const c = row({ launch: 'background' });
    expect(c.launch).toBe('background');
    expect(tagForNativeCrash(c)).toBe(NATIVE_BG_CRASH_TAG);
    expect(isFatalNativeCrash(c)).toBe(true);
    expect(describeNativeCrash(c)).toBe('SIGTRAP: Namespace SIGNAL | Autonomic +0xe3e4 [v2.0.0]');
  });

  test('a background hang files under its own non-fatal tag', () => {
    const c = row({ kind: 'hang', type: 'Hang', launch: 'background' });
    expect(tagForNativeCrash(c)).toBe(NATIVE_BG_HANG_TAG);
    expect(isFatalNativeCrash(c)).toBe(false);
  });

  test('opened later keeps the ordinary tag and says so in the message', () => {
    const c = row({ launch: 'background-opened' });
    expect(tagForNativeCrash(c)).toBe(NATIVE_CRASH_TAG);
    expect(describeNativeCrash(c)).toMatch(/\[bg launch, opened\]$/);
    expect(redactMessage(describeNativeCrash(c))).toContain('[bg launch, opened]');
  });

  test('no label, or an unknown one, is an ordinary crash', () => {
    expect(tagForNativeCrash(row({}))).toBe(NATIVE_CRASH_TAG);
    const odd = row({ launch: 'sideways' });
    expect(odd.launch).toBeUndefined();
    expect(tagForNativeCrash(odd)).toBe(NATIVE_CRASH_TAG);
  });
});

/** What AppEnvModule.record() writes for the Android text drag crash. */
const DRAG_FRAMES = [
  'View.startDragAndDrop',
  'Editor.startDragAndDrop',
  'Editor.performLongClick',
  'TextView.performLongClick',
  'View.performLongClickInternal',
  'View.performLongClick',
  'View$CheckForLongPress.run',
  'Handler.handleCallback',
];

describe('native crash frames', () => {
  const row = {
    at: 1764633600000, thread: 'main', type: 'java.lang.IllegalStateException',
    message: 'Drag shadow dimensions must be positive', frame: 'android.view.View.startDragAndDrop(View.java:27370)',
  };

  it('parses frames when the row has them', () => {
    const [c] = parseNativeCrashes(JSON.stringify([{ ...row, frames: DRAG_FRAMES }]));
    expect(c.frames).toEqual(DRAG_FRAMES);
  });

  it('parses a row without frames, and ignores anything that is not a string list', () => {
    expect(parseNativeCrashes(JSON.stringify([row]))[0].frames).toBeUndefined();
    expect(parseNativeCrashes(JSON.stringify([{ ...row, frames: 'View.x' }]))[0].frames).toBeUndefined();
    expect(parseNativeCrashes(JSON.stringify([{ ...row, frames: ['A.b', 3, null, '', 'C.d'] }]))[0].frames).toEqual(['A.b', 'C.d']);
    const many = Array.from({ length: 20 }, (_, i) => `F.m${i}`);
    expect(parseNativeCrashes(JSON.stringify([{ ...row, frames: many }]))[0].frames).toHaveLength(MAX_FRAMES);
  });

  it('builds the crash.stack line past the generic View frames, nearest the throw first', () => {
    const line = formatNativeStack(NATIVE_CRASH_TAG, DRAG_FRAMES, MAX_FAULT_MSG)!;
    expect(line.startsWith('native.crash @ Editor.startDragAndDrop < Editor.performLongClick < TextView.performLongClick')).toBe(true);
    expect(line).not.toContain('@ View.startDragAndDrop');
    expect(line.length).toBeLessThanOrEqual(MAX_FAULT_MSG);
    expect(redactMessage(line)).toBe(line);
  });

  it('drops frames from the END to fit, and keeps View frames when they are all there is', () => {
    const line = formatNativeStack(NATIVE_CRASH_TAG, DRAG_FRAMES, 70)!;
    expect(line).toBe('native.crash @ Editor.startDragAndDrop < Editor.performLongClick');
    expect(formatNativeStack(NATIVE_CRASH_TAG, ['View.a', 'ViewRootImpl.b'], MAX_FAULT_MSG)).toBe('native.crash @ View.a < ViewRootImpl.b');
  });

  it('is null without frames, and strips what a name cannot hold', () => {
    expect(formatNativeStack(NATIVE_CRASH_TAG, undefined, MAX_FAULT_MSG)).toBeNull();
    expect(formatNativeStack(NATIVE_CRASH_TAG, [], MAX_FAULT_MSG)).toBeNull();
    expect(formatNativeStack(NATIVE_CRASH_TAG, ['a.b(File.kt:12345)', '/data/x y.z'], MAX_FAULT_MSG))
      .toBe('native.crash @ a.bFile.kt < dataxy.z');
  });
});
