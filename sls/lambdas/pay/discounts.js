/**
 * Discount codes for the /pro/ checkout: a percentage off any plan, created
 * from the dashboards (CODE_CREATE with kind `discount`), typed on the page.
 *
 * They live under their OWN partition, `PK DISCOUNT`, never `PK CODE`. The
 * app's redeem route (../ping/codes.js) only ever reads `PK CODE`, so a
 * discount code typed into Settings → Redeem a code answers "no such code"
 * instead of being stamped as a spent days code worth nothing. Creating either
 * kind refuses a string the other partition already holds, so one code never
 * means two things.
 *
 * The page CHECKS a code (`GET /pay/discount`) to show the reduced price, and
 * checkout checks it AGAIN and prices the session itself: the amount Stripe
 * charges is never taken from the browser. A use is counted when a session
 * that carried the code is FULFILLED (paid), not when checkout opens, so an
 * abandoned checkout spends nothing. The limit is therefore checked at
 * checkout and counted at payment: two buyers racing for the last use can
 * both pay. That is the cheap direction to be wrong in.
 *
 * `percentOff` is 1 to 90, so the cheapest plan still charges at least $1
 * (Stripe refuses a card payment under $0.50). Free Pro is a days code.
 * `endsAt` is an ISO string, deliberately not `expiresAt`: that is the table's
 * TTL attribute and the row would be deleted, taking its history with it.
 */
const { GetCommand, PutCommand, UpdateCommand, QueryCommand } = require('@aws-sdk/lib-dynamodb');
const { normCode, generateCode, NOTE_MAX, CODE_MIN, CODE_MAX } = require('../ping/codes');
const { discountedCents } = require('./plans');

const DISCOUNT_PK = 'DISCOUNT';
const PERCENT_MIN = 1;
const PERCENT_MAX = 90;
const USES_MAX = 100000;
const VALID_DAYS_MAX = 3650;
const DAY_MS = 24 * 60 * 60 * 1000;

const isCondFail = (err) => err?.name === 'ConditionalCheckFailedException';

const normPercent = (raw) => {
  const n = Number(raw);
  return Number.isInteger(n) && n >= PERCENT_MIN && n <= PERCENT_MAX ? n : null;
};

const maxUsesOf = (item) => {
  const n = Number(item?.maxUses);
  return Number.isInteger(n) && n > 0 ? n : null;
};

/** 'ok' | 'used up' | 'ended' */
const discountStatus = (item, nowMs) => {
  const max = maxUsesOf(item);
  if (max !== null && (Number(item?.uses) || 0) >= max) return 'used up';
  const end = Date.parse(item?.endsAt || '');
  if (Number.isFinite(end) && end <= nowMs) return 'ended';
  return 'ok';
};

/**
 * Look a typed code up: `{ status: 'ok', code, percentOff }`,
 * `{ status: 'used' }` (used up or ended) or `{ status: 'missing' }`.
 */
const readDiscount = async (ddb, table, raw, nowMs = Date.now()) => {
  const code = normCode(raw);
  if (!code) return { status: 'missing' };
  const got = await ddb.send(new GetCommand({ TableName: table, Key: { PK: DISCOUNT_PK, SK: code } }));
  const item = got.Item;
  const pct = normPercent(item?.percentOff);
  if (!item || !pct) return { status: 'missing' };
  if (discountStatus(item, nowMs) !== 'ok') return { status: 'used' };
  return { status: 'ok', code, percentOff: pct };
};

/** Count one paid use. Best effort: the buyer has paid either way. */
const countDiscountUse = async (ddb, table, raw, nowMs = Date.now()) => {
  const code = normCode(raw);
  if (!code) return false;
  try {
    await ddb.send(new UpdateCommand({
      TableName: table,
      Key: { PK: DISCOUNT_PK, SK: code },
      ConditionExpression: 'attribute_exists(PK)',
      UpdateExpression: 'SET #uses = if_not_exists(#uses, :zero) + :one, #last = :now',
      ExpressionAttributeNames: { '#uses': 'uses', '#last': 'lastUsedAt' },
      ExpressionAttributeValues: { ':zero': 0, ':one': 1, ':now': new Date(nowMs).toISOString() },
    }));
    return true;
  } catch (err) {
    if (isCondFail(err)) return false;
    throw err;
  }
};

/** The dashboard's row, in the shape of the access-code rows beside it. */
const publicDiscount = (item, nowMs = Date.now()) => {
  const status = discountStatus(item, nowMs);
  return {
    code: item.code || item.SK,
    kind: 'discount',
    days: 0,
    note: item.note || '',
    createdAt: item.createdAt || null,
    used: status !== 'ok',
    redeemedAt: item.lastUsedAt || null,
    redeemedPlatform: null,
    redeemedVersion: null,
    percentOff: normPercent(item.percentOff) || 0,
    uses: Number(item.uses) || 0,
    maxUses: maxUsesOf(item),
    endsAt: item.endsAt || null,
    status,
  };
};

/**
 * Create a discount code (dashboard only): `{ percentOff, maxUses?, validDays?,
 * code?, note? }`. Empty `maxUses` is unlimited, empty `validDays` never ends.
 * Never overwrites, and refuses a code the access-code partition holds.
 */
const createDiscount = async (ddb, table, payload = {}, nowMs = Date.now()) => {
  const pct = normPercent(payload.percentOff);
  if (!pct) return { ok: false, error: `Percent off must be a whole number from ${PERCENT_MIN} to ${PERCENT_MAX}.` };
  let maxUses = null;
  if (payload.maxUses !== undefined && payload.maxUses !== null && payload.maxUses !== '' && Number(payload.maxUses) !== 0) {
    const n = Number(payload.maxUses);
    if (!Number.isInteger(n) || n < 1 || n > USES_MAX) return { ok: false, error: 'Uses must be a whole number, or empty for unlimited.' };
    maxUses = n;
  }
  let endsAt = null;
  if (payload.validDays !== undefined && payload.validDays !== null && payload.validDays !== '' && Number(payload.validDays) !== 0) {
    const n = Number(payload.validDays);
    if (!Number.isInteger(n) || n < 1 || n > VALID_DAYS_MAX) return { ok: false, error: 'Days valid must be a whole number, or empty for no end.' };
    endsAt = new Date(nowMs + n * DAY_MS).toISOString();
  }
  const wanted = typeof payload.code === 'string' ? payload.code.trim() : '';
  let fixed = null;
  if (wanted) {
    fixed = normCode(wanted);
    if (!fixed) return { ok: false, error: `A code is ${CODE_MIN} to ${CODE_MAX} letters and numbers.` };
  }
  const note = typeof payload.note === 'string' ? payload.note.trim().slice(0, NOTE_MAX) : '';

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const code = fixed || generateCode();
    // eslint-disable-next-line no-await-in-loop
    const other = await ddb.send(new GetCommand({ TableName: table, Key: { PK: 'CODE', SK: code } }));
    if (other.Item) {
      if (fixed) return { ok: false, error: 'That code already exists.' };
      continue; // eslint-disable-line no-continue
    }
    const row = {
      PK: DISCOUNT_PK, SK: code, entityType: 'DISCOUNT', code, kind: 'discount', percentOff: pct,
      uses: 0, note, createdAt: new Date(nowMs).toISOString(),
      ...(maxUses ? { maxUses } : {}),
      ...(endsAt ? { endsAt } : {}),
    };
    try {
      // eslint-disable-next-line no-await-in-loop
      await ddb.send(new PutCommand({ TableName: table, Item: row, ConditionExpression: 'attribute_not_exists(PK)' }));
      return { ok: true, code: publicDiscount(row, nowMs) };
    } catch (err) {
      if (!isCondFail(err)) throw err;
      if (fixed) return { ok: false, error: 'That code already exists.' };
    }
  }
  return { ok: false, error: 'Could not generate a code. Try again.' };
};

/** Every discount code, newest first. */
const listDiscounts = async (ddb, table, nowMs = Date.now()) => {
  const rows = [];
  let ExclusiveStartKey;
  do {
    // eslint-disable-next-line no-await-in-loop
    const res = await ddb.send(new QueryCommand({
      TableName: table,
      KeyConditionExpression: 'PK = :pk',
      ExpressionAttributeValues: { ':pk': DISCOUNT_PK },
      ExclusiveStartKey,
    }));
    (res.Items || []).forEach((item) => rows.push(publicDiscount(item, nowMs)));
    ExclusiveStartKey = res.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  rows.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return rows;
};

module.exports = {
  DISCOUNT_PK, PERCENT_MIN, PERCENT_MAX,
  normPercent, discountedCents, discountStatus, readDiscount, countDiscountUse,
  publicDiscount, createDiscount, listDiscounts,
};
