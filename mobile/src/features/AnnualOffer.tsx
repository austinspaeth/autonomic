/**
 * The annual offer card — Claude Design "Longtime Free Offer".
 *
 * Raised in the Journal under the Autonomic Outlook when a free user reaches
 * day 50, day 90 or one year since install, and it STANDS there until they
 * answer it. It sells the annual sale year (`saleSku()`), the same product and
 * price the in-trial sale card sells; it used to sell a deeper half-price year
 * of its own (`PROMO_YEARLY_SKU`). The ✕ is the only thing that takes it down; the next milestone is what
 * brings it back.
 *
 * It is a NOTE, not a pitch. Everything a feature grid would say is already in
 * the paywall and the Free-vs-Pro sheet, and a user who has been here a month
 * has met those; what they have not been told is who is on the other end. So
 * the card says that in the first person and then shows two prices, and the
 * only thing it claims about the product is the one line naming what the money
 * unlocks.
 *
 * Two things it deliberately no longer does. It does not grant 24 hours of Pro:
 * an unlock that has to be spent before the card expires is a countdown wearing
 * a gift's clothes, and it made the card an errand. And it does not expire —
 * see ../lib/upsell/annual for why.
 *
 * Every number on it comes from the store: the two localized prices, the
 * discount claim derived from them, and the per-month figure divided out of the
 * yearly one. Nothing here is hardcoded from the App Store Connect setup.
 *
 * All the decisions live in src/lib/upsell/annual.ts (pure, tested); this file
 * adopts a standing card or raises a due one, then renders it.
 */
import React, { useEffect, useRef, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { Icon } from '../components/Icon';
import { useSheets } from '../components/Sheet';
import { usePalette } from '../theme';
import { hexA, mixHex } from '../lib/color';
import { historyDeps, useStateWhen } from '../store/store';
import { getInstalledAtMs, useTier } from '../store/tier';
import { saleSku, monthlySku, yearlySku, subscribe, useIap, useBillingUnavailable, useCanRaiseOffer, useConfirmedPrices } from '../store/iap';
import { StoreBlockedNotice } from './Paywall';
import { todayKey } from '../lib/dates';
import { resolveProtocol } from '../lib/scoring/day';
import { detectDownturn } from '../lib/scoring/downturn';
import { detectStrain } from '../lib/scoring/strain';
import { dueMilestone, liveOffer } from '../lib/upsell/annual';
import { discountPct } from '../lib/upsell/founder';
import { perMonth } from '../lib/upsell/price';
import { FORCE_ANNUAL_OFFER, annualMemory, noteAnnualOfferDismissed, noteAnnualOfferStarted } from '../lib/upsell/annualMemory';
import { holidayOwnsSlot } from '../lib/upsell/holidayMemory';
import { noteOfferShown, offerPacingClear } from '../lib/upsell/pacingMemory';
import { pingOfferAccepted, pingOfferDismissed, pingOfferShown } from '../store/ping';
import { profileCtx } from '../lib/scoring';

/**
 * The discount as the store's two prices actually work out. The sale year
 * sits about a third below the regular year ($39.99 vs $59.99), but the rounding and the regional
 * matrix are the store's, so the sentence says the true percentage ("half off"
 * only if a territory really does come to about half), or nothing at all when
 * the prices do not parse.
 */
function discountPhrase(pct: number | null): string {
  if (pct == null) return 'the app at the sale price';
  if (pct >= 48 && pct <= 52) return 'the app half off';
  return `the app ${pct}% off`;
}

type Plan = 'yearly' | 'monthly';

export function AnnualOfferCard() {
  const p = usePalette();
  const { purchasing, error, blocked } = useIap();
  // No store to sell through: never raised (deferred, nothing spent) and a
  // standing card is simply not drawn until billing is back. No price or
  // discount may show to somebody who cannot buy at it.
  const webOnly = useBillingUnavailable();
  const canRaise = useCanRaiseOffer();
  // Never paint a price the store has not confirmed: the card waits for the
  // products (a pop-in is accepted) rather than drawing fallback prices on a
  // phone that may turn out to have no store at all.
  const priced = useConfirmedPrices([saleSku(), yearlySku(), monthlySku()]);
  const { depth } = useSheets();
  const state = useStateWhen(historyDeps);
  const tier = useTier();
  const [plan, setPlan] = useState<Plan>('yearly');
  // A card that is ALREADY standing is a pure read, so adopt it during the first
  // render rather than in the effect below: resolving it a frame later made the
  // card pop in under the Outlook on launch and shove the rest of the Journal
  // down. Raising a NEW one still happens in the effect, since it writes MMKV.
  const [offer, setOffer] = useState<{ milestone: number } | null>(() => liveOffer(annualMemory()));

  const dismiss = () => {
    noteAnnualOfferDismissed(getInstalledAtMs());
    pingOfferDismissed('annual');
    setOffer(null);
  };

  // Adopt a standing card, or raise a due one. Ask once and then hold.
  const settled = useRef(false);
  useEffect(() => {
    if (settled.current) return;
    const now = Date.now();
    const mem = annualMemory();
    const live = liveOffer(mem);
    // Functional update so re-adopting the card seeded above is a no-op rather
    // than a fresh object identity and another render.
    if (live) { settled.current = true; setOffer((o) => o ?? live); return; }
    // 'trial' here means the 14-day install window is still running and 'pro'
    // means there is nothing to sell. Either way, don't spend a milestone — or
    // the shared clock — on them.
    if (tier !== 'free') return;
    if (!canRaise) return;                       // store not known to sell; defer
    if (depth > 0) return;                       // a sheet is open; not now
    const due = (__DEV__ && FORCE_ANNUAL_OFFER) || dueMilestone(getInstalledAtMs(), now, mem);
    if (!due) return;
    // The app raises ONE offer at a time and then goes quiet for a week
    // (../lib/upsell/pacing). Blocked defers rather than spends: the milestone
    // stays due and is raised on a later launch, exactly like the bad-day gates
    // below. Asked only here, on the raise path — a card already standing was
    // adopted above and must not be retired by the clock it set itself.
    if (!offerPacingClear(now)) return;
    // The dated Black Friday window owns the slot (../lib/upsell/holiday). It
    // cannot be moved and it sells the same product this card does, so the
    // milestone waits for it rather than being spent.
    if (holidayOwnsSlot(now)) return;
    // Never raise it on a day the user is already having a bad time. The
    // milestone is not spent, so it lands on a calmer open instead.
    if (state.settings.crashAlert?.lastFired === todayKey()) return;
    if (detectDownturn(state.days, todayKey(), profileCtx(state.profile),
      resolveProtocol(state.settings.protocol), state.customTypes)) return;
    // Same for the warning card's other detector: a caution on the Journal and
    // an ask for money under it is exactly the pairing to avoid.
    if (detectStrain(state.days, todayKey(), profileCtx(state.profile))) return;

    settled.current = true;
    noteAnnualOfferStarted(due, now);
    noteOfferShown('annual', now);
    setOffer({ milestone: due });
  }, [tier, depth, state, canRaise]);

  // Shown: the moment there is a standing card and this component is rendering
  // it — whether it was raised just now or adopted from an earlier launch, since
  // from the reader's side those are the same event. Capped per Eastern day in
  // the store, so re-entering the Journal all day counts once. Not for a
  // subscriber: the card returns null for 'pro' below, and a counter that says
  // an offer was shown to somebody who never saw it is worse than no counter.
  useEffect(() => { if (offer && tier !== 'pro' && !webOnly) pingOfferShown('annual'); }, [offer, tier, webOnly]);

  // The offer converted (or an entitlement arrived from a restore on another
  // device): there is nothing left to sell, so the card goes rather than sitting
  // in front of a paying subscriber. It is not dismissed — nothing was answered
  // — so the milestone memory is left exactly as it is.
  // The Black Friday window TAKES PRECEDENCE, and that reaches a card already
  // STANDING here — which is the one case the shared clock cannot, since a
  // standing card renders from its own memory and never asks it again. Nothing
  // is answered and no memory is touched: the milestone is exactly where it was
  // when the window opened, and the card returns on the Tuesday.
  if (!offer || tier === 'pro' || webOnly || holidayOwnsSlot()) return null;

  if (!priced) return null;
  const [promo, full, month] = priced;
  const pct = discountPct(promo, full);
  const each = perMonth(promo, true);
  const about = perMonth(promo, false);
  const body = mixHex(p.text, p.textDim, 0.55);

  const planRow = (
    which: Plan,
    title: string,
    price: string,
    per: string,
    note: string,
    tail: string | null,
    badge?: string,
  ) => {
    const on = plan === which;
    return (
      <Pressable
        onPress={() => setPlan(which)}
        style={({ pressed }) => [{
          borderWidth: on ? 1.5 : 1,
          borderColor: on ? p.accent : hexA(p.text, 0.08),
          borderRadius: 18, backgroundColor: p.bg, padding: 15,
          marginBottom: 10, marginTop: badge ? 9 : 0,
        }, pressed && { opacity: 0.85 }]}
      >
        {/* The badge rides ON the border, which is why the row above it carries
            the margin rather than this view carrying a negative one. */}
        {badge ? (
          <View style={{ position: 'absolute', top: -9, left: 15, backgroundColor: p.accent, borderRadius: 999, paddingHorizontal: 9, paddingVertical: 3 }}>
            <Text style={{ color: '#fff', fontSize: 10, fontWeight: '800', letterSpacing: 1 }}>{badge}</Text>
          </View>
        ) : null}
        <View style={{ flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between', gap: 10, marginBottom: 4 }}>
          <Text style={{ fontSize: 15, fontWeight: '700', color: p.text }}>{title}</Text>
          <View style={{ flexDirection: 'row', alignItems: 'baseline', gap: 6 }}>
            <Text style={{ fontSize: 24, fontWeight: '700', color: p.text, fontVariant: ['tabular-nums'] }}>{price}</Text>
            <Text style={{ fontSize: 12.5, color: p.textDim }}>{per}</Text>
          </View>
        </View>
        <View style={{ flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between', gap: 10 }}>
          <Text style={{ flexShrink: 1, fontSize: 12.5, fontWeight: on ? '600' : '400', color: on ? mixHex('#ffffff', p.accent, 0.42) : p.textDim }}>{note}</Text>
          {tail ? <Text style={{ fontSize: 12.5, color: p.textDim }}>{tail}</Text> : null}
        </View>
      </Pressable>
    );
  };

  return (
    <View style={{
      borderWidth: 1, borderColor: hexA(p.text, 0.08), borderRadius: 22,
      backgroundColor: p.sunk, marginBottom: 12, paddingHorizontal: 17, paddingTop: 18, paddingBottom: 17,
    }}>
      {/* Full-size ✕ in its own 44pt target, as on the in-trial sale card —
          the two cards share a slot and must not wear two different dismissals. */}
      <Pressable
        onPress={dismiss}
        hitSlop={6}
        style={({ pressed }) => [
          { position: 'absolute', top: 4, right: 4, width: 44, height: 44, borderRadius: 22, alignItems: 'center', justifyContent: 'center', zIndex: 1 },
          pressed && { opacity: 0.6 },
        ]}
      >
        <Icon name="x" size={20} color={p.textDim} strokeWidth={2.4} />
      </Pressable>

      <Text style={{ fontSize: 15, fontWeight: '800', letterSpacing: 1.2, color: p.textDim, marginBottom: 15, marginRight: 44 }}>
        FROM THE DEVELOPER
      </Text>

      <Text style={{ fontSize: 15, lineHeight: 24, color: body, marginBottom: 14 }}>
        {"There is no company behind this app. It is one person, six kids, and a condition I've been fighting for 4 years. No team, no investors. Pro is the only thing keeping it alive, and I would love your support."}
      </Text>

      <Text style={{ fontSize: 15, lineHeight: 24, color: body, marginBottom: 18 }}>
        {`I'm offering ${discountPhrase(pct)}${about ? `, about ${about} a month,` : ','} so you can finally see your full history, trends and pacing budget.`}
      </Text>

      {planRow('yearly', 'Yearly', promo, '/yr',
        pct ? `${pct}% off for as long as you stay` : 'The sale price, for as long as you stay',
        each ? `${each}/mo` : null, 'BEST VALUE')}
      {planRow('monthly', 'Monthly', month, '/mo', 'Full price, leave whenever', null)}

      {/* No button when the store has told us this device can never complete a
          purchase: the tap would fire `oac` and then die in loadProducts before
          requestPurchase, recording an offer as accepted that could not convert. */}
      {blocked ? (
        <View style={{ marginTop: 7 }}><StoreBlockedNotice text={blocked} /></View>
      ) : (
        <Pressable
          onPress={() => {
            pingOfferAccepted('annual');
            subscribe(plan === 'yearly' ? saleSku() : monthlySku(), 'annual');
          }}
          disabled={purchasing}
          style={({ pressed }) => [
            { height: 52, borderRadius: 15, backgroundColor: p.accent, alignItems: 'center', justifyContent: 'center', marginTop: 7 },
            (pressed || purchasing) && { opacity: 0.8 },
          ]}
        >
          <Text style={{ color: '#fff', fontSize: 16, fontWeight: '700' }}>
            {purchasing ? 'Starting…' : `Continue with ${plan}`}
          </Text>
        </Pressable>
      )}

      {/* A store failure has to be said out loud here, or the button just
          flashes "Starting…" and reverts (see src/store/iap.ts). */}
      {error && !blocked ? (
        <Text style={{ color: '#d63b3b', fontSize: 12, lineHeight: 17, textAlign: 'center', marginTop: 9 }}>{error}</Text>
      ) : null}

      {/* The second half of this line is the promise the card is standing on: the
          free tier is not being taken away, and saying so is what keeps the note
          above from reading as a threat. */}
      <Text style={{ fontSize: 12.5, color: p.textDim, textAlign: 'center', marginTop: 10 }}>
        Cancel anytime · free plan stays free
      </Text>
    </View>
  );
}
