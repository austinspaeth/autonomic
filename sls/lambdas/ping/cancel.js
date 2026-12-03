/**
 * The cancellation survey's words and reports: `POST /ping/cxt/{install code}`.
 *
 * NOT a ping. The reason LETTER is counted on the ordinary `/ping/cxl` route;
 * this row carries what only a body can: the text somebody typed (Other, or
 * which app they are moving to) and, for Technical issues and Readings not
 * accurate, a REPORT from the phone: its build and hardware, and the recent
 * entries of the app's own error log (tag, redacted message, count, age).
 * Never health data — the app's error log holds none, and every message is
 * redacted again here with the fault route's own rule, because this is the
 * only promise that survives a build we did not ship.
 *
 * Read back ONLY through the authenticated `/master` API (`CANCELS`), like the
 * giveaway, never the shared-key report. One row per submission
 * (`PK CANCEL`, `SK <iso time>#<random>`); rows expire after CANCEL_TTL_DAYS.
 */
const crypto = require('node:crypto');
const { PutCommand, QueryCommand } = require('@aws-sdk/lib-dynamodb');

const PK = 'CANCEL';
const CANCEL_BODY_MAX = 16384;
const CANCEL_TEXT_MAX = 300;
const CANCEL_ERRORS_MAX = 25;
const CANCEL_TTL_DAYS = 365;
/** The reasons a body may name: the `cxl` answer letters. */
const CANCEL_REASONS = {
  E: 'expensive', N: 'not-using', T: 'technical', A: 'accuracy', M: 'missing-feature',
  O: 'other-app', B: 'feeling-better', R: 'other', W: 'rather-not-say',
};
/** The only spec keys kept, each a short string. */
const SPEC_KEYS = [
  'os', 'osVersion', 'apiLevel', 'manufacturer', 'brand', 'model',
  'appVersion', 'nativeVersion', 'nativeBuild', 'runtimeVersion', 'channel', 'tier',
];

const cleanText = (raw, max = CANCEL_TEXT_MAX) => {
  if (typeof raw !== 'string') return null;
  const s = raw
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/[^\s@]+@[^\s@]+\.[^\s@]{2,}/g, '<email>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
    .trim();
  return s || null;
};

const int = (v, max) => {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n >= 0 ? Math.min(n, max) : null;
};

/** Decode one submission, or null. Pure; the fault rules are passed in so this
 *  file never requires main.js (which requires it). */
const readCancel = (event, { redact, safeTag }) => {
  let raw = event?.body;
  if (typeof raw !== 'string' || !raw) return null;
  if (event.isBase64Encoded) raw = Buffer.from(raw, 'base64').toString('utf8');
  if (raw.length > CANCEL_BODY_MAX) return null;
  let b;
  try { b = JSON.parse(raw); } catch { return null; }
  if (!b || typeof b !== 'object' || Array.isArray(b)) return null;
  const reason = typeof b.reason === 'string' && CANCEL_REASONS[b.reason] ? b.reason : null;
  if (!reason) return null;
  const text = cleanText(b.text);
  let report = null;
  if (b.report && typeof b.report === 'object' && !Array.isArray(b.report)) {
    const specs = {};
    const s = b.report.specs && typeof b.report.specs === 'object' ? b.report.specs : {};
    SPEC_KEYS.forEach((k) => {
      const v = s[k];
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
        const c = cleanText(String(v), 60);
        if (c) specs[k] = c;
      }
    });
    const errors = (Array.isArray(b.report.errors) ? b.report.errors : [])
      .slice(-CANCEL_ERRORS_MAX)
      .filter((e) => e && typeof e === 'object')
      .map((e) => ({
        tag: safeTag(e.tag),
        msg: redact(e.msg),
        n: int(e.n, 1e6) || 1,
        ageDays: int(e.ageDays, 3650),
        fatal: e.fatal === true,
      }));
    report = { specs, errors };
  }
  // A body with nothing a counter could not already say is not worth a row.
  if (!text && !report) return null;
  return { reason, text, report, dev: b.dev === true };
};

const writeCancel = async (ddb, table, c, install, nowMs) => {
  const at = new Date(nowMs).toISOString();
  await ddb.send(new PutCommand({
    TableName: table,
    Item: {
      PK,
      SK: `${at}#${crypto.randomBytes(4).toString('hex')}`,
      reason: c.reason,
      text: c.text,
      report: c.report,
      cohort: install.iso,
      platform: install.platform || 'U',
      tier: install.tier || null,
      version: install.version || null,
      dev: c.dev,
      at,
      entityType: 'CANCEL',
      expiresAt: Math.floor(nowMs / 1000) + CANCEL_TTL_DAYS * 86400,
    },
  }));
};

/** Every submission, newest first. Authenticated `/master` API only. */
const readCancels = async (ddb, table) => {
  const rows = [];
  let ExclusiveStartKey;
  do {
    // eslint-disable-next-line no-await-in-loop
    const res = await ddb.send(new QueryCommand({
      TableName: table,
      KeyConditionExpression: 'PK = :pk',
      ExpressionAttributeValues: { ':pk': PK },
      ScanIndexForward: false,
      ExclusiveStartKey,
    }));
    (res.Items || []).forEach((item) => {
      rows.push({
        reason: item.reason || null,
        text: item.text || null,
        report: item.report || null,
        cohort: item.cohort || null,
        platform: item.platform || 'U',
        tier: item.tier || null,
        version: item.version || null,
        dev: item.dev === true,
        at: item.at || null,
      });
    });
    ExclusiveStartKey = res.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return { rows };
};

module.exports = { readCancel, writeCancel, readCancels, CANCEL_REASONS, CANCEL_ERRORS_MAX, CANCEL_TEXT_MAX };
