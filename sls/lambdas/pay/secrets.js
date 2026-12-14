/**
 * The Stripe keys, read at RUN time from one SSM SecureString:
 *   { "secretKey": "sk_live_...", "webhookSecret": "whsec_..." }
 *
 * Same shape and the same reasons as the VAPID keys (serverless.yml, the
 * comment above `custom:`; lambdas/push/main.js): a build-time parameter that
 * does not exist yet fails the whole build, and a `${ssm:...}` lookup fails the
 * deploy. Missing is a NORMAL state here: checkout answers 503 "not
 * configured" and the webhook refuses, nothing else breaks, and creating the
 * parameter turns the feature on with no redeploy because a miss is re-checked
 * once a minute. A hit is kept for the life of the container.
 */
const DARK_RECHECK_MS = 60_000;

const parseSecrets = (raw) => {
  if (!raw) return null;
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return null; }
  const secretKey = String(parsed?.secretKey || '').trim();
  const webhookSecret = String(parsed?.webhookSecret || '').trim();
  if (!secretKey) return null;
  return { secretKey, webhookSecret };
};

/** A cached loader over `fetchRaw()` (which answers the parameter text, or
 *  null). Concurrent cold-start callers share one lookup. */
const makeSecretLoader = (fetchRaw, now = () => Date.now()) => {
  let promise = null;
  let found = false;
  let checkedAt = 0;
  return () => {
    if (promise && (found || now() - checkedAt < DARK_RECHECK_MS)) return promise;
    checkedAt = now();
    promise = Promise.resolve()
      .then(fetchRaw)
      .then(parseSecrets, () => null)
      .then((s) => {
        if (s) found = true;
        return s;
      });
    return promise;
  };
};

const ssmFetcher = (name) => async () => {
  if (!name) return null;
  try {
    // eslint-disable-next-line global-require
    const { SSMClient, GetParameterCommand } = require('@aws-sdk/client-ssm');
    const res = await new SSMClient({}).send(new GetParameterCommand({ Name: name, WithDecryption: true }));
    return res?.Parameter?.Value || null;
  } catch (err) {
    const n = err?.name || err?.code;
    if (n !== 'ParameterNotFound') console.error('pay: could not read Stripe keys:', n || err?.message);
    return null;
  }
};

module.exports = { makeSecretLoader, ssmFetcher, parseSecrets, DARK_RECHECK_MS };
