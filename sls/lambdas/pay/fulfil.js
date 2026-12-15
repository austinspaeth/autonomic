/**
 * Turn one PAID Checkout Session into exactly one code and at most one email.
 *
 * Both the webhook and the success page's poll (`GET /pay/code`, when it gets
 * there first) call this, and Stripe redelivers webhooks, so it must be safe
 * to run any number of times, concurrently:
 *
 *   1. CLAIM. A conditional put of `PK PAYSESSION, SK <session id>` carrying a
 *      freshly generated code. One request wins; every other one reads the
 *      winner's row and carries on with THAT code.
 *   2. CODE ROW. `createPaidCode` with the claimed code. Running it again is a
 *      no-op ("exists"), which is what lets a run that died between 1 and 2 be
 *      finished by the next one. On the rare collision with an unrelated code
 *      ("taken") a new code is swapped into the session row, conditionally.
 *      Then the session row is marked `ready`, the fast path for the poll.
 *   DISCOUNT. A session that carried a discount code (./discounts.js) counts
 *      one use of it, ONCE: only the run that won the claim in step 1 counts,
 *      best effort, since the buyer has paid whether or not the count lands.
 *   3. EMAIL. Claimed with one conditional write (`emailClaimedAt`) so it is
 *      sent at most once, then stamped `emailedAt`. A failed send is logged and
 *      not retried: the success page already shows the code, and the owner can
 *      resend by hand from the dashboard's row.
 */
const { GetCommand, PutCommand, UpdateCommand } = require('@aws-sdk/lib-dynamodb');
const { createPaidCode, generateCode } = require('../ping/codes');
const { planOf, PRODUCT_TAG, CURRENCY, normDiscount } = require('./plans');
const { countDiscountUse } = require('./discounts');

const SESSION_PK = 'PAYSESSION';

const isCondFail = (err) => err?.name === 'ConditionalCheckFailedException';

/** What a session must be before it is worth a code: ours, a known plan, paid. */
const sessionVerdict = (session) => {
  if (!session || typeof session !== 'object') return 'missing';
  if (session.metadata?.product !== PRODUCT_TAG) return 'missing';
  if (!planOf(session.metadata?.plan)) return 'missing';
  if (session.payment_status !== 'paid') return 'pending';
  return 'paid';
};

const emailOf = (session) => session.customer_details?.email || session.customer_email || null;

/** The poll's answer, from a session row. */
const answerOf = (row) => ({
  code: row.code,
  plan: row.plan,
  days: row.days,
  email: row.email || null,
  amountCents: row.amountCents,
});

/**
 * @param deps { ddb, table, fromEmail, sendEmail({from,to,code,plan}), genCode?, log? }
 * @param session a Stripe Checkout Session (verified paid by the caller or here)
 * @returns { code, plan, days, email, amountCents, emailed: 'sent'|'skipped'|'already'|'failed' }
 */
const fulfil = async (deps, session, nowMs = Date.now()) => {
  const { ddb, table } = deps;
  const gen = deps.genCode || generateCode;
  const log = deps.log || console;
  if (sessionVerdict(session) !== 'paid') throw new Error('fulfil: session is not a paid Pro code purchase');
  const p = planOf(session.metadata.plan);
  const key = { PK: SESSION_PK, SK: session.id };
  const nowIso = new Date(nowMs).toISOString();

  const discount = normDiscount(session.metadata?.discount);
  const percentOff = Number(session.metadata?.percentOff) || 0;

  // 1. Claim.
  let won = false;
  let row = {
    ...key,
    entityType: 'PAYSESSION',
    code: gen(),
    plan: p.plan,
    days: p.days,
    email: emailOf(session),
    amountCents: Number(session.amount_total) || p.amountCents,
    currency: session.currency || CURRENCY,
    createdAt: nowIso,
    ...(discount ? { discount, percentOff } : {}),
  };
  try {
    await ddb.send(new PutCommand({ TableName: table, Item: row, ConditionExpression: 'attribute_not_exists(PK)' }));
    won = true;
  } catch (err) {
    if (!isCondFail(err)) throw err;
    const got = await ddb.send(new GetCommand({ TableName: table, Key: key }));
    if (!got.Item) throw new Error('fulfil: session claimed but unreadable');
    row = got.Item;
  }

  // 2. The code row, finishing a run that died here if there was one.
  if (!row.ready) {
    for (let attempt = 0; ; attempt += 1) {
      if (attempt >= 5) throw new Error('fulfil: could not place a code');
      // eslint-disable-next-line no-await-in-loop
      const made = await createPaidCode(ddb, table, {
        code: row.code,
        days: row.days,
        plan: row.plan,
        email: row.email,
        amountCents: row.amountCents,
        currency: row.currency,
        stripeSession: session.id,
        discount: row.discount,
        percentOff: row.percentOff,
      }, nowMs);
      if (made.status !== 'taken') break;
      // Another code already holds this string. Swap in a new one, only if
      // nobody else has swapped first; either way, re-read and go again.
      const next = gen();
      try {
        // eslint-disable-next-line no-await-in-loop
        await ddb.send(new UpdateCommand({
          TableName: table,
          Key: key,
          ConditionExpression: '#code = :old',
          UpdateExpression: 'SET #code = :new',
          ExpressionAttributeNames: { '#code': 'code' },
          ExpressionAttributeValues: { ':old': row.code, ':new': next },
        }));
        row = { ...row, code: next };
      } catch (err) {
        if (!isCondFail(err)) throw err;
        // eslint-disable-next-line no-await-in-loop
        row = (await ddb.send(new GetCommand({ TableName: table, Key: key }))).Item;
      }
    }
    await ddb.send(new UpdateCommand({
      TableName: table,
      Key: key,
      UpdateExpression: 'SET #ready = :t',
      ExpressionAttributeNames: { '#ready': 'ready' },
      ExpressionAttributeValues: { ':t': true },
    }));
    row = { ...row, ready: true };
  }

  if (won && discount) {
    try {
      await countDiscountUse(ddb, table, discount, nowMs);
    } catch (err) {
      log.error?.(`pay: counting discount for ${session.id} failed:`, err?.name || err?.message || err);
    }
  }

  // 3. The email, once.
  let emailed;
  if (!deps.fromEmail) {
    emailed = 'skipped';
    log.log?.(`pay: CODE_FROM_EMAIL unset, no email sent for ${session.id}`);
  } else if (!row.email) {
    emailed = 'skipped';
    log.log?.(`pay: no buyer email on ${session.id}`);
  } else {
    let claimed = false;
    try {
      await ddb.send(new UpdateCommand({
        TableName: table,
        Key: key,
        ConditionExpression: 'attribute_not_exists(#claim)',
        UpdateExpression: 'SET #claim = :now',
        ExpressionAttributeNames: { '#claim': 'emailClaimedAt' },
        ExpressionAttributeValues: { ':now': nowIso },
      }));
      claimed = true;
    } catch (err) {
      if (!isCondFail(err)) throw err;
    }
    if (!claimed) {
      emailed = 'already';
    } else {
      try {
        await deps.sendEmail({ from: deps.fromEmail, to: row.email, code: row.code, plan: row.plan });
        emailed = 'sent';
        await ddb.send(new UpdateCommand({
          TableName: table,
          Key: key,
          UpdateExpression: 'SET #at = :now',
          ExpressionAttributeNames: { '#at': 'emailedAt' },
          ExpressionAttributeValues: { ':now': new Date().toISOString() },
        }));
      } catch (err) {
        if (emailed !== 'sent') emailed = 'failed';
        log.error?.(`pay: code email for ${session.id} failed:`, err?.name || err?.message || err);
      }
    }
  }

  return { ...answerOf(row), emailed };
};

/** The session's row if it has been fulfilled far enough to answer from. */
const readFulfilled = async (ddb, table, sessionId) => {
  const got = await ddb.send(new GetCommand({ TableName: table, Key: { PK: SESSION_PK, SK: sessionId } }));
  return got.Item && got.Item.ready && got.Item.code ? answerOf(got.Item) : null;
};

module.exports = { fulfil, readFulfilled, sessionVerdict, SESSION_PK };
