/**
 * The cancellation survey card: Settings → Subscription → "Cancel
 * subscription", shown only while a subscription is active.
 *
 * Rules and copy-free logic are in lib/cancelSurvey (pure + tested). This file
 * is the card: one `fitContent` sheet whose content steps from the question
 * to a follow-up for the reason picked, so a single ✕ ends the whole flow.
 *
 * The app cannot cancel a store subscription, so EVERY follow-up ends with the
 * same note and a button to the store's own subscription page. What the
 * follow-ups add is the thing the app can actually do about that reason: a
 * cheaper year, a daily reminder, an email to fix it, a question about which
 * app. Technical issue and Not accurate also send this phone's build and
 * recent error-log entries (redacted, no health data).
 *
 * Counted on `cxl` (pingCancel): `S` when raised, the reason, `X` for a close
 * with no reason (from the unmount, which every way of closing shares), and
 * what was done on the follow-up. Words and reports go via postCancelFeedback.
 */
import React, { useEffect, useRef, useState } from 'react';
import { Text, View, type TextInputInstance } from 'react-native';
import { TextField } from '../components/Field';
import { Icon } from '../components/Icon';
import type { SheetControls } from '../components/Sheet';
import { Button } from '../components/ui';
import { CANCEL_REASONS, cancelBody, reportsDevice, type CancelReason } from '../lib/cancelSurvey';
import { appInfo, platformInfo } from '../lib/diagnostics/env';
import { getErrorLog } from '../lib/diagnostics/errorLog';
import { DEFAULT_REMINDER_TIME, enableReminder } from '../lib/reminders';
import { manageSubscription, PROMO_YEARLY_SKU, storeName, subscribe, useConfirmedPrices, useIap } from '../store/iap';
import { pingCancel, postCancelFeedback } from '../store/ping';
import { useStore } from '../store/store';
import { getTier } from '../store/tier';
import { usePalette } from '../theme';
import { StoreError, StoreOkNotice } from './Paywall';
import { SupportCard } from './SupportCard';
import { perMonth, priceAmount } from '../lib/upsell/price';

const str = (v: unknown): string | undefined => (v === null || v === undefined || v === '' ? undefined : String(v));

/** The phone's build and hardware, and nothing else. */
function deviceSpecs() {
  const pl = platformInfo();
  const ap = appInfo();
  return {
    os: str(pl.os), osVersion: str(pl['os version']), apiLevel: str(pl['api level']),
    manufacturer: str(pl.manufacturer), brand: str(pl.brand), model: str(pl.model),
    appVersion: str(ap['app version']), nativeVersion: str(ap['native version']), nativeBuild: str(ap['native build']),
    runtimeVersion: str(ap['runtime version']), channel: str(ap['update channel']), tier: getTier(),
  };
}

function send(reason: CancelReason, text?: string) {
  const body = cancelBody(reason, {
    text,
    ...(reportsDevice(reason) ? { specs: deviceSpecs(), log: getErrorLog() } : {}),
  });
  if (body) postCancelFeedback(body);
}


export function CancelSurveySheet({ controls }: { controls: SheetControls }) {
  const p = usePalette();
  const [reason, setReason] = useState<CancelReason | null>(null);
  const answered = useRef(false);
  useEffect(() => { pingCancel('shown'); }, []);
  useEffect(() => () => { if (!answered.current) pingCancel('dismissed'); }, []);

  const choose = (r: CancelReason, text?: string) => {
    if (answered.current) return;
    answered.current = true;
    pingCancel(r);
    // Another app is asked which one on its own step; everything else that
    // carries a body (typed Other, a device report) goes now.
    if (r !== 'otherApp') send(r, text);
    setReason(r);
  };

  if (reason) return <FollowUp reason={reason} controls={controls} />;

  return (
    <View>
      <Text style={{ fontSize: 20, fontWeight: '700', color: p.text, marginBottom: 6, paddingRight: 48 }}>Why are you cancelling?</Text>
      <Text style={{ fontSize: 14, color: p.textDim, lineHeight: 20, marginBottom: 18 }}>We&apos;re sorry it&apos;s not working out.</Text>
      <View style={{ gap: 10 }}>
        {[0, 2, 4].map((i) => (
          <View key={i} style={{ flexDirection: 'row', gap: 10 }}>
            {CANCEL_REASONS.slice(i, i + 2).map((r) => <Button key={r.key} title={r.label} onPress={() => choose(r.key)} />)}
          </View>
        ))}
        <View style={{ flexDirection: 'row', gap: 10 }}>
          <Button title={CANCEL_REASONS[6].label} onPress={() => choose(CANCEL_REASONS[6].key)} />
          <Button title="Rather not say" onPress={() => choose('ratherNot')} />
        </View>
        <TypedAnswer label="Other" field="Tell us why" onSubmit={(t) => choose('other', t)} />
      </View>
    </View>
  );
}

/** A full-width button that opens a field, with Submit beneath it disabled
 *  until something is typed. */
function TypedAnswer({ label, field, onSubmit, open = false }: {
  label: string; field: string; onSubmit: (text: string) => void; open?: boolean;
}) {
  const [typing, setTyping] = useState(open);
  const [text, setText] = useState('');
  const ref = useRef<TextInputInstance>(null);
  useEffect(() => { if (typing) ref.current?.focus(); }, [typing]);
  if (!typing) {
    return (
      <View style={{ flexDirection: 'row' }}>
        <Button title={label} onPress={() => setTyping(true)} />
      </View>
    );
  }
  return (
    <View>
      <TextField label={field} value={text} onChange={setText} inputRef={ref} style={{ flex: 0, marginBottom: 0 }} />
      <Button title="Submit" variant="primary" disabled={!text.trim()} onPress={() => onSubmit(text)} style={{ flex: 0, marginTop: 10 }} />
    </View>
  );
}

function FollowUp({ reason, controls }: { reason: CancelReason; controls: SheetControls }) {
  const p = usePalette();
  const title = (t: string) => <Text style={{ fontSize: 20, fontWeight: '700', color: p.text, marginBottom: 6, paddingRight: 48 }}>{t}</Text>;
  const body = (t: string) => <Text style={{ fontSize: 14, color: p.textDim, lineHeight: 20, marginBottom: 16 }}>{t}</Text>;

  let top: React.ReactNode = null;
  switch (reason) {
    case 'expensive':
      top = <ExpensiveOffer />;
      break;
    case 'notUsing':
      top = <ReminderOffer />;
      break;
    case 'technical':
    case 'accuracy':
      top = (
        <>
          {title(reason === 'technical' ? "Let's fix it" : "Let's look at your readings")}
          {body(reason === 'technical'
            ? "Tell us what's going wrong and we'll fix it."
            : "Tell us what looks off and we'll dig into it.")}
        </>
      );
      break;
    case 'missingFeature':
      top = (
        <>
          {title('What do you need?')}
          {body('Write us what you are missing and we can look into it for you.')}
        </>
      );
      break;
    case 'otherApp':
      top = <OtherAppAsk />;
      break;
    case 'better':
      top = (
        <View style={{ alignItems: 'center', paddingTop: 4, marginBottom: 16 }}>
          <Icon name="heart" size={40} color={p.accent} filled />
          <Text style={{ fontSize: 20, fontWeight: '700', color: p.text, marginTop: 12, textAlign: 'center' }}>We&apos;re happy to hear it!</Text>
          <Text style={{ fontSize: 14, color: p.textDim, marginTop: 4, textAlign: 'center' }}>We wish you the best.</Text>
        </View>
      );
      break;
    case 'other':
      top = (
        <>
          {title('Thank you for telling us')}
          {body('Every answer is read.')}
        </>
      );
      break;
    case 'ratherNot':
      top = title('No problem');
      break;
  }

  return (
    <View>
      {top}
      <CancelInStore prompt={HELP_PROMPT[reason]} />
    </View>
  );
}

/** Too expensive: the promo year, then the store note and an email for help. */
function ExpensiveOffer() {
  const p = usePalette();
  const { purchasing, error, isPro, activeSku } = useIap();
  // Only a price the store has confirmed; generic copy until it does.
  const price = useConfirmedPrices([PROMO_YEARLY_SKU])?.[0] ?? '';
  const switched = isPro && activeSku === PROMO_YEARLY_SKU;
  // "about $2/mo": the store's own yearly price over twelve, rounded to whole
  // units, in the store's currency shape. Left off when the price won't parse.
  const amount = price ? priceAmount(price) : null;
  const monthly = amount ? perMonth(price, false)?.replace(/\d+(?:[.,]\d+)?/, String(Math.max(1, Math.round(amount / 12)))) ?? null : null;
  return (
    <View>
      <Text style={{ fontSize: 20, fontWeight: '700', color: p.text, marginBottom: 6, paddingRight: 48 }}>{price ? `Would ${price}/yr help?` : 'Would a lower yearly price help?'}</Text>
      <Text style={{ fontSize: 14, color: p.textDim, lineHeight: 20, marginBottom: 16 }}>
        {monthly ? `Keep everything in Pro for about ${monthly}/mo.` : price ? `Keep everything in Pro for ${price} a year.` : 'Keep everything in Pro for less, billed yearly.'}
      </Text>
      {switched ? <StoreOkNotice text={price ? `You're on the ${price} yearly plan.` : "You're on the new yearly plan."} /> : (
        <Button
          title={purchasing ? 'Starting…' : price ? `Switch to ${price}/year` : 'Switch to yearly'}
          variant="primary"
          disabled={purchasing}
          onPress={() => { pingCancel('promo'); void subscribe(PROMO_YEARLY_SKU); }}
          style={{ flex: 0 }}
        />
      )}
      {error ? <View style={{ marginTop: 10 }}><StoreError text={error} /></View> : null}
      <View style={{ height: 16 }} />
    </View>
  );
}

/** Not using it: free journaling stays, and a daily reminder can help. */
function ReminderOffer() {
  const p = usePalette();
  const on = useStore((s) => !!s.state.settings.reminder?.enabled);
  const [failed, setFailed] = useState(false);
  const turnOn = async () => {
    setFailed(false);
    const ok = await enableReminder(DEFAULT_REMINDER_TIME);
    if (ok) pingCancel('reminder');
    else setFailed(true);
  };
  return (
    <View>
      <Text style={{ fontSize: 20, fontWeight: '700', color: p.text, marginBottom: 6, paddingRight: 48 }}>Your journal stays free</Text>
      <Text style={{ fontSize: 14, color: p.textDim, lineHeight: 20, marginBottom: 16 }}>
        Journaling and HRV readings stay free after you cancel. A daily reminder can make it easier to keep going.
      </Text>
      {on ? <StoreOkNotice text="Daily reminder is on at 8:00 AM. Change it in Settings → Notifications." /> : (
        <Button title="Turn on a daily reminder" variant="primary" onPress={() => { void turnOn(); }} style={{ flex: 0 }} />
      )}
      {failed ? <View style={{ marginTop: 10 }}><StoreError text="Notifications are off for Autonomic. Turn them on in your phone's Settings to get a reminder." /></View> : null}
      <View style={{ height: 16 }} />
    </View>
  );
}

/** Using another app: which one, in their words. */
function OtherAppAsk() {
  const p = usePalette();
  const [sent, setSent] = useState(false);
  return (
    <View>
      <Text style={{ fontSize: 20, fontWeight: '700', color: p.text, marginBottom: 6, paddingRight: 48 }}>Which app?</Text>
      <Text style={{ fontSize: 14, color: p.textDim, lineHeight: 20, marginBottom: 16 }}>It helps us see what we&apos;re missing.</Text>
      {sent ? <StoreOkNotice text="Thank you." /> : (
        <TypedAnswer label="" field="App name" open onSubmit={(t) => { send('otherApp', t); setSent(true); }} />
      )}
      <View style={{ height: 16 }} />
    </View>
  );
}

/** Every path ends here: the store cancels, the app cannot. */
/** The email card's line, per reason: the ones the app can fix ask for it. */
const HELP_PROMPT: Record<CancelReason, string> = {
  expensive: 'Need help? Email us!',
  notUsing: 'Questions? Email us!',
  technical: "Email us and we'll fix it",
  accuracy: "Email us and we'll look into it",
  missingFeature: 'Tell us what you need',
  otherApp: 'Questions? Email us!',
  better: 'Questions? Email us!',
  other: 'Want to talk it through? Email us!',
  ratherNot: 'Questions? Email us!',
};

function CancelInStore({ prompt }: { prompt: string }) {
  const p = usePalette();
  const store = storeName();
  return (
    <View>
      <Text style={{ fontSize: 13, color: p.textDim, lineHeight: 19, marginBottom: 10 }}>
        We can&apos;t cancel from inside the app. Your subscription is managed by {store === 'App Store' ? 'the App Store' : store}, and you can cancel it there.
      </Text>
      <Button title={`Cancel in ${store}`} variant="default" onPress={() => { pingCancel('store'); void manageSubscription(); }} style={{ flex: 0 }} />
      <SupportCard prompt={prompt} style={{ marginTop: 16 }} onPress={() => pingCancel('email')} />
    </View>
  );
}
