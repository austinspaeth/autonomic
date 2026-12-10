import { requireNativeModule } from 'expo-modules-core';
import { Platform } from 'react-native';

interface AppEnvNative {
  /** iOS: true when the build carries a sandbox receipt (TestFlight or dev install). */
  isSandboxReceipt?: boolean;
  /** Android: package that installed the app ("com.android.vending" = Google
   *  Play; empty/other = sideload via adb or a shared APK). */
  installerPackage?: string;
  /** Which of these class names this build can no longer resolve. iOS always []. */
  missingClasses?: (names: string[]) => string[];
  /** Android: install the Java uncaught-exception handler. iOS: subscribe to
   *  MetricKit's crash diagnostics. False where neither exists. */
  installCrashHandler?: () => boolean;
  /** Crashes recorded since the last call, as raw JSON, clearing them. */
  takeCrashLog?: () => string;
  /** Android: was Health Connect's empty-heart-rate-record throw swallowed
   *  at or after this epoch ms? Consumes the one it reports. */
  takeSwallowedHrRead?: (sinceMs: number) => boolean;
  /** Android, debug builds only: rehearse that throw on a background thread. */
  simulateHrSampleCrash?: () => boolean;
  /** iOS: MetricKit handed over diagnostics and they were written to the log;
   *  or (onFoldState) a folding iPhone's posture or size class may have moved. */
  addListener?: (event: 'onCrashLog' | 'onFoldState', cb: () => void) => { remove(): void };
  /** iOS: a folding iPhone's posture facts (ios/FoldState.swift). */
  foldState?: () => Promise<Record<string, unknown>>;
  /** iOS: UIApplication.beginBackgroundTask, resolving its identifier. */
  beginBackgroundTask?: (name: string) => Promise<number>;
  /** iOS: end a task `beginBackgroundTask` started. */
  endBackgroundTask?: (id: number) => Promise<void>;
  /** Both: the system "save as" dialog for a local file (iOS export picker,
   *  Android ACTION_CREATE_DOCUMENT). */
  saveFileAs?: (path: string, name: string, mime: string) => Promise<string>;
  openFile?: (uri: string, mime: string) => Promise<string>;
}

let mod: AppEnvNative | null | undefined;

/** The native module, or null when it isn't built in (non-iOS / Expo Go). */
function appEnvNative(): AppEnvNative | null {
  if (mod !== undefined) return mod;
  try {
    mod = requireNativeModule('AppEnv') as AppEnvNative;
  } catch {
    mod = null;
  }
  return mod;
}

/**
 * True for TestFlight and dev-installed iOS builds (sandbox receipt), false for
 * App Store installs. Fails safe: if the native constant can't be read, returns
 * false so the paywall stays enforced rather than accidentally disabled in
 * production.
 */
export function isTestFlightBuild(): boolean {
  if (Platform.OS !== 'ios') return false;
  return appEnvNative()?.isSandboxReceipt ?? false;
}

/**
 * True for Android builds that Google Play did NOT install (adb installs,
 * directly shared APKs). Sideloads cannot purchase through Play Billing at
 * all, so the paywall lets them through — the Android twin of the TestFlight
 * bypass. Fails safe: if the installer can't be read, it's treated as a Play
 * install so the paywall stays enforced.
 */
export function isSideloadedAndroidBuild(): boolean {
  if (Platform.OS !== 'android') return false;
  const installer = appEnvNative()?.installerPackage;
  if (installer === undefined || installer === null) return false;
  return installer !== 'com.android.vending';
}

/**
 * Which of these fully-qualified class names this build can no longer resolve.
 *
 * For classes that are looked up by NAME at runtime — a Parcelable arriving in
 * an Intent extra, anything reflective — R8 renaming one is invisible until it
 * fails, and it fails inside the library that owns it. Asking here lets a
 * feature switch itself off instead.
 *
 * FAILS SAFE, and the direction is deliberate: an unreadable answer returns
 * `[]` (nothing missing). This gates features off, so a module that cannot
 * answer must not be able to disable working functionality on a hunch — the
 * real evidence is a class we asked about and were told is gone.
 */
export function missingClasses(names: string[]): string[] {
  if (Platform.OS !== 'android' || names.length === 0) return [];
  try {
    return appEnvNative()?.missingClasses?.(names) ?? [];
  } catch {
    return [];
  }
}

/**
 * Start recording native crashes. Returns false where the binary cannot.
 *
 * The JS-side `installErrorLogging()` hooks React Native's `ErrorUtils`, which
 * only ever sees JavaScript throws — a Java exception on the main thread took
 * the process down and left the on-device error log empty, which reads exactly
 * like "nothing went wrong". Android closes that half with an uncaught-
 * exception handler. iOS closes it with MetricKit: almost nothing that kills
 * an iOS build is an ObjC exception (a Swift trap, a bad access, a watchdog
 * kill are all signals), and MetricKit is the system's own record of those,
 * handed to the app on the launch after. The iOS subscriber is ALSO started
 * from the AppDelegate so a delivery cannot beat the first JS call; this call
 * is what connects it to the module's event.
 */
export function installNativeCrashHandler(): boolean {
  try {
    return appEnvNative()?.installCrashHandler?.() ?? false;
  } catch {
    return false;
  }
}

/**
 * Hear about crash rows written AFTER launch. iOS only in practice: MetricKit
 * delivers a few seconds in, after the launch-time drain has already run.
 * Returns the subscription, or null where the module has no such event.
 */
export function onNativeCrashLog(fn: () => void): { remove(): void } | null {
  try {
    return appEnvNative()?.addListener?.('onCrashLog', fn) ?? null;
  } catch {
    return null;
  }
}

/**
 * Ask iOS for extra background time around `name`, returning the release.
 *
 * A background-delivery launch is given a few seconds, and a health read plus
 * a budget build can outlast them; without this the process is suspended mid
 * write. Everywhere else, and on a binary predating the native half, it is a
 * no-op. The release is idempotent and safe to call before the begin resolves.
 */
export function holdBackgroundTime(name: string): () => void {
  if (Platform.OS !== 'ios') return () => {};
  const native = appEnvNative();
  if (!native?.beginBackgroundTask) return () => {};
  let id: number | null = null;
  let released = false;
  const end = (v: number) => { void native.endBackgroundTask?.(v).catch(() => {}); };
  native.beginBackgroundTask(name)
    .then((v) => { if (released) end(v); else id = v; })
    .catch(() => {});
  return () => {
    if (released) return;
    released = true;
    if (id != null) end(id);
  };
}

/** Crashes recorded since the last call, as raw JSON. Reading them clears them. */
export function takeNativeCrashLog(): string {
  try {
    return appEnvNative()?.takeCrashLog?.() ?? '';
  } catch {
    return '';
  }
}

/**
 * Did the native handler swallow Health Connect's empty-heart-rate-record
 * throw at or after `sinceMs`? Asked by a heart-rate read that timed out,
 * because a swallowed throw is exactly what leaves a read hanging. False on
 * iOS, on a binary without the native half, and on any failure: the answer
 * decides whether to stop reading a day for good, so "don't know" must be no.
 */
export function takeSwallowedHrRead(sinceMs: number): boolean {
  if (Platform.OS !== 'android') return false;
  try {
    return appEnvNative()?.takeSwallowedHrRead?.(sinceMs) === true;
  } catch {
    return false;
  }
}

/** Debug builds only (the native side refuses in release): throw the
 *  empty-record exception on a background thread. True when it was thrown. */
export function simulateHrSampleCrash(): boolean {
  if (Platform.OS !== 'android') return false;
  try {
    return appEnvNative()?.simulateHrSampleCrash?.() === true;
  } catch {
    return false;
  }
}

/**
 * A folding iPhone's posture facts, raw (ios/FoldState.swift); src/lib/fold.ts
 * parses them. Null where the call does not exist (Android, an older binary)
 * or failed, which every caller reads as "not a foldable".
 */
export async function readFoldState(): Promise<Record<string, unknown> | null> {
  const fn = appEnvNative()?.foldState;
  if (!fn) return null;
  try {
    return (await fn()) ?? null;
  } catch {
    return null;
  }
}

/** Fires when the posture or size class may have changed; re-read then. */
export function onFoldStateChange(fn: () => void): { remove(): void } | null {
  const m = appEnvNative();
  if (!m?.addListener || !m.foldState) return null;
  try {
    return m.addListener('onFoldState', fn);
  } catch {
    return null;
  }
}

/** How a save dialog ended. `missing` is a binary built before the native half
 *  existed (an OTA reaching an older build), which can only offer the share
 *  sheet instead. */
export type SaveFileOutcome = 'saved' | 'canceled' | 'busy' | 'unavailable' | 'failed' | 'missing';

/**
 * Show the system's own save dialog for a file the app wrote, so the user can
 * name a copy and put it in any folder (Files on iOS, Downloads or any
 * document provider on Android). Never throws.
 */
export async function saveFileAs(path: string, name: string, mime: string): Promise<SaveFileOutcome> {
  const fn = appEnvNative()?.saveFileAs;
  if (!fn) return 'missing';
  try {
    const out = await fn(path, name, mime);
    return (['saved', 'canceled', 'busy', 'unavailable', 'failed'] as const).includes(out as never) ? (out as SaveFileOutcome) : 'failed';
  } catch {
    return 'failed';
  }
}

export type OpenFileOutcome = 'opened' | 'noapp' | 'unavailable' | 'failed' | 'missing';

/**
 * Open a file the app wrote in the system's own viewer: Quick Look on iOS, the
 * default app for its type on Android. `uri` is a file:// URI on iOS and a
 * content:// URI on Android (the caller converts it, since the FileProvider
 * belongs to expo-file-system). Never throws; 'missing' is a binary built
 * before this existed.
 */
export async function openFile(uri: string, mime: string): Promise<OpenFileOutcome> {
  const fn = appEnvNative()?.openFile;
  if (!fn) return 'missing';
  try {
    const out = await fn(uri, mime);
    return (['opened', 'noapp', 'unavailable', 'failed'] as const).includes(out as never) ? (out as OpenFileOutcome) : 'failed';
  } catch {
    return 'failed';
  }
}
