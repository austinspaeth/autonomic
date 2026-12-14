/* A note left on the review card: what a POST body may put in the table. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { readReviewNote, cleanReviewNote, REVIEW_NOTE_MAX } = require('../lambdas/ping/reviewNote.js');

const post = (body) => ({ body: typeof body === 'string' ? body : JSON.stringify(body) });

test('reads the body the app sends, keeping line breaks', () => {
  assert.deepEqual(
    readReviewNote(post({ text: '  Love it.\r\n\r\n\r\nPlease add   a dark widget. ', dev: false })),
    { text: 'Love it.\n\nPlease add a dark widget.', dev: false },
  );
});

test('refuses what is not a note', () => {
  assert.equal(readReviewNote(post({ text: ' \n ' })), null);
  assert.equal(readReviewNote(post({ text: 42 })), null);
  assert.equal(readReviewNote(post('[1]')), null);
  assert.equal(readReviewNote(post('{')), null);
  assert.equal(readReviewNote({}), null);
  assert.equal(readReviewNote(post({ text: 'x'.repeat(20000) })), null);
});

test('caps the text and keeps addresses out of it', () => {
  assert.equal(cleanReviewNote('y'.repeat(5000)).length, REVIEW_NOTE_MAX);
  assert.equal(cleanReviewNote('write me at me@example.com'), 'write me at <email>');
});

test('reads a base64 body as API Gateway may deliver it', () => {
  const body = Buffer.from(JSON.stringify({ text: 'Thanks' })).toString('base64');
  assert.deepEqual(readReviewNote({ body, isBase64Encoded: true }), { text: 'Thanks', dev: false });
});
