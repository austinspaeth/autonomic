/**
 * A note left on the review request card instead of a review, in the user's
 * own words: `POST /ping/rvt/{install code}` with `{ text }`.
 *
 * NOT a ping. The card's `N` letter is still counted on the ordinary
 * `/ping/rvc` route (somebody chose the note door); this row is what they
 * wrote. Like the typed "Other" answer (./heardFrom.js) it is text somebody
 * typed, so it lives in a file of its own and is read back ONLY through the
 * authenticated `/master` API (`REVIEW_NOTES`), never the shared-key report.
 *
 * One row per submission (`PK REVIEWNOTE`, `SK <iso time>#<random>`). Line
 * breaks are kept (a note is prose, not a label), other control characters
 * dropped, blank-line runs collapsed, and the length capped at
 * REVIEW_NOTE_MAX. An address-shaped token is replaced, the rule every typed
 * field here follows: the card offers email separately for anybody who wants
 * a reply.
 */
const crypto = require('node:crypto');
const { PutCommand, QueryCommand } = require('@aws-sdk/lib-dynamodb');

const PK = 'REVIEWNOTE';
const REVIEW_NOTE_MAX = 2000;
/** A body larger than this is not one the app wrote. */
const REVIEW_NOTE_BODY_MAX = 12000;

/** Clean one typed note, or null if nothing is left. Pure. */
const cleanReviewNote = (raw) => {
  if (typeof raw !== 'string') return null;
  const s = raw
    .replace(/\r\n?/g, '\n')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f]+/g, ' ')
    .replace(/[^\s@]+@[^\s@]+\.[^\s@]{2,}/g, '<email>')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, REVIEW_NOTE_MAX)
    .trim();
  return s || null;
};

/** Decode one submission body, or null if it is not one. Pure. */
const readReviewNote = (event) => {
  let raw = event?.body;
  if (typeof raw !== 'string' || !raw) return null;
  if (event.isBase64Encoded) raw = Buffer.from(raw, 'base64').toString('utf8');
  if (raw.length > REVIEW_NOTE_BODY_MAX) return null;
  let b;
  try { b = JSON.parse(raw); } catch { return null; }
  if (!b || typeof b !== 'object' || Array.isArray(b)) return null;
  const text = cleanReviewNote(b.text);
  return text ? { text, dev: b.dev === true } : null;
};

const writeReviewNote = async (ddb, table, n, install, nowMs) => {
  const at = new Date(nowMs).toISOString();
  await ddb.send(new PutCommand({
    TableName: table,
    Item: {
      PK,
      SK: `${at}#${crypto.randomBytes(4).toString('hex')}`,
      text: n.text,
      cohort: install.iso,
      platform: install.platform || 'U',
      tier: install.tier || null,
      version: install.version || null,
      dev: n.dev,
      at,
      entityType: 'REVIEWNOTE',
    },
  }));
};

/** Every note, newest first. Authenticated `/master` API only. */
const readReviewNotes = async (ddb, table) => {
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
        text: item.text || '',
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

module.exports = {
  cleanReviewNote, readReviewNote, writeReviewNote, readReviewNotes, REVIEW_NOTE_MAX,
};
