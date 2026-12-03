/* The typed "Other" answer: what a POST body may put in the table. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { readHeardFrom, cleanHeardText, HEARD_TEXT_MAX } = require('../lambdas/ping/heardFrom.js');

const post = (body) => ({ body: typeof body === 'string' ? body : JSON.stringify(body) });

test('reads the body the app sends', () => {
  assert.deepEqual(readHeardFrom(post({ text: '  A POTS support group\n on Reddit ', dev: false })), { text: 'A POTS support group on Reddit', dev: false });
});

test('refuses what is not an answer', () => {
  assert.equal(readHeardFrom(post({ text: '   ' })), null);
  assert.equal(readHeardFrom(post({ text: 42 })), null);
  assert.equal(readHeardFrom(post('[1]')), null);
  assert.equal(readHeardFrom(post('{')), null);
  assert.equal(readHeardFrom({}), null);
  assert.equal(readHeardFrom(post({ text: 'x'.repeat(3000) })), null);
});

test('caps the text and keeps addresses out of it', () => {
  assert.equal(cleanHeardText('y'.repeat(500)).length, HEARD_TEXT_MAX);
  assert.equal(cleanHeardText('my sister, me@example.com'), 'my sister, <email>');
});

test('reads a base64 body as API Gateway may deliver it', () => {
  const body = Buffer.from(JSON.stringify({ text: 'Instagram' })).toString('base64');
  assert.deepEqual(readHeardFrom({ body, isBase64Encoded: true }), { text: 'Instagram', dev: false });
});
