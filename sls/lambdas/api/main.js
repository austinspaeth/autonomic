/**
 * Autonomic master dashboard API.
 *
 * One POST endpoint, action-dispatched, behind the HTTP API's Cognito JWT
 * authorizer. The authorizer proves the caller holds a valid token from the
 * DiscoveryMark user pool — which every DiscoveryMark customer also holds — so
 * the email allowlist below is the actual access control. Never remove it.
 *
 * Actions:
 *   LOAD           -> { entries, events, ads, costs, sales, churn, links, settings, ui }
 *   SYNC           { upserts, deletes, settings, ui } -> applies a client diff
 *   LINKS_REPUBLISH-> rewrites every stored campaign page into the site bucket
 *   REPLACE_ALL    { entries, sales, churn, settings } -> wipes and rewrites all three
 *   PINGS          { since } -> the mobile app's cohort-ping counters
 *   GIVEAWAY       {} -> every giveaway sign-up (email, entries, install)
 *   HEARD_FROM     {} -> every typed "Other" answer to how they heard of us
 *   REVIEW_NOTES   {} -> every note left on the review card instead of a review
 *   CANCELS        {} -> cancellation survey words + device reports
 *   CODES          {} -> every access code and whether it has been used
 *   CODE_CREATE    { kind?, days, code?, note? } -> a new access code (never edited or deleted); kind "promo" sells the $24.99 year;
 *                  kind "discount" { percentOff, maxUses?, validDays?, code?, note? } is a % off at autonomic.care/pro
 *   STORE_VERSIONS { force } -> what is live in the App Store and on Play
 *   PUSH_KEY       -> { configured, publicKey } for background alerts
 *   PUSH_SUBSCRIBE { subscription, ua } -> registers this device
 *   PUSH_UNSUBSCRIBE { endpoint } -> forgets it
 *   PUSH_TEST      -> sends one now, through the real encrypted path
 *   PUSH_EXPO_REGISTER { token, device } -> the phone dashboard's Expo push token
 *   PUSH_EXPO_UNREGISTER { token } -> forgets it
 *   PUSH_EXPO_TEST -> sends one to every registered phone now
 *
 * One action here has a side effect outside DynamoDB: SYNC publishes campaign
 * download pages into the site bucket. See lambdas/api/links.js for why the
 * page is a written object rather than a runtime lookup.
 */
const zlib = require('node:zlib');
const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const {
  DynamoDBDocumentClient,
  QueryCommand,
  BatchWriteCommand,
  PutCommand,
  DeleteCommand,
} = require('@aws-sdk/lib-dynamodb');

/* One implementation of the ping read, shared with the public keyed route. */
const { report: pingReport } = require('../ping/main');
const { readGiveaways } = require('../ping/giveaway');
const { readHeardFroms } = require('../ping/heardFrom');
const { readReviewNotes } = require('../ping/reviewNote');
const { readCancels } = require('../ping/cancel');
const { listCodes, createCode } = require('../ping/codes');
const { listDiscounts, createDiscount } = require('../pay/discounts');
/* The push half: registering a device here, sending to it from the hourly
   schedule. Both halves share one definition of a subscription's key so the
   job can find what this handler wrote. */
const {
  configured: pushConfigured,
  publicKey: pushPublicKey,
  subId,
  pushPk,
  listSubscriptions,
  sendToAll,
} = require('../push/main');
/* Reading the two stores. Its own file because the Play half is a scrape and
   wants explaining at length. */
const { storeVersions } = require('./storeVersions');
const expoPush = require('../push/expo');
/* Campaign download links — `/download/<slug>`. Its own file because the S3
   publish, and the reasons for it, want explaining at length. */
const {
  cleanLink,
  applyLinkWrites,
  publishLink,
  invalidate: invalidateLinks,
  configured: linksConfigured,
} = require('./links');

const TABLE = process.env.DYNAMO_TABLE_NAME;
const ALLOWED = String(process.env.ALLOWED_EMAILS || '')
  .split(',')
  .map((e) => e.trim().toLowerCase())
  .filter(Boolean);

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});

/* DynamoDB caps a BatchWriteItem at 25 requests. */
const BATCH_SIZE = 25;

const DEFAULT_SETTINGS = { trialDays: 7, wallDays: 14, currency: '$', storeCutPct: 15 };

/* The numeric columns a dashboard entry carries. Anything else the client
   sends is dropped — the table is not a scratch pad. */
const ENTRY_NUMBERS = ['downloads', 'impressions', 'pageViews', 'updates', 'sales', 'revenue'];

const PLATFORMS = ['ios', 'android'];

const json = (statusCode, body) => ({
  statusCode,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

/* Responses past this size are gzipped when the caller accepts it. The usage
   report is extremely repetitive JSON (the same keys and letters on every
   row), so it compresses by an order of magnitude; small responses are not
   worth the CPU. HTTP API passes a base64 body through as binary. */
const GZIP_MIN = 8 * 1024;
const maybeGzip = (event, res) => {
  const accept = String(event?.headers?.['accept-encoding'] || event?.headers?.['Accept-Encoding'] || '');
  if (!/\bgzip\b/i.test(accept) || !res.body || res.body.length < GZIP_MIN) return res;
  return {
    ...res,
    headers: { ...res.headers, 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' },
    body: zlib.gzipSync(res.body).toString('base64'),
    isBase64Encoded: true,
  };
};

const chunk = (arr, size) => {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
};

/* ------------------------------------------------------------------ keys */

const pkFor = (email) => `DASH#${email}`;
const entrySk = (date, platform) => `ENTRY#${date}#${platform}`;

/* ------------------------------------------------------------ validation */

const isIsoDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);

/**
 * Coerce a client entry into the stored shape, or return null if it can't be
 * keyed. Numbers are clamped to finite values so a NaN from the client can't
 * poison every chart that reads the day back.
 */
const cleanEntry = (raw) => {
  if (!raw || typeof raw !== 'object') return null;
  const date = raw.date;
  if (!isIsoDate(date)) return null;
  const platform = PLATFORMS.includes(raw.platform) ? raw.platform : 'ios';

  const entry = { date, platform };
  ENTRY_NUMBERS.forEach((k) => {
    const n = Number(raw[k]);
    if (raw[k] !== undefined && raw[k] !== null && raw[k] !== '' && Number.isFinite(n)) {
      entry[k] = n;
    }
  });
  if (typeof raw.notes === 'string' && raw.notes.length) entry.notes = raw.notes.slice(0, 2000);
  return entry;
};

/* A recorded event — a release, a campaign, a store change. These are the
   annotations every calendar chart draws, so they live with the dashboard's own
   data (one partition per user, synced like entries) rather than anywhere near
   the anonymous ping counters. */
const EVENT_CATEGORIES = ['RELEASE', 'MARKETING', 'STORE', 'EXTERNAL'];

const cleanEvent = (raw) => {
  if (!raw || typeof raw !== 'object') return null;
  if (!isIsoDate(raw.date)) return null;
  const id = String(raw.id || '').slice(0, 64);
  if (!id) return null;
  const out = {
    id,
    date: raw.date,
    category: EVENT_CATEGORIES.includes(raw.category) ? raw.category : 'EXTERNAL',
    title: String(raw.title || '').slice(0, 200),
  };
  if (raw.time && /^\d{2}:\d{2}$/.test(raw.time)) out.time = raw.time;
  if (raw.type) out.type = String(raw.type).slice(0, 80);
  if (raw.note) out.note = String(raw.note).slice(0, 2000);
  if (raw.url) out.url = String(raw.url).slice(0, 500);
  const amount = Number(raw.amount);
  if (raw.amount !== undefined && raw.amount !== null && raw.amount !== '' && Number.isFinite(amount)) {
    out.amount = amount;
  }
  return out.title ? out : null;
};

/* An advertising campaign, and a dated cost that may or may not belong to one.
   Same partition and the same diff-driven sync as entries and events: the money
   the dashboard spends is dashboard data, not app data, and nothing here ever
   goes near the anonymous ping counters. */

/* An AD SPOT: one thing bought once, carrying its own price. It used to be a
   campaign whose money lived in a pile of daily ADS cost rows; the dashboard
   collapses those into spots on first load and pushes the result here, so this
   accepts both shapes — `channel` and the old iOS/Android `platform` are read
   through unchanged rather than dropped, or a browser that has not run the
   migration yet would have its unmigrated campaigns stripped on the way past.
   `amount` is optional for exactly the same reason: a pre-migration campaign
   has none. Counts are what the platform reported, not what the store did. */
const AD_NUMBERS = ['amount', 'impressions', 'clicks', 'installs'];

const cleanAd = (raw) => {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || '').slice(0, 64);
  const name = String(raw.name || '').slice(0, 120);
  if (!id || !name || !isIsoDate(raw.start)) return null;
  const out = { id, name, start: raw.start };
  if (raw.platform) out.platform = String(raw.platform).slice(0, 80);
  if (raw.channel) out.channel = String(raw.channel).slice(0, 80);
  if (isIsoDate(raw.end)) out.end = raw.end;
  if (raw.url) out.url = String(raw.url).slice(0, 500);
  if (raw.note) out.note = String(raw.note).slice(0, 2000);
  AD_NUMBERS.forEach((k) => {
    const n = Number(raw[k]);
    if (raw[k] !== undefined && raw[k] !== null && raw[k] !== '' && Number.isFinite(n)) out[k] = n;
  });
  return out;
};

/* A single PURCHASE. Sales used to be two numeric columns on a store entry, a
   count and an amount summed per day; they are a collection of their own now
   because the two things the dashboard needs to know about a sale — the plan's
   term and the buyer's install date — are properties of the purchase and are
   averaged away by a daily total. `plan: 'unknown'` is what the migrated daily
   columns become, and it is a real value rather than a missing one: those rows
   are money of an unknown term and must never be counted into MRR. */
const SALE_PLANS = ['monthly', 'annual', 'lifetime', 'unknown'];

const cleanSale = (raw) => {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || '').slice(0, 64);
  if (!id || !isIsoDate(raw.date)) return null;
  const price = Number(raw.price);
  if (!Number.isFinite(price)) return null;
  const qty = Number(raw.qty);
  const out = {
    id,
    date: raw.date,
    platform: PLATFORMS.includes(raw.platform) ? raw.platform : 'ios',
    plan: SALE_PLANS.includes(raw.plan) ? raw.plan : 'unknown',
    price,
    qty: Number.isFinite(qty) && qty >= 1 ? Math.round(qty) : 1,
  };
  // An install date only makes sense on a single purchase, and only if it is
  // not after the purchase itself. A qty>1 row is an aggregate of buyers who do
  // not share one, so it never carries a cohort — see sales.js rule FOUR.
  if (out.qty === 1 && isIsoDate(raw.cohort) && raw.cohort <= out.date) out.cohort = raw.cohort;
  if (isIsoDate(raw.cancelled) && raw.cancelled >= out.date) out.cancelled = raw.cancelled;
  // A winback only means anything on a cancelled row, and only after it: it
  // undoes the cancellation FORWARD (sales.js rule FIVE), so the period that
  // lost the money keeps reporting the loss.
  if (out.cancelled && isIsoDate(raw.winback) && raw.winback >= out.cancelled) out.winback = raw.winback;
  if (raw.refunded) out.refunded = true;
  if (raw.note) out.note = String(raw.note).slice(0, 2000);
  // The subscribe ping this purchase was recorded from, as `<arrival day>|<key>`
  // (the Pings tab's own row identity), so that row can say it is recorded.
  // Checked rather than cleaned: anything else is not a ping reference.
  if (typeof raw.ping === 'string' && PING_REF.test(raw.ping)) out.ping = raw.ping;
  return out;
};

/** `2026-09-26|092326IP-T`: an arrival day, then a stored cohort key. */
const PING_REF = /^\d{4}-\d{2}-\d{2}\|[0-9A-Z]{6,8}(-[A-Z])?$/;

/* One UNATTACHED churn event: revenue that stopped, with no purchase row
   behind it. A store report says how many subscriptions ended and roughly what
   they were worth and never says WHICH ones, so `cancelled` on a sale has
   nothing to attach to — this is where that fact lives instead. `mrr` is the
   monthly rate that stopped and is the only required field; `units`, `plan` and
   `platform` are absent rather than defaulted when they are unknown, because a
   dollar figure off a bank statement is not a claim about a headcount, a term
   or a store. */
const cleanChurn = (raw) => {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || '').slice(0, 64);
  if (!id || !isIsoDate(raw.date)) return null;
  const mrr = Number(raw.mrr);
  if (!Number.isFinite(mrr)) return null;
  const out = { id, date: raw.date, mrr: Math.max(0, mrr) };
  if (PLATFORMS.includes(raw.platform)) out.platform = raw.platform;
  out.plan = raw.plan === 'monthly' || raw.plan === 'annual' ? raw.plan : 'unknown';
  const units = Number(raw.units);
  if (Number.isFinite(units) && units > 0) out.units = Math.round(units);
  // Won back on or after the day it was lost: it stops subtracting from the
  // book there and the loss stays recorded on `date` (rule FIVE).
  if (isIsoDate(raw.winback) && raw.winback >= out.date) out.winback = raw.winback;
  if (raw.note) out.note = String(raw.note).slice(0, 2000);
  return out;
};

const COST_CATEGORIES = ['ADS', 'CREATIVE', 'INFRA', 'TOOLS', 'FEES', 'SERVICES', 'HARDWARE', 'OTHER'];
const RECURRENCES = ['weekly', 'monthly', 'quarterly', 'yearly'];
const COST_NUMBERS = ['impressions', 'clicks', 'installs'];

const cleanCost = (raw) => {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || '').slice(0, 64);
  if (!id || !isIsoDate(raw.date)) return null;
  const amount = Number(raw.amount);
  // A cost with no readable amount is not a cost. Dropping it is better than
  // storing a NaN that every chart downstream has to defend against.
  if (!Number.isFinite(amount)) return null;

  const out = {
    id,
    date: raw.date,
    amount,
    category: COST_CATEGORIES.includes(raw.category) ? raw.category : 'OTHER',
  };
  if (raw.label) out.label = String(raw.label).slice(0, 200);
  if (raw.note) out.note = String(raw.note).slice(0, 2000);
  if (raw.adId) out.adId = String(raw.adId).slice(0, 64);
  /* A one-off build cost — R&D, hardware bought once, a contractor who built a
     feature — as opposed to what the app costs to keep running. Orthogonal to
     the category on purpose: a build arrives as HARDWARE, as SERVICES, as a
     one-off TOOLS licence, so a category could not hold it. Stored only when
     true, so a row that is not one is byte-identical to what older builds
     wrote and the client's diff does not re-push every cost it has. */
  if (raw.capex) out.capex = true;
  if (RECURRENCES.includes(raw.recurrence)) out.recurrence = raw.recurrence;
  if (out.recurrence && isIsoDate(raw.until)) out.until = raw.until;
  COST_NUMBERS.forEach((k) => {
    const n = Number(raw[k]);
    if (raw[k] !== undefined && raw[k] !== null && raw[k] !== '' && Number.isFinite(n)) out[k] = n;
  });
  return out;
};

const cleanSettings = (raw) => {
  if (!raw || typeof raw !== 'object') return null;
  const trialDays = Number(raw.trialDays);
  const wallDays = Number(raw.wallDays);
  const storeCutPct = Number(raw.storeCutPct);
  return {
    trialDays: Number.isFinite(trialDays) && trialDays > 0 ? Math.round(trialDays) : DEFAULT_SETTINGS.trialDays,
    wallDays: Number.isFinite(wallDays) && wallDays > 0 ? Math.round(wallDays) : DEFAULT_SETTINGS.wallDays,
    currency: typeof raw.currency === 'string' && raw.currency.length <= 4 ? raw.currency : DEFAULT_SETTINGS.currency,
    storeCutPct: Number.isFinite(storeCutPct) && storeCutPct >= 0 && storeCutPct <= 100
      ? storeCutPct : DEFAULT_SETTINGS.storeCutPct,
  };
};

/* --------------------------------------------------------------- storage */

/** Every item under one partition — the whole dashboard for one user. */
const readAll = async (pk) => {
  const items = [];
  let ExclusiveStartKey;
  do {
    // eslint-disable-next-line no-await-in-loop
    const res = await ddb.send(new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: 'PK = :pk',
      ExpressionAttributeValues: { ':pk': pk },
      ExclusiveStartKey,
    }));
    items.push(...(res.Items || []));
    ExclusiveStartKey = res.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return items;
};

const writeBatches = async (requests) => {
  for (const group of chunk(requests, BATCH_SIZE)) {
    let unprocessed = { [TABLE]: group };
    // BatchWriteItem can partially succeed under throttling; retry what it
    // hands back rather than silently dropping writes.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      // eslint-disable-next-line no-await-in-loop
      const res = await ddb.send(new BatchWriteCommand({ RequestItems: unprocessed }));
      const left = res.UnprocessedItems && res.UnprocessedItems[TABLE];
      if (!left || left.length === 0) { unprocessed = null; break; }
      unprocessed = { [TABLE]: left };
      // eslint-disable-next-line no-await-in-loop
      await new Promise((r) => setTimeout(r, 100 * 2 ** attempt));
    }
    if (unprocessed) throw new Error('DynamoDB did not accept every write after retries.');
  }
};

/* --------------------------------------------------------------- actions */

const load = async (pk) => {
  const items = await readAll(pk);
  const entries = [];
  const events = [];
  const ads = [];
  const costs = [];
  const sales = [];
  const churn = [];
  const links = [];
  let settings = { ...DEFAULT_SETTINGS };
  let ui = null;

  items.forEach((item) => {
    if (item.SK === 'SETTINGS') {
      settings = { ...settings, ...(item.settings || {}) };
    } else if (item.SK === 'UI') {
      ui = item.ui || null;
    } else if (typeof item.SK === 'string' && item.SK.startsWith('ENTRY#')) {
      const entry = cleanEntry(item.entry || item);
      if (entry) entries.push(entry);
    } else if (typeof item.SK === 'string' && item.SK.startsWith('EVENT#')) {
      const event = cleanEvent(item.event || item);
      if (event) events.push(event);
    } else if (typeof item.SK === 'string' && item.SK.startsWith('AD#')) {
      const ad = cleanAd(item.ad || item);
      if (ad) ads.push(ad);
    } else if (typeof item.SK === 'string' && item.SK.startsWith('COST#')) {
      const cost = cleanCost(item.cost || item);
      if (cost) costs.push(cost);
    } else if (typeof item.SK === 'string' && item.SK.startsWith('SALE#')) {
      const sale = cleanSale(item.sale || item);
      if (sale) sales.push(sale);
    } else if (typeof item.SK === 'string' && item.SK.startsWith('CHURN#')) {
      const c = cleanChurn(item.churn || item);
      if (c) churn.push(c);
    } else if (typeof item.SK === 'string' && item.SK.startsWith('LINK#')) {
      const link = cleanLink(item.link || item);
      if (link) links.push(link);
    }
  });

  events.sort((a, b) => (a.date === b.date ? a.id.localeCompare(b.id) : a.date.localeCompare(b.date)));
  // Newest first for both: the dashboard lists them that way, and sorting here
  // means a fresh load and a locally-edited list are in the same order.
  ads.sort((a, b) => (a.start === b.start ? a.id.localeCompare(b.id) : b.start.localeCompare(a.start)));
  costs.sort((a, b) => (a.date === b.date ? a.id.localeCompare(b.id) : b.date.localeCompare(a.date)));
  // Sales ascend, unlike ads and costs: the ledger is a history read forwards
  // and every series built from it walks it in order.
  sales.sort((a, b) => (a.date === b.date ? a.id.localeCompare(b.id) : a.date.localeCompare(b.date)));
  // Churn ascends with the sales it describes, for the same reason.
  churn.sort((a, b) => (a.date === b.date ? a.id.localeCompare(b.id) : a.date.localeCompare(b.date)));

  entries.sort((a, b) => (a.date === b.date
    ? a.platform.localeCompare(b.platform)
    : a.date.localeCompare(b.date)));

  /* Alphabetical by slug — the campaign list is read as a directory of links,
     and a creation order nobody can see is not an order. */
  links.sort((a, b) => a.slug.localeCompare(b.slug));

  return { entries, events, ads, costs, sales, churn, links, settings, ui };
};

const sync = async (pk, payload) => {
  const now = new Date().toISOString();
  const requests = [];

  const upserts = Array.isArray(payload.upserts) ? payload.upserts : [];
  upserts.forEach((raw) => {
    const entry = cleanEntry(raw);
    if (!entry) return;
    requests.push({
      PutRequest: {
        Item: {
          PK: pk,
          SK: entrySk(entry.date, entry.platform),
          entityType: 'DASH_ENTRY',
          entry,
          updatedAt: now,
        },
      },
    });
  });

  const eventUpserts = Array.isArray(payload.eventUpserts) ? payload.eventUpserts : [];
  eventUpserts.forEach((raw) => {
    const event = cleanEvent(raw);
    if (!event) return;
    requests.push({
      PutRequest: {
        Item: { PK: pk, SK: `EVENT#${event.id}`, entityType: 'DASH_EVENT', event, updatedAt: now },
      },
    });
  });

  const eventDeletes = Array.isArray(payload.eventDeletes) ? payload.eventDeletes : [];
  eventDeletes.forEach((id) => {
    if (typeof id === 'string' && id) requests.push({ DeleteRequest: { Key: { PK: pk, SK: `EVENT#${id}` } } });
  });

  /* Ads and costs, keyed by id under their own SK prefixes. One shape of loop
     for both, because they differ only in prefix, cleaner and entity type. */
  const idKeyed = [
    { prefix: 'AD', entityType: 'DASH_AD', field: 'ad', clean: cleanAd, ups: payload.adUpserts, dels: payload.adDeletes },
    { prefix: 'COST', entityType: 'DASH_COST', field: 'cost', clean: cleanCost, ups: payload.costUpserts, dels: payload.costDeletes },
    { prefix: 'SALE', entityType: 'DASH_SALE', field: 'sale', clean: cleanSale, ups: payload.saleUpserts, dels: payload.saleDeletes },
    { prefix: 'CHURN', entityType: 'DASH_CHURN', field: 'churn', clean: cleanChurn, ups: payload.churnUpserts, dels: payload.churnDeletes },
  ];
  const idKeptCounts = {};
  idKeyed.forEach((kind) => {
    const ups = Array.isArray(kind.ups) ? kind.ups : [];
    ups.forEach((raw) => {
      const item = kind.clean(raw);
      if (!item) return;
      requests.push({
        PutRequest: {
          Item: {
            PK: pk, SK: `${kind.prefix}#${item.id}`, entityType: kind.entityType,
            [kind.field]: item, updatedAt: now,
          },
        },
      });
    });
    const dels = Array.isArray(kind.dels) ? kind.dels : [];
    dels.forEach((id) => {
      if (typeof id === 'string' && id) requests.push({ DeleteRequest: { Key: { PK: pk, SK: `${kind.prefix}#${id}` } } });
    });
    idKeptCounts[kind.prefix] = { upserted: ups.length, deleted: dels.length };
  });

  /* Campaign download links. Keyed by SLUG rather than by a generated id —
     the slug IS the URL, so renaming one is deleting a link and creating
     another, and the loop above (which keys on `item.id`) cannot express that.
     Kept apart for that reason rather than folded in for tidiness. */
  const linkUpserts = (Array.isArray(payload.linkUpserts) ? payload.linkUpserts : [])
    .map(cleanLink)
    .filter(Boolean);
  linkUpserts.forEach((link) => {
    requests.push({
      PutRequest: {
        Item: { PK: pk, SK: `LINK#${link.slug}`, entityType: 'DASH_LINK', link, updatedAt: now },
      },
    });
  });

  const linkDeletes = (Array.isArray(payload.linkDeletes) ? payload.linkDeletes : [])
    .map((slug) => String(slug || '').trim().toLowerCase())
    .filter(Boolean);
  linkDeletes.forEach((slug) => {
    requests.push({ DeleteRequest: { Key: { PK: pk, SK: `LINK#${slug}` } } });
  });

  const deletes = Array.isArray(payload.deletes) ? payload.deletes : [];
  deletes.forEach((d) => {
    if (!d || !isIsoDate(d.date)) return;
    const platform = PLATFORMS.includes(d.platform) ? d.platform : 'ios';
    requests.push({ DeleteRequest: { Key: { PK: pk, SK: entrySk(d.date, platform) } } });
  });

  // A single key can't be both put and deleted in one BatchWriteItem call.
  // Last write wins, matching what the client just did locally.
  const seen = new Set();
  const deduped = [];
  for (let i = requests.length - 1; i >= 0; i -= 1) {
    const req = requests[i];
    const sk = req.PutRequest ? req.PutRequest.Item.SK : req.DeleteRequest.Key.SK;
    if (seen.has(sk)) continue;
    seen.add(sk);
    deduped.push(req);
  }

  if (deduped.length) await writeBatches(deduped);

  /* The one write that leaves DynamoDB. It runs AFTER the record is stored, so
     a published page always has a row behind it, and it is allowed to throw:
     the dashboard's push retries with backoff and only adopts its snapshot on
     success, so a transient S3 failure re-publishes on the next attempt rather
     than leaving a campaign the dashboard believes is live and is not. */
  let linkWrites = { published: 0, removed: 0, configured: linksConfigured() };
  if (linkUpserts.length || linkDeletes.length) {
    linkWrites = await applyLinkWrites(linkUpserts, linkDeletes);
  }

  const settings = cleanSettings(payload.settings);
  if (settings) {
    await ddb.send(new PutCommand({
      TableName: TABLE,
      Item: { PK: pk, SK: 'SETTINGS', entityType: 'DASH_SETTINGS', settings, updatedAt: now },
    }));
  }

  if (payload.ui && typeof payload.ui === 'object') {
    await ddb.send(new PutCommand({
      TableName: TABLE,
      Item: { PK: pk, SK: 'UI', entityType: 'DASH_UI', ui: payload.ui, updatedAt: now },
    }));
  }

  return {
    upserted: upserts.length, deleted: deletes.length,
    eventsUpserted: eventUpserts.length, eventsDeleted: eventDeletes.length,
    adsUpserted: idKeptCounts.AD.upserted, adsDeleted: idKeptCounts.AD.deleted,
    costsUpserted: idKeptCounts.COST.upserted, costsDeleted: idKeptCounts.COST.deleted,
    salesUpserted: idKeptCounts.SALE.upserted, salesDeleted: idKeptCounts.SALE.deleted,
    churnUpserted: idKeptCounts.CHURN.upserted, churnDeleted: idKeptCounts.CHURN.deleted,
    linksPublished: linkWrites.published, linksRemoved: linkWrites.removed,
    linksConfigured: linkWrites.configured,
  };
};

/**
 * Rewrite every stored campaign page into the site bucket.
 *
 * DynamoDB is the record and the S3 object is a rendering of it, so this is
 * always safe to run: it is the recovery path if an object is lost (a bad
 * deploy, a hand-edited bucket) and the way a change to the page template
 * reaches campaigns that have not been edited since.
 */
const republishLinks = async (pk) => {
  const { links } = await load(pk);
  if (!linksConfigured()) return { published: 0, total: links.length, configured: false };
  for (const link of links) {
    // eslint-disable-next-line no-await-in-loop
    await publishLink(link);
  }
  await invalidateLinks(links.map((l) => l.slug));
  return { published: links.length, total: links.length, configured: true };
};

/**
 * Wipe every entry AND every sale, then write the supplied sets. Backs a
 * JSON-backup restore and the "Delete all data" button.
 *
 * Sales are in here rather than left to the ordinary diff for a timing reason
 * worth remembering: `Sync.replaceAll` adopts its own snapshot as the new
 * baseline and cancels any pending push, so a diff produced moments earlier
 * (the sale deletes, say) is discarded before it ever leaves the browser. A
 * wipe has to be stated outright, which is the same reason entries are here.
 *
 * Ads, costs and events deliberately survive. The money was spent and the
 * releases happened whichever store rows you throw away — the same rule that
 * keeps a deleted campaign's spend on the books.
 */
const replaceAll = async (pk, payload) => {
  const existing = await readAll(pk);

  const incoming = (Array.isArray(payload.entries) ? payload.entries : [])
    .map(cleanEntry)
    .filter(Boolean);
  const incomingSales = (Array.isArray(payload.sales) ? payload.sales : [])
    .map(cleanSale)
    .filter(Boolean);
  /* The churn ledger goes with the sales it describes. Left behind by a wipe it
     would floor an empty book's MRR at zero and report churn against nothing. */
  const incomingChurn = (Array.isArray(payload.churn) ? payload.churn : [])
    .map(cleanChurn)
    .filter(Boolean);

  // Keys we're about to rewrite don't need deleting first.
  const keeping = new Set([
    ...incoming.map((e) => entrySk(e.date, e.platform)),
    ...incomingSales.map((s) => `SALE#${s.id}`),
    ...incomingChurn.map((c) => `CHURN#${c.id}`),
  ]);
  const toDelete = existing
    .filter((i) => typeof i.SK === 'string'
      && (i.SK.startsWith('ENTRY#') || i.SK.startsWith('SALE#') || i.SK.startsWith('CHURN#')))
    .map((i) => i.SK)
    .filter((sk) => !keeping.has(sk));

  if (toDelete.length) {
    await writeBatches(toDelete.map((SK) => ({ DeleteRequest: { Key: { PK: pk, SK } } })));
  }

  return sync(pk, {
    upserts: incoming, saleUpserts: incomingSales, churnUpserts: incomingChurn,
    settings: payload.settings,
  });
};

/* ------------------------------------------------------------ push devices
 *
 * Registering a phone to be told about a sale or a new install while the
 * dashboard is CLOSED. The hourly job that does the telling is
 * `lambdas/push/main.js`, and the long note at the top of that file is where
 * the design lives — in particular why the hour is kept on a schedule here
 * rather than by a timer in the service worker, which is a thing iOS does not
 * have.
 *
 * These live behind the same allowlist as everything else in this handler, so
 * only an account that may READ the numbers may ask to be woken about them.
 * A subscription is stored under the subscriber's own partition (PUSH#<email>)
 * keyed by a hash of its endpoint, so re-subscribing the same device replaces
 * its row rather than adding a second one and buzzing it twice.
 *
 * Nothing here is a secret: the VAPID PUBLIC key is meant to be handed to the
 * browser (it is what `pushManager.subscribe` signs against), and the private
 * half never leaves the Lambda environment.
 */
const pushSubscribe = async (email, payload) => {
  const sub = payload.subscription || {};
  const endpoint = typeof sub.endpoint === 'string' ? sub.endpoint.trim() : '';
  const keys = sub.keys || {};
  const p256dh = typeof keys.p256dh === 'string' ? keys.p256dh : '';
  const auth = typeof keys.auth === 'string' ? keys.auth : '';

  /* All three or none. A row missing a key is a row the sender will throw on
     every hour forever, and the browser never produces a partial one — so this
     is a malformed request, not a state to store. */
  if (!endpoint || !p256dh || !auth) {
    return { ok: false, error: 'That subscription was missing its endpoint or keys.' };
  }
  if (!/^https:\/\//i.test(endpoint)) {
    return { ok: false, error: 'A push endpoint must be https.' };
  }

  await ddb.send(new PutCommand({
    TableName: TABLE,
    Item: {
      PK: pushPk(email),
      SK: `SUB#${subId(endpoint)}`,
      endpoint,
      p256dh,
      auth,
      /* Which device this is, in the only terms the browser offers. Kept so a
         list of three subscriptions is readable when one of them needs
         removing; never used for anything else. */
      ua: String(payload.ua || '').slice(0, 200),
      at: new Date().toISOString(),
    },
  }));

  return { ok: true, id: subId(endpoint) };
};

const pushUnsubscribe = async (email, payload) => {
  const endpoint = typeof payload.endpoint === 'string' ? payload.endpoint.trim() : '';
  if (!endpoint) return { ok: false, error: 'No endpoint given.' };
  await ddb.send(new DeleteCommand({
    TableName: TABLE,
    Key: { PK: pushPk(email), SK: `SUB#${subId(endpoint)}` },
  }));
  return { ok: true };
};

/* The "Send a test" button's server half. It goes all the way through the real
   sender on purpose: the failure this is here to catch is a key that does not
   match the subscription, and only a real encrypted send can tell you that.
 *
 * It takes the CALLER'S OWN endpoint and tests that one subscription. It used
 * to send to every device on the account and report `ok: sent > 0`, which is a
 * different question from the one the button asks — the card beside it says
 * "lock the screen to see it as a banner", a first-person claim about the
 * device you are holding. On a laptop and a phone that is exactly the shape
 * that misleads: the laptop takes the push, `sent` is 1, the card says "Sent",
 * and the phone that never received anything is not mentioned. A test whose
 * green answer can come from a different device is worse than no test.
 *
 * No endpoint (an older page, mid-deploy) falls back to the old behaviour, but
 * says how many it reached rather than claiming a bare success. */
const pushTest = async (email, payload = {}) => {
  if (!(await pushConfigured())) return { ok: false, error: 'No VAPID keys are configured on the server.' };

  const wanted = typeof payload.endpoint === 'string' ? payload.endpoint.trim() : '';
  const all = (await listSubscriptions()).filter((s) => s.email === email);
  const subs = wanted ? all.filter((s) => s.endpoint === wanted) : all;

  if (!subs.length) {
    /* Told apart on purpose: a browser holding a subscription the server never
       stored looks identical from here to one that was never turned on, and
       only the first is a bug worth chasing. */
    return {
      ok: false,
      devices: all.length,
      error: wanted && all.length
        ? 'This device is not in the server’s list, though other devices are. Turn background alerts off and on again here.'
        : 'This device is not registered for background alerts.',
    };
  }

  const result = await sendToAll(subs, {
    title: '\u{1F44B} Autonomic',
    body: 'Background alerts are working.',
    tag: 'autonomic-test',
    url: '/master/',
  });

  /* A rejection is reported with its CODE. The counters say a send failed;
     only the code says what to do about it, and a card that makes its reader
     open CloudWatch to find out is not a diagnostic. */
  if (!result.sent && result.dropped) {
    return {
      ...result,
      ok: false,
      targeted: !!wanted,
      devices: all.length,
      error: 'The push service says this device is gone, so its registration has been removed. Turn background alerts on again here.',
    };
  }
  if (!result.sent && result.failed) {
    const code = result.statuses[0];
    return {
      ...result,
      ok: false,
      targeted: !!wanted,
      devices: all.length,
      error: code === 403
        ? 'The push service rejected the signature (403). This device subscribed against a different keypair than the server now holds — turn background alerts off and on again here.'
        : `The push service rejected it (${code}).`,
    };
  }

  return { ok: result.sent > 0, targeted: !!wanted, devices: all.length, ...result };
};

/* --------------------------------------------------------------- handler */

const handler = async (event) => {
  const claims = event?.requestContext?.authorizer?.jwt?.claims || {};
  const email = String(claims.email || '').toLowerCase().trim();

  // The gate. A DiscoveryMark customer's token authenticates fine against this
  // pool; only the allowlist stops them reading Autonomic's numbers.
  if (!email || !ALLOWED.includes(email)) {
    console.warn('Rejected master dashboard request for', email || '(no email claim)');
    return json(403, { error: 'Not authorized for this dashboard.' });
  }

  let body;
  try {
    body = event.body ? JSON.parse(event.body) : {};
  } catch (err) {
    return json(400, { error: 'Body was not valid JSON.' });
  }

  const action = body.action;
  const payload = body.payload || {};
  const pk = pkFor(email);

  try {
    switch (action) {
      case 'LOAD':
        return maybeGzip(event, json(200, await load(pk)));
      case 'SYNC':
        return json(200, await sync(pk, payload));
      case 'REPLACE_ALL':
        return json(200, await replaceAll(pk, payload));
      // The mobile app's cohort counters. They live under their own partitions
      // (PING#OPEN / PING#SUB / PING#ACT / PING#HRV / PING#PAY), not any dashboard user's,
      // but they are read
      // through this handler so the allowlist above guards them too — the
      // dashboard already holds a token, and shouldn't also hold the ping
      // lambda's shared key.
      case 'PINGS':
        // `compact`: the stored maps as they are, decoded by the caller (the
        // phone dashboard). Without it, the expanded rows the web reads.
        return maybeGzip(event, json(200, await pingReport(payload.since, { compact: !!payload.compact })));
      /* The giveaway sign-ups. Email addresses, so they are read ONLY here,
         behind the token and the allowlist — never on the shared-key report. */
      case 'GIVEAWAY':
        return json(200, await readGiveaways(ddb, TABLE));
      /* What people typed under "Other" on the how-did-you-hear card. Free
         text, so like the giveaway it is read only here. */
      case 'HEARD_FROM':
        return json(200, await readHeardFroms(ddb, TABLE));
      /* Notes left on the review request card instead of a review. Free
         text, so like the two above it is read only here. */
      case 'REVIEW_NOTES':
        return json(200, await readReviewNotes(ddb, TABLE));
      /* Why people cancel, in their words, plus the phone's own error log for
         a technical or accuracy reason. Read only here, like the giveaway. */
      case 'CANCELS':
        return json(200, await readCancels(ddb, TABLE));
      /* Access codes: days of full access the owner hands out. Created here and
         nowhere else; the app redeems them on the public /ping/cde route. There
         is deliberately no delete — see lambdas/ping/codes.js. */
      /* Website discount codes (lambdas/pay/discounts.js) are listed in the
         same answer, kind "discount", so both dashboards show one list. */
      case 'CODES': {
        const [codes, discounts] = await Promise.all([listCodes(ddb, TABLE), listDiscounts(ddb, TABLE)]);
        const rows = [...codes.rows, ...discounts]
          .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
        return json(200, { ...codes, rows });
      }
      case 'CODE_CREATE':
        if (payload && payload.kind === 'discount') return json(200, await createDiscount(ddb, TABLE, payload));
        return json(200, await createCode(ddb, TABLE, payload));
      /* Read from Apple and Google rather than from us, cached in a row of
         its own (PK STORE#VERSIONS) that belongs to no dashboard user — there
         is one answer and it is the same for everybody who can see it. */
      case 'STORE_VERSIONS':
        return json(200, await storeVersions(ddb, TABLE, { force: !!payload.force }));
      /* Background alerts. `PUSH_KEY` is what the browser needs before it can
         subscribe at all, and it reports `configured: false` rather than
         failing when no keys are set — an unconfigured server is a normal
         state (see the note in lambdas/push/main.js), and the settings card
         says so instead of showing an error. */
      case 'PUSH_KEY':
        return json(200, { configured: await pushConfigured(), publicKey: await pushPublicKey() });
      case 'PUSH_SUBSCRIBE':
        return json(200, await pushSubscribe(email, payload));
      case 'PUSH_UNSUBSCRIBE':
        return json(200, await pushUnsubscribe(email, payload));
      /* The phone dashboard's own pushes (new install, sale, hard crash),
         sent by the ping handler the moment they arrive. See push/expo.js. */
      case 'PUSH_EXPO_REGISTER':
        return json(200, await expoPush.register(email, payload.token, payload.device));
      case 'PUSH_EXPO_UNREGISTER':
        return json(200, await expoPush.unregister(payload.token));
      case 'PUSH_EXPO_TEST':
        await expoPush.send('\u{1F44B} Autonomic', 'Instant alerts are working.', { kind: 'test' });
        return json(200, { ok: true });
      case 'PUSH_TEST':
        return json(200, await pushTest(email, payload));
      /* Campaign links publish themselves on save. This is the button for the
         cases where that is not enough — a lost object, a template change. */
      case 'LINKS_REPUBLISH':
        return json(200, await republishLinks(pk));
      default:
        return json(400, { error: `Unknown action: ${action}` });
    }
  } catch (err) {
    console.error(`Action ${action} failed for ${email}:`, err);
    return json(500, { error: 'Something went wrong saving your data. Please retry.' });
  }
};

module.exports = { handler, cleanSale };
