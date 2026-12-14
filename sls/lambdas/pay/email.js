/**
 * The email that carries a bought code. Pure composition plus one SES send.
 * Copy rules: short sentences, no em dashes.
 */
const { planOf } = require('./plans');

/** "K7WQM2XD" -> "K7WQ-M2XD": the app ignores the dash, people read it better. */
const prettyCode = (code) => (code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code);

const escapeHtml = (s) => String(s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/** `{ subject, text, html }` for one code. */
const composeCodeEmail = ({ code, plan }) => {
  const p = planOf(plan);
  const length = p ? p.label : `${plan}`;
  const shown = prettyCode(code);
  const subject = `Your Autonomic Pro code (${length})`;
  const lines = [
    'Thank you for buying Autonomic Pro.',
    '',
    `Your code: ${shown}`,
    '',
    `It unlocks every Pro feature for ${length}.`,
    '',
    'How to redeem it:',
    '1. Open Autonomic on your phone.',
    '2. Go to Settings, then Subscription.',
    '3. Tap Redeem a code and enter the code.',
    '',
    `The ${length} starts when you first redeem it, not today.`,
    'You can redeem the same code up to 5 times, for a reinstall or a new phone.',
    'Each phone gets the time left on the code.',
    '',
    'This was a one-time payment. Nothing renews.',
    '',
    'Questions? Reply to this email.',
    '',
    'Autonomic',
  ];
  const text = lines.join('\n');
  const steps = ['Open Autonomic on your phone.', 'Go to Settings, then Subscription.', 'Tap Redeem a code and enter the code.']
    .map((s) => `<li>${escapeHtml(s)}</li>`).join('');
  const html = `<!DOCTYPE html><html><body style="margin:0;padding:24px;background:#f6f6f6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:#111">
<div style="max-width:480px;margin:0 auto;background:#fff;border-radius:12px;padding:28px">
<p style="margin:0 0 16px;font-size:16px">Thank you for buying Autonomic Pro.</p>
<p style="margin:0 0 6px;font-size:13px;color:#666">Your code</p>
<p style="margin:0 0 20px;font-size:28px;font-weight:700;letter-spacing:2px;font-family:Menlo,Consolas,monospace">${escapeHtml(shown)}</p>
<p style="margin:0 0 16px;font-size:15px">It unlocks every Pro feature for ${escapeHtml(length)}.</p>
<p style="margin:0 0 6px;font-size:15px;font-weight:600">How to redeem it</p>
<ol style="margin:0 0 16px;padding-left:20px;font-size:15px;line-height:1.5">${steps}</ol>
<p style="margin:0 0 8px;font-size:14px;color:#444">The ${escapeHtml(length)} starts when you first redeem it, not today. You can redeem the same code up to 5 times, for a reinstall or a new phone. Each phone gets the time left on the code.</p>
<p style="margin:0 0 8px;font-size:14px;color:#444">This was a one-time payment. Nothing renews.</p>
<p style="margin:16px 0 0;font-size:14px;color:#444">Questions? Reply to this email.</p>
</div></body></html>`;
  return { subject, text, html };
};

let ses = null;
/** Send one code email through SES. Throws on failure; the caller logs. */
const sendCodeEmail = async ({ from, to, code, plan }) => {
  // eslint-disable-next-line global-require
  const { SESClient, SendEmailCommand } = require('@aws-sdk/client-ses');
  if (!ses) ses = new SESClient({});
  const { subject, text, html } = composeCodeEmail({ code, plan });
  await ses.send(new SendEmailCommand({
    Source: `Autonomic <${from}>`,
    ReplyToAddresses: [from],
    Destination: { ToAddresses: [to] },
    Message: {
      Subject: { Data: subject, Charset: 'UTF-8' },
      Body: { Text: { Data: text, Charset: 'UTF-8' }, Html: { Data: html, Charset: 'UTF-8' } },
    },
  }));
};

module.exports = { composeCodeEmail, sendCodeEmail, prettyCode };
