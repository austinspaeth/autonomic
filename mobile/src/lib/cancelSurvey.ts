/**
 * The cancellation survey — the pure half.
 *
 * Settings → Subscription → "Cancel subscription" (shown only while a
 * subscription is active) raises a small card asking why. The app cannot
 * cancel a store subscription itself, so every path ends at the store's own
 * subscription page; what the card does is listen, and answer the reasons it
 * can do something about (a cheaper year, a daily reminder, a fix by email).
 *
 * Counted on the `cxl` route, per letter: `S` raised, one reason letter or
 * `X` closed without one, then what was done on the follow-up card. Typed words
 * and, for a technical or accuracy reason, a report of this phone's build and
 * recent error-log entries go as `POST /ping/cxt` (built here, sent by the
 * shell), never on a counter. The report carries no health data: the error log
 * holds none, and every message is redacted before it leaves.
 */
import type { LoggedError } from './diagnostics/errorBuffer';
import { redactMessage } from './errorReport';

export type CancelReason =
  | 'expensive' | 'notUsing' | 'technical' | 'accuracy' | 'missingFeature'
  | 'otherApp' | 'better' | 'other' | 'ratherNot';

export type CancelAction = 'shown' | 'dismissed' | 'promo' | 'reminder' | 'email' | 'store';

export type CancelCode =
  | 'S' | 'E' | 'N' | 'T' | 'A' | 'M' | 'O' | 'B' | 'R' | 'W' | 'X' | 'P' | 'D' | 'H' | 'C';

const REASON_CODE: Record<CancelReason, CancelCode> = {
  expensive: 'E', notUsing: 'N', technical: 'T', accuracy: 'A', missingFeature: 'M',
  otherApp: 'O', better: 'B', other: 'R', ratherNot: 'W',
};
const ACTION_CODE: Record<CancelAction, CancelCode> = {
  shown: 'S', dismissed: 'X', promo: 'P', reminder: 'D', email: 'H', store: 'C',
};

export function cancelCode(a: CancelReason | CancelAction | string | undefined): CancelCode | undefined {
  if (!a) return undefined;
  return (REASON_CODE as Record<string, CancelCode>)[a] ?? (ACTION_CODE as Record<string, CancelCode>)[a];
}

/** The reasons, in the order the card shows them, two to a row. Other (a text
 *  field) sits full width beneath them, then "I'd rather not say". */
export const CANCEL_REASONS: { key: CancelReason; label: string }[] = [
  { key: 'expensive', label: 'Too expensive' },
  { key: 'notUsing', label: 'Not using it' },
  { key: 'technical', label: 'Technical issue' },
  { key: 'accuracy', label: 'Not accurate' },
  { key: 'missingFeature', label: 'Missing a feature' },
  { key: 'otherApp', label: 'Using another app' },
  { key: 'better', label: 'Feeling better' },
];

/** A reason whose follow-up sends this phone's error log with it. */
export const reportsDevice = (r: CancelReason): boolean => r === 'technical' || r === 'accuracy';

export const MAX_REPORT_ERRORS = 25;
export const MAX_CANCEL_TEXT = 300;

export interface CancelSpecs {
  os?: string; osVersion?: string; apiLevel?: string; manufacturer?: string; brand?: string; model?: string;
  appVersion?: string; nativeVersion?: string; nativeBuild?: string; runtimeVersion?: string; channel?: string; tier?: string;
}

export interface CancelReportError { tag: string; msg: string; n: number; ageDays: number | null; fatal: boolean }

export interface CancelBody {
  reason: CancelCode;
  text?: string;
  report?: { specs: CancelSpecs; errors: CancelReportError[] };
}

/** The newest error-log entries, redacted, timestamps reduced to ages in days. */
export function reportErrors(log: LoggedError[], nowMs: number, max = MAX_REPORT_ERRORS): CancelReportError[] {
  return log.slice(-max).map((e) => {
    const at = Date.parse(e.at);
    return {
      tag: e.tag,
      msg: redactMessage(e.msg),
      n: e.n ?? 1,
      ageDays: Number.isFinite(at) ? Math.max(0, Math.floor((nowMs - at) / 864e5)) : null,
      fatal: !!e.fatal,
    };
  });
}

/** One submission, or null when there is nothing a counter could not say. */
export function cancelBody(reason: CancelReason, opts: {
  text?: string; specs?: CancelSpecs; log?: LoggedError[]; nowMs?: number;
}): CancelBody | null {
  const text = opts.text?.trim().slice(0, MAX_CANCEL_TEXT) || undefined;
  const report = reportsDevice(reason) && opts.specs
    ? { specs: opts.specs, errors: reportErrors(opts.log ?? [], opts.nowMs ?? Date.now()) }
    : undefined;
  if (!text && !report) return null;
  return { reason: REASON_CODE[reason], ...(text ? { text } : {}), ...(report ? { report } : {}) };
}
