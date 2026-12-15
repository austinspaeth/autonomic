/**
 * Access codes: a code the owner hands to somebody. Three kinds:
 *
 *   - `days` (the original, and what a row with no `kind` is): worth N days of
 *     full access in the app.
 *   - `promo`: unlocks the $24.99 year (`com.autonomic.journal.yearly.promo`),
 *     a product no screen in the app sells any more. Entering one only CHECKS
 *     it; the code is spent by a second call the phone makes after the store
 *     confirms the purchase, so a cancelled sheet or a failed payment leaves it
 *     good to try again.
 *   - `paid`: a Pro code BOUGHT on autonomic.care/pro through Stripe (see
 *     lambdas/pay). Never created from the dashboard: `createPaidCode` is
 *     called by the payment fulfilment alone. It may be redeemed up to
 *     `maxUses` (5) times, so a reinstall or a new phone is not a lost
 *     purchase, and its clock starts at the FIRST redemption:
 *     `expiresAt = first redemption + days`. Every redemption grants what is
 *     LEFT of that window in whole days, rounded up. Out of uses or past
 *     `expiresAt`, it answers 409 like a spent code.
 *
 *     `activatedAt` / `expiresAt` are absent on a fresh paid row rather than
 *     stored as null: the claim sets them with `if_not_exists`, and DynamoDB
 *     counts a NULL attribute as existing, so a stored null would never be
 *     replaced. `expiresAt` is an ISO STRING on purpose: the table's TTL runs
 *     on that attribute name, and a number there would have DynamoDB delete
 *     the code row (and its purchase record) once it expired.
 *
 *   POST /ping/cde/D082126I-TF-V1.31.0
 *   { "code": "K7WQ-M2XD", "dev": false }
 *   -> 200 { "ok": true, "days": 30 }      a days code; spent, the app extends its window
 *   -> 200 { "ok": true, "offer": "promo" } a promo code; NOT spent, the app offers the purchase
 *   -> 200 { "ok": true, "days": 87, "usesLeft": 3 } a paid code; one use spent, days LEFT of its window
 *   -> 404 { "ok": false }                 no such code
 *   -> 409 { "ok": false, "used": true }   the code was already redeemed
 *   -> 400 { "ok": false }                 not a code at all
 *
 *   { "code": "K7WQ-M2XD", "purchased": true }
 *   -> 200 { "ok": true }                  a promo code, now spent
 *   -> 409 / 404                            as above (a days code is never spent this way)
 *
 * Like the giveaway sign-up beside it, THIS IS NOT A PING. It rides the ping
 * function for the plumbing (the install code in the path gives platform and
 * version with no second decoder) and it ANSWERS, because the app has to be
 * told the length. It carries the code the user typed and nothing else: no
 * identifier, nothing from the journal.
 *
 * One row per code (`PK CODE`, `SK <normalised code>`), created ONLY through
 * the authenticated `/master` API. Two properties, both deliberate:
 *
 *   - A code is SINGLE-USE. The first redemption stamps the row (`redeemed`,
 *     `redeemedAt`) in one conditional write, so two phones racing for one code
 *     cannot both win, and every later attempt answers 409. Somebody who
 *     reinstalls or changes phone asks the owner for another code. The cost is
 *     stated plainly: with no install identifier the server cannot tell "the
 *     same phone asking again" from anybody else, so a redemption whose ANSWER
 *     is lost on the way back (the phone dropped off the network mid-request)
 *     has spent the code without granting anything, and the fix is a new code.
 *   - A code is NOT revocable. There is no delete and no edit: the grant lives
 *     on the phone the moment it is redeemed, so removing the row could only
 *     ever stop a redemption that has not happened yet while looking like it
 *     did more.
 *
 * The route is public, so the code is the whole secret. A generated code is 8
 * characters over a 31-letter alphabet (~8.5e11); a hand-typed one must be at
 * least CODE_MIN characters.
 */
const crypto = require('node:crypto');
const {
  GetCommand, PutCommand, UpdateCommand, QueryCommand,
} = require('@aws-sdk/lib-dynamodb');

const PK = 'CODE';
const CODE_MIN = 6;
const CODE_MAX = 24;
/** 999 is the owner's "forever"; nothing longer means anything. */
const DAYS_MAX = 999;
const NOTE_MAX = 120;
const CODE_BODY_MAX = 512;
/** No 0/O, 1/I: a code is read aloud and typed on a phone. */
const GEN_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const GEN_LENGTH = 8;
const DAY_MS = 24 * 60 * 60 * 1000;
/** How many times one bought code may be redeemed (reinstalls, a new phone). */
const PAID_MAX_USES = 5;

/** Uppercased with everything but letters and digits dropped, so "k7wq-m2xd",
 *  "K7WQ M2XD" and "K7WQM2XD" are one code. Null when it cannot be one. */
const normCode = (raw) => {
  if (typeof raw !== 'string') return null;
  const s = raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return s.length >= CODE_MIN && s.length <= CODE_MAX ? s : null;
};

const normDays = (raw) => {
  const n = Math.round(Number(raw));
  return Number.isFinite(n) && n >= 1 && n <= DAYS_MAX ? n : null;
};

const generateCode = () => {
  const bytes = crypto.randomBytes(GEN_LENGTH);
  let out = '';
  // 256 is a multiple of 32, so the modulo carries no bias.
  for (let i = 0; i < GEN_LENGTH; i += 1) out += GEN_ALPHABET[bytes[i] % GEN_ALPHABET.length];
  return out;
};

/** Decode one redemption body, or null if it is not one. Pure. */
const readRedeem = (event) => {
  let raw = event?.body;
  if (typeof raw !== 'string' || !raw) return null;
  if (event.isBase64Encoded) raw = Buffer.from(raw, 'base64').toString('utf8');
  if (raw.length > CODE_BODY_MAX) return null;
  let b;
  try { b = JSON.parse(raw); } catch { return null; }
  if (!b || typeof b !== 'object' || Array.isArray(b)) return null;
  const code = normCode(b.code);
  if (!code) return null;
  const r = { code, dev: b.dev === true };
  if (b.purchased === true) r.purchased = true;
  return r;
};

/** What the dashboard may create. `paid` is created by fulfilment alone. */
const KINDS = ['days', 'promo'];
/** A row's kind; a row written before kinds existed is a days code. */
const kindOf = (item) => {
  if (item?.kind === 'promo') return 'promo';
  if (item?.kind === 'paid') return 'paid';
  return 'days';
};

const isMissing = (err) => err?.name === 'ConditionalCheckFailedException';

const maxUsesOf = (item) => {
  const n = Math.round(Number(item?.maxUses));
  return Number.isFinite(n) && n >= 1 ? n : PAID_MAX_USES;
};

/** A paid code's window has closed. Never true before its first redemption. */
const isExpired = (item, nowMs) => {
  const t = Date.parse(item?.expiresAt || '');
  return Number.isFinite(t) && t <= nowMs;
};

/** Whole days left until `expiresAt`, rounded UP (a code with 2 hours left is
 *  worth a day, not nothing). A code never redeemed is worth all of its days. */
const remainingDays = (item, nowMs) => {
  const t = Date.parse(item?.expiresAt || '');
  if (!Number.isFinite(t)) return normDays(item?.days);
  const left = Math.ceil((t - nowMs) / DAY_MS);
  return left >= 1 ? left : null;
};

const isUsed = (item, nowMs = Date.now()) => {
  if (kindOf(item) === 'paid') {
    return (Number(item?.uses) || 0) >= maxUsesOf(item) || isExpired(item, nowMs);
  }
  return Number(item?.redeemed) > 0;
};

/** A paid code as the app is told it: days LEFT and uses left, or used. */
const paidAnswer = (item, nowMs) => {
  if (isUsed(item, nowMs)) return { status: 'used' };
  const days = remainingDays(item, nowMs);
  if (!days) return { status: 'used' };
  return { status: 'ok', days, usesLeft: Math.max(0, maxUsesOf(item) - (Number(item.uses) || 0)) };
};

/**
 * Honour a code, ONCE: `{ status: 'ok', days }`, `{ status: 'used' }` or
 * `{ status: 'missing' }`. The claim is one conditional write, so a code can
 * be won by exactly one request. A development build is told what the code is
 * worth without spending it, so the route can be exercised without burning the
 * owner's codes.
 */
const redeemCode = async (ddb, table, r, install, nowMs) => {
  const peek = async () => {
    const res = await ddb.send(new GetCommand({ TableName: table, Key: { PK, SK: r.code } }));
    if (!res.Item) return { status: 'missing' };
    if (kindOf(res.Item) === 'paid') return { ...paidAnswer(res.Item, nowMs), paid: true, item: res.Item };
    if (isUsed(res.Item)) return { status: 'used' };
    if (kindOf(res.Item) === 'promo') return { status: 'ok', offer: 'promo' };
    const days = normDays(res.Item.days);
    return days ? { status: 'ok', days } : { status: 'missing' };
  };
  // A promo code is only checked here. It is spent by `purchased`, below,
  // and a days code is never spent that way.
  if (r.dev) return strip(await peek());
  if (r.purchased) return spendPromo(ddb, table, r, install, nowMs, peek);
  try {
    const res = await ddb.send(new UpdateCommand({
      TableName: table,
      Key: { PK, SK: r.code },
      // Never a promo row: answering a check must not spend it. Never a paid
      // row either: that is redeemPaid's many-use claim, below.
      ConditionExpression: 'attribute_exists(PK) AND (attribute_not_exists(#n) OR #n = :zero)'
        + ' AND (attribute_not_exists(#kind) OR (#kind <> :promo AND #kind <> :paid))',
      UpdateExpression: 'SET #n = :one, #at = :now, #platform = :platform, #version = :version',
      ExpressionAttributeNames: {
        '#n': 'redeemed', '#at': 'redeemedAt', '#platform': 'redeemedPlatform', '#version': 'redeemedVersion',
        '#kind': 'kind',
      },
      ExpressionAttributeValues: {
        ':zero': 0,
        ':promo': 'promo',
        ':paid': 'paid',
        ':one': 1,
        ':now': new Date(nowMs).toISOString(),
        ':platform': install.platform || 'U',
        ':version': install.version || null,
      },
      ReturnValues: 'ALL_NEW',
    }));
    const days = normDays(res.Attributes?.days);
    return days ? { status: 'ok', days } : { status: 'missing' };
  } catch (err) {
    if (!isMissing(err)) throw err;
    // Refused: no such code, a spent one, a promo code (which a check never
    // spends) or a paid one (claimed below). Which one is a different answer,
    // so look.
    const now = await peek();
    if (now.paid) return now.status === 'ok' ? redeemPaid(ddb, table, r, install, nowMs, now.item) : strip(now);
    if (now.offer) return now;
    return now.status === 'ok' ? { status: 'used' } : now;
  }
};

/** The routing flag never leaves this file. */
// eslint-disable-next-line no-unused-vars
const strip = ({ paid, item, ...rest }) => rest;

/**
 * One redemption of a paid code: a single conditional write that holds while
 * uses remain and the window (if started) is still open. The first redemption
 * starts the window; every later one only counts and logs. Answers the days
 * LEFT, so a second phone gets the rest of the purchase, not a fresh one.
 */
const redeemPaid = async (ddb, table, r, install, nowMs, seen) => {
  const nowIso = new Date(nowMs).toISOString();
  // `days` is needed to stamp the first expiry, and an UpdateExpression cannot
  // do date arithmetic, so it comes from the row the caller already read. It
  // never changes on a row; everything that does is in the condition.
  const days = normDays(seen?.days);
  if (!seen || kindOf(seen) !== 'paid' || !days) return { status: 'missing' };
  let res;
  try {
    res = await ddb.send(new UpdateCommand({
      TableName: table,
      Key: { PK, SK: r.code },
      ConditionExpression: 'attribute_exists(PK) AND #kind = :paid AND #uses < #max'
        + ' AND (attribute_not_exists(#exp) OR #exp > :now)',
      UpdateExpression: 'SET #uses = #uses + :one, #n = :one, #at = :now, #platform = :platform,'
        + ' #version = :version, #reds = list_append(if_not_exists(#reds, :empty), :red),'
        + ' #act = if_not_exists(#act, :now), #exp = if_not_exists(#exp, :exp)',
      ExpressionAttributeNames: {
        '#kind': 'kind', '#uses': 'uses', '#max': 'maxUses', '#exp': 'expiresAt', '#act': 'activatedAt',
        '#n': 'redeemed', '#at': 'redeemedAt', '#platform': 'redeemedPlatform', '#version': 'redeemedVersion',
        '#reds': 'redemptions',
      },
      ExpressionAttributeValues: {
        ':paid': 'paid',
        ':one': 1,
        ':now': nowIso,
        ':exp': new Date(nowMs + days * DAY_MS).toISOString(),
        ':platform': install.platform || 'U',
        ':version': install.version || null,
        ':empty': [],
        ':red': [{ at: nowIso, platform: install.platform || 'U', version: install.version || null }],
      },
      ReturnValues: 'ALL_NEW',
    }));
  } catch (err) {
    if (!isMissing(err)) throw err;
    return { status: 'used' };
  }
  const item = res.Attributes || {};
  const left = remainingDays(item, nowMs);
  if (!left) return { status: 'used' };
  return { status: 'ok', days: left, usesLeft: Math.max(0, maxUsesOf(item) - (Number(item.uses) || 0)) };
};

/**
 * Spend a promo code once the store has confirmed its purchase. The same
 * one-winner conditional write as a days code. The phone is the only witness
 * to the purchase, so this trusts it; the worst a forged call can do is spend
 * a code, which only stops it being offered again.
 */
const spendPromo = async (ddb, table, r, install, nowMs, peek) => {
  try {
    await ddb.send(new UpdateCommand({
      TableName: table,
      Key: { PK, SK: r.code },
      ConditionExpression: 'attribute_exists(PK) AND #kind = :promo AND (attribute_not_exists(#n) OR #n = :zero)',
      UpdateExpression: 'SET #n = :one, #at = :now, #platform = :platform, #version = :version',
      ExpressionAttributeNames: {
        '#n': 'redeemed', '#at': 'redeemedAt', '#platform': 'redeemedPlatform', '#version': 'redeemedVersion',
        '#kind': 'kind',
      },
      ExpressionAttributeValues: {
        ':zero': 0,
        ':one': 1,
        ':promo': 'promo',
        ':now': new Date(nowMs).toISOString(),
        ':platform': install.platform || 'U',
        ':version': install.version || null,
      },
    }));
    return { status: 'ok', offer: 'promo' };
  } catch (err) {
    if (!isMissing(err)) throw err;
    const now = await peek();
    // A days (or paid) code cannot be spent this way, and says so as "no such code".
    if (now.status === 'ok' && !now.offer) return { status: 'missing' };
    return now.status === 'ok' ? { status: 'used' } : strip(now);
  }
};

/**
 * Create a code (dashboard only). `payload.code` is optional: left empty, one
 * is generated. Never overwrites: a code that exists is refused, since
 * replacing it would silently change what an already-issued code is worth.
 */
const createCode = async (ddb, table, payload = {}, nowMs = Date.now()) => {
  const kind = payload.kind === undefined ? 'days' : payload.kind;
  if (!KINDS.includes(kind)) return { ok: false, error: 'Unknown kind of code.' };
  const days = kind === 'promo' ? 0 : normDays(payload.days);
  if (kind === 'days' && !days) return { ok: false, error: `Days must be a whole number from 1 to ${DAYS_MAX}.` };
  const wanted = typeof payload.code === 'string' ? payload.code.trim() : '';
  let fixed = null;
  if (wanted) {
    fixed = normCode(wanted);
    if (!fixed) {
      return { ok: false, error: `A code is ${CODE_MIN} to ${CODE_MAX} letters and numbers.` };
    }
  }
  const note = typeof payload.note === 'string' ? payload.note.trim().slice(0, NOTE_MAX) : '';

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const code = fixed || generateCode();
    // A website discount code (lambdas/pay/discounts.js, `PK DISCOUNT`) may
    // not share a string with an access code: one code, one meaning.
    // eslint-disable-next-line no-await-in-loop
    const other = await ddb.send(new GetCommand({ TableName: table, Key: { PK: 'DISCOUNT', SK: code } }));
    if (other.Item && other.Item.PK === 'DISCOUNT') {
      if (fixed) return { ok: false, error: 'That code already exists.' };
      continue; // eslint-disable-line no-continue
    }
    const row = {
      PK, SK: code, entityType: 'CODE', code, kind, days, note,
      createdAt: new Date(nowMs).toISOString(), redeemed: 0,
    };
    try {
      // eslint-disable-next-line no-await-in-loop
      await ddb.send(new PutCommand({
        TableName: table, Item: row, ConditionExpression: 'attribute_not_exists(PK)',
      }));
      return { ok: true, code: publicRow(row) };
    } catch (err) {
      if (!isMissing(err)) throw err;
      if (fixed) return { ok: false, error: 'That code already exists.' };
    }
  }
  return { ok: false, error: 'Could not generate a code. Try again.' };
};

/**
 * Create the code a Stripe payment bought. Called by fulfilment ONLY, with
 * the code it already claimed for the session (so a retry lands on the same
 * code), never through the dashboard. Answers `created`, `exists` (this
 * session's row is already there: a retry) or `taken` (a different row holds
 * that code, so the caller must pick another).
 */
const createPaidCode = async (ddb, table, p, nowMs = Date.now()) => {
  const code = normCode(p.code);
  const days = normDays(p.days);
  if (!code || !days) throw new Error('createPaidCode: bad code or days');
  const row = {
    PK, SK: code, entityType: 'CODE', code, kind: 'paid', days,
    note: `Stripe ${p.plan}`,
    createdAt: new Date(nowMs).toISOString(),
    redeemed: 0,
    maxUses: PAID_MAX_USES,
    uses: 0,
    redemptions: [],
    plan: p.plan,
    email: p.email || null,
    amountCents: Number(p.amountCents) || 0,
    currency: p.currency || 'usd',
    stripeSession: p.stripeSession,
    source: 'stripe',
    ...(p.discount ? { discount: p.discount, percentOff: Number(p.percentOff) || 0 } : {}),
  };
  try {
    await ddb.send(new PutCommand({
      TableName: table, Item: row, ConditionExpression: 'attribute_not_exists(PK)',
    }));
    return { status: 'created', row };
  } catch (err) {
    if (!isMissing(err)) throw err;
    const got = await ddb.send(new GetCommand({ TableName: table, Key: { PK, SK: code } }));
    return got.Item?.stripeSession === p.stripeSession
      ? { status: 'exists', row: got.Item }
      : { status: 'taken' };
  }
};

const publicRow = (item, nowMs = Date.now()) => {
  const row = {
    code: item.code || item.SK,
    kind: kindOf(item),
    days: Number(item.days) || 0,
    note: item.note || '',
    createdAt: item.createdAt || null,
    used: isUsed(item, nowMs),
    redeemedAt: item.redeemedAt || null,
    redeemedPlatform: item.redeemedPlatform || null,
    redeemedVersion: item.redeemedVersion || null,
  };
  if (row.kind !== 'paid') return row;
  return {
    ...row,
    source: item.source || 'stripe',
    email: item.email || null,
    plan: item.plan || null,
    amountCents: Number(item.amountCents) || 0,
    uses: Number(item.uses) || 0,
    maxUses: maxUsesOf(item),
    activatedAt: item.activatedAt || null,
    expiresAt: item.expiresAt || null,
    redemptions: Array.isArray(item.redemptions) ? item.redemptions : [],
    // Bought with a /pro/ discount code (lambdas/pay/discounts.js).
    ...(item.discount ? { discount: item.discount, percentOff: Number(item.percentOff) || 0 } : {}),
  };
};

/** Every code, newest first. */
const listCodes = async (ddb, table, nowMs = Date.now()) => {
  const rows = [];
  let ExclusiveStartKey;
  do {
    // eslint-disable-next-line no-await-in-loop
    const res = await ddb.send(new QueryCommand({
      TableName: table,
      KeyConditionExpression: 'PK = :pk',
      ExpressionAttributeValues: { ':pk': PK },
      ExclusiveStartKey,
    }));
    (res.Items || []).forEach((item) => rows.push(publicRow(item, nowMs)));
    ExclusiveStartKey = res.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  rows.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return { rows, foreverDays: DAYS_MAX };
};

module.exports = {
  readRedeem, redeemCode, createCode, createPaidCode, listCodes, publicRow, normCode, normDays, generateCode,
  remainingDays, CODE_MIN, CODE_MAX, DAYS_MAX, NOTE_MAX, GEN_ALPHABET, GEN_LENGTH, PAID_MAX_USES, DAY_MS,
};
