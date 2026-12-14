/**
 * Pro paywall — an on-demand card sheet, not a wall. Freemium: the app is
 * always usable (journaling and live HRV capture are free forever, with no
 * daily cap); locked surfaces (Progress week/month/year, Insights, the pacing
 * budget, AI reports,
 * POTS results) call usePaywall() to raise this card. It
 * dismisses with the sheet's ✕ / backdrop and closes itself the moment an
 * entitlement lands (purchase or restore).
 *
 * Two plans (yearly / monthly) selectable inline. Everything IAP lives in
 * src/store/iap.ts; this file is presentation only.
 */
import React, { useEffect, useState } from 'react';
import { ActivityIndicator, Linking, Platform, Pressable, Text, View } from 'react-native';
import { BrandMark, Icon, IconName } from '../components/Icon';
import { SheetControls, SheetFooter, useSheets } from '../components/Sheet';
import { Button } from '../components/ui';
import { CAUTION_GOLD, CAUTION_GOLD_SOFT, radius, usePalette } from '../theme';
import { notePaywallSeen } from '../lib/review';
import { pingPaywall } from '../store/ping';
import {
  useIap, subscribe, restore, refreshEntitlement, ensureIapReady, clearIapError,
  retryBlockedStore, yearlySku, monthlySku, hasTrial, trialDaysOf,
  useBillingUnavailable, useConfirmedPrices,
} from '../store/iap';
import { AccessCodeSheet } from './AccessCode';
import { openProWebPage, StoreError } from './StoreNotices';

// Moved to ./StoreNotices so the code card can use them without a require
// cycle (Paywall stacks AccessCodeSheet); re-exported for existing callers.
export { StoreError, StoreOkNotice, openProWebPage } from './StoreNotices';

const TERMS_URL = 'https://autonomic.care/terms-of-service/';
const PRIVACY_URL = 'https://autonomic.care/privacy-policy/';

// Capture itself is free and unlimited, so nothing here may promise it. Pro is
// what the app makes of the readings once you have them.
const VALUE: { icon: IconName; title: string; sub: string }[] = [
  { icon: 'chart', title: 'Your full history', sub: 'Week, month, and year progress views over every number you’ve logged, plus your graded POTS test and episode results.' },
  { icon: 'battery', title: 'A daily pacing budget', sub: 'How much today can take, in minutes of effort, fitted to your own history.' },
  { icon: 'bulb', title: 'Insights from your own log', sub: 'What is linked to what across your readings, sleep, meds, symptoms and cycle, worked out on your phone.' },
  { icon: 'ai', title: 'On-device reports and AI prompts', sub: 'Doctor-visit PDFs made right on your phone, plus prompts that take your log into any AI for a deeper look.' },
];


/**
 * The buy area for an install that cannot buy through the store (blocked, or
 * no products after the launch retries; src/lib/billingUnavailable.ts). No
 * price, no trial, no discount: the store would not honour any of them, and
 * the web code is priced on the web page. One primary that opens that page,
 * a "Have a code?" that stacks the code card, and a small way back to the
 * store for a device that has since been fixed.
 */
export function WebUpgrade({ title = 'Upgrade to Pro' }: { title?: string }) {
  const p = usePalette();
  const { blocked } = useIap();
  const { openSheet } = useSheets();
  const [checking, setChecking] = useState(false);
  const [stillNo, setStillNo] = useState(false);
  const recheck = async () => {
    setChecking(true);
    setStillNo(false);
    // On success this unmounts (the store's own buttons take its place).
    if (blocked) await retryBlockedStore(); else await ensureIapReady();
    setChecking(false);
    setStillNo(true);
  };
  return (
    <View style={{ gap: 12 }}>
      <Button title={title} variant="primary" onPress={openProWebPage} />
      <View style={{ borderRadius: radius.control, borderWidth: 1, borderColor: p.border }}>
        <Button title="Have a code?" variant="ghost" onPress={() => openSheet((c) => <AccessCodeSheet controls={c} />, { fitContent: true })} />
      </View>
      <Text style={{ color: p.textDim, fontSize: 12, lineHeight: 18, textAlign: 'center' }}>
        {stillNo ? 'The store still can’t sell here. ' : 'Store purchases aren’t available here. '}
        <Text
          style={{ textDecorationLine: 'underline' }}
          onPress={checking ? undefined : () => { void recheck(); }}
        >
          {checking ? 'Checking…' : 'Try the store again'}
        </Text>
      </Text>
    </View>
  );
}

const numeric = (s: string) => parseFloat(s.replace(/[^0-9.]/g, '')) || 0;

/**
 * Shown IN PLACE OF the buy button when the store has told us this device can
 * never complete a purchase (`blocked` in src/store/iap.ts).
 *
 * A button here would be a button that cannot work, and the app already has a
 * rule about that: the impossible option is made unavailable rather than
 * tappable-then-refused (the same reason a strap sending no beat intervals
 * disables Start rather than spending five minutes on a reading it will
 * decline). A greyed-out button with no explanation would be worse than the
 * failure it replaces, so the reason and the remedy ARE the control.
 *
 * Caution gold rather than the red of `StoreError`: nothing has failed, and
 * nothing the user did caused it. It is a condition on the device with one
 * thing to do about it.
 *
 * And it carries the way BACK. Every message here ends by sending the user out
 * of the app to fix something (update the Play Store, sign in, switch account),
 * and until this button existed there was nothing to return to: the latch was
 * set at launch and only a force-kill cleared it, so the card went on refusing
 * a device that had already been fixed. A notice that names a remedy and then
 * ignores it is worse than one that names none. The retry is manual and never
 * automatic, which is also Google's own guidance for these codes.
 */
export function StoreBlockedNotice({ text }: { text: string }) {
  const p = usePalette();
  const [retrying, setRetrying] = useState(false);
  // Survives the retry: `blocked` re-latches with the same copy, so without
  // saying so the tap looks like it did nothing at all.
  const [failed, setFailed] = useState(false);
  const onRetry = async () => {
    setRetrying(true);
    setFailed(false);
    const ok = await retryBlockedStore();
    // On success this component is unmounted by its parent (the real buy button
    // takes its place), so only the failure needs to land anywhere.
    setRetrying(false);
    if (!ok) setFailed(true);
  };
  return (
    <View style={{ gap: 10, padding: 12, borderRadius: radius.control, borderWidth: 1, borderColor: 'rgba(234,179,8,0.4)', backgroundColor: CAUTION_GOLD_SOFT }}>
      <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 9 }}>
        <Icon name="alert" size={16} color={CAUTION_GOLD} />
        <Text style={{ flex: 1, color: p.text, fontSize: 13, lineHeight: 19 }}>{text}</Text>
      </View>
      {failed ? (
        <Text style={{ color: p.textDim, fontSize: 12, lineHeight: 18, paddingLeft: 25 }}>
          Google Play still won’t sell subscriptions on this device.
        </Text>
      ) : null}
      <View style={{ borderRadius: radius.control, borderWidth: 1, borderColor: 'rgba(234,179,8,0.45)' }}>
        <Button
          title={retrying ? 'Checking…' : 'Try again'}
          variant="ghost"
          disabled={retrying}
          onPress={() => { void onRetry(); }}
        />
      </View>
    </View>
  );
}



function ValueRow({ icon, title, sub }: { icon: IconName; title: string; sub: string }) {
  const p = usePalette();
  return (
    <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 14 }}>
      <View style={{ width: 42, height: 42, borderRadius: 11, backgroundColor: p.accentSoft, alignItems: 'center', justifyContent: 'center' }}>
        <Icon name={icon} size={22} color={p.accent} />
      </View>
      <View style={{ flex: 1 }}>
        <Text style={{ color: p.text, fontSize: 16, fontWeight: '600' }}>{title}</Text>
        <Text style={{ color: p.textDim, fontSize: 13.5, lineHeight: 20, marginTop: 2 }}>{sub}</Text>
      </View>
    </View>
  );
}

function PlanCard({ name, price, period, note, badge, selected, onPress }: {
  name: string; price?: string; period: string; note?: string; badge?: string; selected: boolean; onPress: () => void;
}) {
  const p = usePalette();
  return (
    <Pressable
      onPress={onPress}
      style={{
        borderRadius: radius.card, borderWidth: 1.5, padding: 16,
        borderColor: selected ? p.accent : p.border,
        backgroundColor: selected ? p.accentSoft : p.surface2,
      }}
    >
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
        <View style={{ width: 22, height: 22, borderRadius: 11, borderWidth: 2, borderColor: selected ? p.accent : p.border, alignItems: 'center', justifyContent: 'center' }}>
          {selected ? <View style={{ width: 11, height: 11, borderRadius: 6, backgroundColor: p.accent }} /> : null}
        </View>
        <View style={{ flex: 1 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <Text style={{ color: p.text, fontSize: 16, fontWeight: '700' }}>{name}</Text>
            {badge ? (
              <View style={{ backgroundColor: p.accent, borderRadius: 999, paddingHorizontal: 8, paddingVertical: 2 }}>
                <Text style={{ color: '#fff', fontSize: 10.5, fontWeight: '700', letterSpacing: 0.2 }}>{badge}</Text>
              </View>
            ) : null}
          </View>
          {note ? <Text style={{ color: p.textDim, fontSize: 12.5, marginTop: 2 }}>{note}</Text> : null}
        </View>
        {price ? <Text style={{ color: p.text, fontSize: 15, fontWeight: '600' }}>{`${price}/${period}`}</Text> : null}
      </View>
    </Pressable>
  );
}

/**
 * Which locked surface is raising the card. Required, not optional: this is the
 * only place the app can name a wall, so a lock that shipped without a name
 * would be counted as a paywall from nowhere. Adding a locked surface is
 * therefore a compile error until it says where it is — see `surfaceCode` in
 * lib/ping, which maps these onto the letter the ping carries.
 */
export type PaywallSource =
  | 'progress'      // a locked Progress range: Week / Month / Year / custom
  | 'insights'      // the Insights tab's locked overlay
  | 'pots'          // a POTS result (the capture itself is free)
  | 'pacing'        // the pacing budget's locked row, on the Journal itself
  | 'outlook-ai'    // the Outlook's AI report
  | 'metric-ai'     // a metric card's AI report
  | 'insights-ai'   // the Insights AI report
  | 'reports-ai'    // the same AI reports, from the Report tab
  | 'reports-pdf'   // a doctor PDF: the Autonomic Report, the Stand Test Report
  | 'experiments'   // an experiment's result (capture is free on every tier)
  | 'settings'      // the Upgrade button in Settings — the one that isn't a wall
  | 'plan-bar';     // the plan status tab hanging under the nav bar — not a wall either

/**
 * Raise the paywall card from any locked surface.
 *
 * The ping fires here rather than inside `PaywallCard` so that it counts the
 * REQUEST, not the render: the card is one sheet in a stack and a failed open
 * is still a user who met a wall. It is capped at one per Eastern day inside
 * `pingPaywall`, so this stays a plain call with no bookkeeping of its own.
 *
 * `plan` picks which plan the card opens on; yearly unless a surface asks.
 */
export function usePaywall(source: PaywallSource, plan: 'yearly' | 'monthly' = 'yearly'): () => void {
  const { openSheet } = useSheets();
  return React.useCallback(() => {
    pingPaywall(source);
    openSheet((c) => <PaywallCard controls={c} initialSku={plan === 'monthly' ? monthlySku() : yearlySku()} />);
  }, [openSheet, source, plan]);
}

export function PaywallCard({ controls, initialSku = yearlySku() }: { controls: SheetControls; initialSku?: string }) {
  const p = usePalette();
  const { isPro, products, purchasing, error, blocked } = useIap();
  const webOnly = useBillingUnavailable();
  const { openSheet } = useSheets();
  const [sku, setSku] = useState(initialSku);

  // Entitlement may have changed outside the purchase listener (e.g. returning
  // from the App Store subscribe sheet) — re-check whenever the card opens.
  useEffect(() => { refreshEntitlement(); }, []);
  // A store connection that failed at launch (Play Billing routinely isn't up
  // yet on a cold start: "Billing client not ready") left this card with no
  // products for the whole session, which made every tap on Upgrade a silent
  // no-op. Retry on open, and clear any failure from a previous visit.
  useEffect(() => { clearIapError(); ensureIapReady(); }, []);
  // Someone who just met a subscription wall doesn't get asked for a review in
  // the same sitting (src/lib/review).
  useEffect(() => { notePaywallSeen(); }, []);
  // Purchase / restore landed — the card has done its job.
  useEffect(() => { if (isPro) controls.close(); }, [isPro, controls]);

  const yearly = products.find((s) => s.productId === yearlySku());
  const monthly = products.find((s) => s.productId === monthlySku());
  // Only prices the store has CONFIRMED: while it is still settling the plan
  // rows show none, rather than a fallback on a phone that may turn out to
  // have no store at all. The button works either way (subscribe loads them).
  const confirmed = useConfirmedPrices([yearlySku(), monthlySku()]);
  const [yPrice, mPrice] = confirmed ?? ['', ''];
  // Yearly-vs-12×monthly savings, when both prices parse to a number.
  const yNum = numeric(yPrice);
  const mNum = numeric(mPrice);
  const savePct = yNum && mNum && mNum * 12 > yNum ? Math.round((1 - yNum / (mNum * 12)) * 100) : 0;

  const selected = sku === yearlySku() ? yearly : monthly;
  const selectedPrice = sku === yearlySku() ? yPrice : mPrice;
  const period = sku === yearlySku() ? 'year' : 'month';
  const trial = hasTrial(selected);
  // The store's own trial length, never a hardcoded one — see trialDaysOf.
  // This is NOT the app's local full-access window (src/lib/tier.ts); the two
  // are set in different places and have been different numbers.
  const trialDays = trialDaysOf(selected);
  const freeFor = (d: number | null) => (d ? `${d}-day free trial` : 'Free trial');

  const link = (label: string, url: string) => (
    <Text style={{ textDecorationLine: 'underline' }} onPress={() => Linking.openURL(url)}>{label}</Text>
  );

  return (
    <View style={{ gap: 22, paddingBottom: 10 }}>
      <View style={{ alignItems: 'flex-start', gap: 14, marginTop: 6 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          <BrandMark size={26} />
          <Text style={{ color: p.text, fontSize: 22, fontWeight: '800', letterSpacing: -0.3 }}>Autonomic Pro</Text>
        </View>
        <Text style={{ color: p.text, fontSize: 27, fontWeight: '800', letterSpacing: -0.6, lineHeight: 33 }}>
          Answers for the questions you live with
        </Text>
      </View>

      <View style={{ gap: 16, marginVertical: 4 }}>
        {VALUE.map((v) => <ValueRow key={v.title} {...v} />)}
      </View>

      <Pressable
        onPress={() => openSheet((c) => <FreeVsProCard controls={c} />)}
        style={({ pressed }) => [
          { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 7, paddingVertical: 11, borderRadius: radius.control, borderWidth: 1, borderColor: p.border, backgroundColor: p.surface2 },
          pressed && { opacity: 0.7 },
        ]}
      >
        <Icon name="checklist" size={16} color={p.textDim} />
        <Text style={{ color: p.text, fontSize: 14, fontWeight: '600' }}>{'What’s free vs Pro'}</Text>
      </Pressable>

      {webOnly ? (
        <>
          <WebUpgrade />
          <View style={{ borderRadius: radius.control, borderWidth: 1, borderColor: p.border }}>
            <Button title="Restore purchase" variant="ghost" onPress={restore} />
          </View>
          <Text style={{ color: p.textDim, fontSize: 11, textAlign: 'center', lineHeight: 17, opacity: 0.85 }}>
            {'Pro opens in your browser as a one-time code. Nothing renews.  '}
            {link('Terms', TERMS_URL)}{'  ·  '}{link('Privacy', PRIVACY_URL)}
          </Text>
        </>
      ) : (
        <>
          <View style={{ gap: 10 }}>
            <PlanCard
              name="Yearly"
              price={yPrice}
              period="yr"
              note={hasTrial(yearly) ? `${freeFor(trialDaysOf(yearly))}, then billed yearly` : 'Billed yearly'}
              badge={savePct ? `Save ${savePct}%` : 'Best value'}
              selected={sku === yearlySku()}
              onPress={() => setSku(yearlySku())}
            />
            <PlanCard
              name="Monthly"
              price={mPrice}
              period="mo"
              note={hasTrial(monthly) ? `${freeFor(trialDaysOf(monthly))}, then billed monthly` : 'Billed monthly'}
              selected={sku === monthlySku()}
              onPress={() => setSku(monthlySku())}
            />
          </View>

          <View style={{ gap: 12 }}>
            {error && !blocked ? <StoreError text={error} /> : null}
            {blocked ? (
              <StoreBlockedNotice text={blocked} />
            ) : (
              <Button
                title={purchasing ? 'Starting…' : trial ? `Start ${freeFor(trialDays).toLowerCase()}` : 'Upgrade to Pro'}
                variant="primary"
                disabled={purchasing}
                onPress={() => subscribe(sku, 'paywall')}
              />
            )}
            {purchasing ? <ActivityIndicator color={p.accent} /> : null}
            {selectedPrice ? (
              <Text style={{ color: p.textDim, fontSize: 13, textAlign: 'center' }}>
                {trial
                  ? `${trialDays ? `${trialDays} days free` : 'Free'}, then ${selectedPrice}/${period}. Cancel anytime.`
                  : `${selectedPrice}/${period}. Cancel anytime.`}
              </Text>
            ) : null}
            <View style={{ borderRadius: radius.control, borderWidth: 1, borderColor: p.border }}>
              <Button title="Restore purchase" variant="ghost" onPress={restore} />
            </View>
          </View>

          <Text style={{ color: p.textDim, fontSize: 11, textAlign: 'center', lineHeight: 17, opacity: 0.85 }}>
            {Platform.OS === 'ios'
              ? 'Payment is charged to your Apple ID at confirmation. The subscription auto-renews unless canceled at least 24 hours before the period ends; manage or cancel in your App Store settings.'
              : 'Payment is charged to your Google account at confirmation. The subscription auto-renews unless canceled before the period ends; manage or cancel in Google Play.'}{'  '}
            {link('Terms', TERMS_URL)}{'  ·  '}{link('Privacy', PRIVACY_URL)}
          </Text>
        </>
      )}
    </View>
  );
}

/* ---------- Free vs Pro comparison ----------
 * Claude Design "Free vs Pro" (turn 11): one aligned grid — label column,
 * Free column, and a Pro column drawn as a single continuous tinted rail
 * (each cell carries the same tint + side borders, so the rail can't drift).
 * Rows are grouped into "In every plan" and "Pro upgrades"; a CTA closes it. */

const hexA = (hex: string, a: number) => {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
};

const SHARED_ROWS: string[] = [
  'Unlimited live HRV capture, from a chest strap or your camera',
  'Journaling: sleep, meds, symptoms, triggers, hydration',
  'Experiments: start one and check it off as you go',
  'Manual readings: BP, resting heart rate, episodes',
  'Daily autonomic score & outlook',
  'Cycle tracking, with scores that account for your cycle',
  Platform.OS === 'ios'
    ? 'POTS stand tests & episode captures, on your watch or a strap'
    : 'POTS stand tests & episode captures from a chest strap',
  ...(Platform.OS === 'ios' ? ['Apple Watch heart-rate monitor'] : []),
  'Backups & data export',
];

const PRO_ROWS: { label: string; freeText?: string; proText?: string }[] = [
  { label: 'Trend charts', freeText: '14 days', proText: 'All views' },
  { label: 'Daily pacing budget' },
  { label: 'Full historical metric analysis' },
  { label: 'How your cycle moves your numbers' },
  { label: 'POTS test & episode results' },
  { label: 'Experiment results' },
  { label: 'Doctor reports, made on your phone' },
  { label: 'AI insight prompts' },
];

const FREE_W = 62;
const PRO_W = 88;

export function FreeVsProCard({ controls }: { controls: SheetControls }) {
  const p = usePalette();
  const { isPro, purchasing, error, blocked } = useIap();
  const webOnly = useBillingUnavailable();
  // Purchase landed (from the CTA below, or restored) — close up.
  useEffect(() => { if (isPro) controls.close(); }, [isPro, controls]);
  // Store-confirmed prices only (see PaywallCard).
  const confirmed = useConfirmedPrices([monthlySku(), yearlySku()]);

  const railBg = hexA(p.accent, 0.07);
  const railEdge = hexA(p.accent, 0.19);
  const railLine = hexA(p.accent, 0.13);
  const rowLine = 'rgba(255,255,255,0.04)';
  const groupLabel = { fontSize: 10.5, fontWeight: '700' as const, letterSpacing: 0.8, textTransform: 'uppercase' as const, color: p.textDim, opacity: 0.75 };

  // One grid row: label (flex) · Free (fixed) · Pro rail cell (fixed).
  const row = (label: string, free: React.ReactNode, pro: React.ReactNode, first = false) => (
    <View key={label} style={{ flexDirection: 'row', alignItems: 'stretch' }}>
      <View style={{ flex: 1, minHeight: 52, justifyContent: 'center', paddingVertical: 10, paddingRight: 10, borderTopWidth: first ? 0 : 1, borderTopColor: rowLine }}>
        <Text style={{ fontSize: 13.5, lineHeight: 18, color: p.text }}>{label}</Text>
      </View>
      <View style={{ width: FREE_W, alignItems: 'center', justifyContent: 'center', borderTopWidth: first ? 0 : 1, borderTopColor: rowLine }}>{free}</View>
      <View style={{ width: PRO_W, alignItems: 'center', justifyContent: 'center', backgroundColor: railBg, borderLeftWidth: 1, borderRightWidth: 1, borderLeftColor: railEdge, borderRightColor: railEdge, borderTopWidth: first ? 0 : 1, borderTopColor: railLine }}>{pro}</View>
    </View>
  );
  // Group heading row — the label spans label+free; the rail runs on unbroken.
  const group = (title: string, topPad: number) => (
    <View style={{ flexDirection: 'row', alignItems: 'stretch' }}>
      <View style={{ flex: 1, paddingTop: topPad, paddingBottom: 6, justifyContent: 'flex-end' }}><Text style={groupLabel}>{title}</Text></View>
      <View style={{ width: FREE_W }} />
      <View style={{ width: PRO_W, backgroundColor: railBg, borderLeftWidth: 1, borderRightWidth: 1, borderLeftColor: railEdge, borderRightColor: railEdge }} />
    </View>
  );
  const check = (accent: boolean) => (
    <Icon name="check" size={accent ? 19 : 17} color={accent ? p.accent : p.textDim} strokeWidth={2.6} />
  );
  const dash = <View style={{ width: 12, height: 2, borderRadius: 2, backgroundColor: p.textDim, opacity: 0.45 }} />;
  const cellText = (t: string, accent: boolean) => (
    <Text style={{ fontSize: 12, fontWeight: accent ? '800' : '600', color: accent ? p.accent : p.textDim, textAlign: 'center', lineHeight: 15 }}>{t}</Text>
  );

  return (
    <View style={{ paddingBottom: 8 }}>
      {/* The floating ✕ pill sits top-right — keep the header text clear of it. */}
      <Text style={{ fontSize: 23, fontWeight: '800', letterSpacing: -0.3, color: p.text, paddingRight: 90 }}>{'What’s free vs Pro'}</Text>
      <Text style={{ color: p.textDim, fontSize: 13, lineHeight: 19, marginTop: 6, marginBottom: 16, paddingRight: 90 }}>
        Capturing and logging are free forever. Pro adds your pacing budget and the analysis behind it.
      </Text>

      {/* Column heads — the Pro head opens the rounded top of the rail. */}
      <View style={{ flexDirection: 'row', alignItems: 'stretch' }}>
        <View style={{ flex: 1 }} />
        <View style={{ width: FREE_W, alignItems: 'center', justifyContent: 'flex-end', paddingBottom: 12 }}>
          <Text style={{ fontSize: 11, fontWeight: '700', letterSpacing: 1, textTransform: 'uppercase', color: p.textDim }}>Free</Text>
        </View>
        <View style={{ width: PRO_W, alignItems: 'center', paddingTop: 9, paddingBottom: 12, backgroundColor: railBg, borderWidth: 1, borderBottomWidth: 0, borderColor: railEdge, borderTopLeftRadius: 16, borderTopRightRadius: 16 }}>
          <Text style={{ fontSize: 11, fontWeight: '800', letterSpacing: 1, textTransform: 'uppercase', color: p.accent }}>Pro</Text>
        </View>
      </View>

      {group('In every plan', 6)}
      {SHARED_ROWS.map((label, i) => row(label, check(false), check(true), i === 0))}

      {group('Pro upgrades', 18)}
      {PRO_ROWS.map((r, i) => row(
        r.label,
        r.freeText ? cellText(r.freeText, false) : dash,
        r.proText ? cellText(r.proText, true) : check(true),
        i === 0,
      ))}

      {/* Rail foot — rounds and closes the bottom of the Pro column. */}
      <View style={{ flexDirection: 'row', alignItems: 'stretch' }}>
        <View style={{ flex: 1, borderTopWidth: 1, borderTopColor: rowLine }} />
        <View style={{ width: FREE_W, borderTopWidth: 1, borderTopColor: rowLine }} />
        <View style={{ width: PRO_W, height: 14, backgroundColor: railBg, borderWidth: 1, borderTopWidth: 0, borderColor: railEdge, borderBottomLeftRadius: 16, borderBottomRightRadius: 16 }} />
      </View>

      {/* The sheet's scroll content already pads for the fixed footer
          (paddingBottom = footerH + 20), so no extra tail spacer here. */}
      <SheetFooter>
        <View style={{ flex: 1 }}>
          {webOnly ? <WebUpgrade /> : null}
          {!webOnly && error && !blocked ? <View style={{ marginBottom: 10 }}><StoreError text={error} /></View> : null}
          {webOnly ? null : blocked ? <StoreBlockedNotice text={blocked} /> : (
            <>
              <Pressable
                onPress={() => subscribe(monthlySku(), 'paywall')}
                disabled={purchasing}
                style={({ pressed }) => [{ height: 52, borderRadius: 14, backgroundColor: p.accent, alignItems: 'center', justifyContent: 'center' }, (pressed || purchasing) && { opacity: 0.8 }]}
              >
                <Text style={{ color: '#fff', fontSize: 15.5, fontWeight: '700' }}>{purchasing ? 'Starting…' : confirmed ? `Upgrade to Pro · ${confirmed[0]}/mo` : 'Upgrade to Pro'}</Text>
              </Pressable>
              <Text style={{ color: p.textDim, fontSize: 12, lineHeight: 18, textAlign: 'center', marginTop: 9 }}>
                {`${confirmed ? `or ${confirmed[1]}/yr · cancel anytime\n` : ''}Your journal is always yours: private, on-device, exportable.`}
              </Text>
            </>
          )}
        </View>
      </SheetFooter>
    </View>
  );
}
