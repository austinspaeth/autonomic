/**
 * The "Other" answer to "How did you hear about Autonomic?", in the user's
 * own words: `POST /ping/hdt/{install code}` with `{ text }`.
 *
 * NOT a ping. Every counter on this function is a fixed alphabet and a number;
 * this carries text somebody typed, so like the giveaway sign-up it lives in a
 * file of its own and is read back ONLY through the authenticated `/master`
 * API (`HEARD_FROM`), never the shared-key report. The answer letter `O` is
 * still counted on the ordinary `/ping/hdy` route; this row is the words
 * behind it.
 *
 * One row per submission (`PK HEARDFROM`, `SK <iso time>#<random>`): there is
 * no install identifier to upsert on, and the card is asked once per install,
 * so a duplicate is a rare resend rather than a pattern. The text is trimmed,
 * control characters and runs of whitespace collapsed, and capped at
 * HEARD_TEXT_MAX; an address-shaped token is replaced, since the field asks
 * where they heard of us and nothing needs an email to answer that.
 */
const crypto = require('node:crypto');
const { PutCommand, QueryCommand } = require('@aws-sdk/lib-dynamodb');

const PK = 'HEARDFROM';
const HEARD_TEXT_MAX = 200;
/** A body larger than this is not one the app wrote. */
const HEARD_BODY_MAX = 2048;

/** Clean one typed answer, or null if nothing is left. Pure. */
const cleanHeardText = (raw) => {
  if (typeof raw !== 'string') return null;
  const s = raw
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/[^\s@]+@[^\s@]+\.[^\s@]{2,}/g, '<email>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, HEARD_TEXT_MAX)
    .trim();
  return s || null;
};

/** Decode one submission body, or null if it is not one. Pure. */
const readHeardFrom = (event) => {
  let raw = event?.body;
  if (typeof raw !== 'string' || !raw) return null;
  if (event.isBase64Encoded) raw = Buffer.from(raw, 'base64').toString('utf8');
  if (raw.length > HEARD_BODY_MAX) return null;
  let b;
  try { b = JSON.parse(raw); } catch { return null; }
  if (!b || typeof b !== 'object' || Array.isArray(b)) return null;
  const text = cleanHeardText(b.text);
  return text ? { text, dev: b.dev === true } : null;
};

const writeHeardFrom = async (ddb, table, h, install, nowMs) => {
  const at = new Date(nowMs).toISOString();
  await ddb.send(new PutCommand({
    TableName: table,
    Item: {
      PK,
      SK: `${at}#${crypto.randomBytes(4).toString('hex')}`,
      text: h.text,
      cohort: install.iso,
      platform: install.platform || 'U',
      tier: install.tier || null,
      version: install.version || null,
      dev: h.dev,
      at,
      entityType: 'HEARDFROM',
    },
  }));
};

/** Every typed answer, newest first. Authenticated `/master` API only. */
const readHeardFroms = async (ddb, table) => {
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

module.exports = { cleanHeardText, readHeardFrom, writeHeardFrom, readHeardFroms, HEARD_TEXT_MAX };
