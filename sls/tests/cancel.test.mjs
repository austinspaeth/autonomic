/* The cancellation survey body: what a POST may put in the table. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { readCancel, CANCEL_ERRORS_MAX } = require('../lambdas/ping/cancel.js');
const { redactFault, safeTag } = require('../lambdas/ping/main.js');

const rules = { redact: redactFault, safeTag };
const post = (body) => ({ body: typeof body === 'string' ? body : JSON.stringify(body) });

test('keeps typed words for a reason the survey has', () => {
  assert.deepEqual(readCancel(post({ reason: 'O', text: '  Bearable \n' }), rules), { reason: 'O', text: 'Bearable', report: null, dev: false });
});

test('refuses an unknown reason and a body with nothing in it', () => {
  assert.equal(readCancel(post({ reason: 'Z', text: 'x' }), rules), null);
  assert.equal(readCancel(post({ reason: 'E' }), rules), null);
  assert.equal(readCancel(post('[]'), rules), null);
  assert.equal(readCancel(post('{'), rules), null);
  assert.equal(readCancel(post({ reason: 'T', text: 'x'.repeat(20000) }), rules), null);
});

test('a report keeps only whitelisted specs and re-redacts every message', () => {
  const c = readCancel(post({
    reason: 'T',
    report: {
      specs: { os: 'android', model: 'SM-S937U', appVersion: '2.2.0', serial: 'R5CX123', name: 'Jo' },
      errors: [{ tag: 'Health.Read', msg: 'failed for me@example.com at 1712345678', n: 3, ageDays: 2, fatal: false }],
    },
  }), rules);
  assert.deepEqual(c.report.specs, { os: 'android', model: 'SM-S937U', appVersion: '2.2.0' });
  assert.deepEqual(c.report.errors, [{ tag: 'health.read', msg: 'failed for <email> at <n>', n: 3, ageDays: 2, fatal: false }]);
});

test('a report is capped to the newest errors', () => {
  const errors = Array.from({ length: 40 }, (_, i) => ({ tag: `t${i}`, msg: 'x' }));
  const c = readCancel(post({ reason: 'A', report: { specs: {}, errors } }), rules);
  assert.equal(c.report.errors.length, CANCEL_ERRORS_MAX);
  assert.equal(c.report.errors.at(-1).tag, 't39');
});
