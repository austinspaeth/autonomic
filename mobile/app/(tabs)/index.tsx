import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Platform, Pressable, RefreshControl, type ScrollViewInstance, Text, useWindowDimensions, View } from 'react-native';
import Animated, { Easing, Extrapolation, interpolate, useAnimatedScrollHandler, useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';
import { Screen, headerHeight } from '../../src/components/Header';
import { BrandMark, brandMarkWidth, Icon } from '../../src/components/Icon';
import { HangingSpider } from '../../src/components/Halloween';
import { useHalloween } from '../../src/store/seasonal';
import { HeaderBrand, HeaderCog } from '../../src/features/HeaderChrome';
import { useSheets } from '../../src/components/Sheet';
import { useHeardFromPrompt } from '../../src/features/HeardFrom';
import { DaySummary } from '../../src/features/DaySummary';
import { JournalSections } from '../../src/features/JournalSections';
import { useCaptureDeepLink } from '../../src/features/forms';
import { Calendar } from '../../src/features/Calendar';
import { requestHealthUpdateCheck } from '../../src/features/HealthUpdates';
import { refreshDayLoad, refreshDayLoadOnFocus } from '../../src/store/budget';
import { usePalette } from '../../src/theme';
import { fmtDateLong, todayKey } from '../../src/lib/dates';
import { getCurrentKey, registerJournalScroller, setCurrentKey, shiftCurrent, useCurrentKey } from '../../src/store/nav';
import { useFocusEffect } from 'expo-router';
import { useHeaderTop, useNavLayout } from '../../src/store/fold';
import { sceneWidth } from '../../src/lib/fold';

// Date changes echo the tab-switch motion (TAB_TRANSITION in _layout.tsx) but
// run it strictly in sequence so the two days never overlap: the current day
// fades while sliding fully off toward the direction you left (forward in
// time = leftward, like moving to a tab on the right); only once it's gone
// does the content swap; and the new day slides in from the opposite side
// only after its tree has mounted and laid out (so the slide-in is never
// fighting a heavy render).
// How far a day slides, as a share of the scene. Derived from the LIVE width
// inside the component, never cached at module load: a folding iPhone resizes
// the app between its two displays mid-session.
const SHIFT_SHARE = 0.32;
const TIMING = { duration: 190, easing: Easing.out(Easing.cubic) };

// Pull-to-check: dragging this far past the top asks the health-update pill
// to run a check (it ignores the request while it or its card is showing).
const PULL_TRIGGER = 90;
// The pull graphic — the brand heartbeat squiggle, whose red fill sweeps
// left → right with the pull and completes exactly when the check arms.
const MARK_H = 26;
const MARK_W = brandMarkWidth(MARK_H);
// Content top padding inside Screen (its `contentPadding` default) — the pull
// gap at drag distance d spans from the header bottom to `PULL_PAD + d` below.
const PULL_PAD = 16;

const DayContent = React.memo(function DayContent({ dk }: { dk: string }) {
  return (
    <>
      <DaySummary dk={dk} />
      <JournalSections dk={dk} />
    </>
  );
});

/** The pacing budget's half of pull-to-refresh. Forced, because the gesture is
 *  the user asking for it and the staleness window is for the automatic
 *  checks. */
const pullBudget = () => { void refreshDayLoad(undefined, { force: true }); };

export default function JournalScreen() {
  const p = usePalette();
  const dk = useCurrentKey();
  const { openSheet, depth } = useSheets();
  const isToday = dk === todayKey();
  const halloween = useHalloween();
  // Home-screen widgets' Start HRV buttons land here (autonomic://?capture=hrv).
  useCaptureDeepLink();
  // "How did you hear about Autonomic?", once per install: raised here because
  // only the Journal knows it is the screen being looked at.
  useHeardFromPrompt();
  // Arriving on the Journal is the moment the pacing strip is actually looked
  // at. AppState alone does not see it: coming back from Progress foregrounds
  // nothing, and the bar would carry whatever the last tick left it with.
  useFocusEffect(useCallback(() => { refreshDayLoadOnFocus(); }, []));

  // Coming back to the app lands on today, not on whichever past day was being
  // browsed when it was left. Only a real trip to the BACKGROUND counts:
  // pulling down Control Center or a system alert passes through 'inactive'
  // and should not throw away the day being read. A sheet left open is a task
  // in progress (a back-dated entry form writes to its own day either way), so
  // the day beneath it is left alone rather than swapped out under the card.
  const depthRef = useRef(depth);
  depthRef.current = depth;
  useEffect(() => {
    let wasBackground = false;
    const sub = AppState.addEventListener('change', (s) => {
      if (s === 'background') { wasBackground = true; return; }
      if (s !== 'active' || !wasBackground) return;
      wasBackground = false;
      if (depthRef.current > 0) return;
      const t = todayKey();
      if (getCurrentKey() !== t) setCurrentKey(t);
    });
    return () => sub.remove();
  }, []);

  // Content renders `shownDk`, which trails `dk` by one out-animation.
  const [shownDk, setShownDk] = useState(dk);
  const scrollRef = useRef<ScrollViewInstance>(null);

  // ---- pull-to-check (health updates) ----
  // iOS: ride the native bounce — the brand mark fades/scales in under the
  // header as you pull, and releasing past the threshold fires the check.
  // Android: no negative overscroll, so a plain RefreshControl (accent-tinted)
  // does the gesture; the pill takes over as the real progress UI.
  // Seeded to the header's exact height rather than 0: the pull graphic is
  // anchored to it and Android's RefreshControl offsets by it, both of which
  // would sit under the header on the first gesture after launch.
  const headerTop = useHeaderTop();
  const [headerH, setHeaderH] = useState(() => headerHeight(headerTop));
  const pullY = useSharedValue(0);
  const pullScroll = useAnimatedScrollHandler({
    onScroll: (e) => { pullY.value = e.contentOffset.y; },
    onEndDrag: (e) => {
      if (e.contentOffset.y <= -PULL_TRIGGER) { scheduleOnRN(requestHealthUpdateCheck); scheduleOnRN(pullBudget); }
    },
  });
  // The graphic is anchored at the header's bottom edge and counter-translated
  // so it stays vertically centered in the gap the pull opens — always BELOW
  // the fixed header, never hidden behind it.
  const pullWrapStyle = useAnimatedStyle(() => {
    const d = Math.max(0, -pullY.value);
    const inGap = Math.max(2, (PULL_PAD + d - MARK_H) / 2);
    return {
      opacity: interpolate(d, [8, 44], [0, 1], Extrapolation.CLAMP),
      transform: [
        { translateY: inGap - d },
        // A small pop the moment the pull is far enough to arm the check.
        { scale: interpolate(d, [PULL_TRIGGER - 1, PULL_TRIGGER + 24], [1, 1.12], Extrapolation.CLAMP) },
      ],
    };
  });
  // Red fill sweeping across the squiggle: a clipped copy of the mark whose
  // width tracks the pull, reaching the squiggle's end exactly at the trigger.
  const pullFillStyle = useAnimatedStyle(() => {
    const d = Math.max(0, -pullY.value);
    return { width: interpolate(d, [8, PULL_TRIGGER], [0, MARK_W], Extrapolation.CLAMP) };
  });
  const [refreshing, setRefreshing] = useState(false);
  const androidRefresh = () => {
    setRefreshing(true);
    requestHealthUpdateCheck();
    pullBudget();
    // The spinner only acknowledges the gesture — the pill shows real progress.
    setTimeout(() => setRefreshing(false), 700);
  };
  // The scene's own width: beside the open folding iPhone's sidebar it is
  // narrower than the window (src/lib/fold.ts).
  const navLayout = useNavLayout();
  const SHIFT = Math.round(sceneWidth(navLayout, useWindowDimensions()) * SHIFT_SHARE);
  const tx = useSharedValue(0);
  const fade = useSharedValue(1);
  // True between the swap commit and the new day's first layout; the
  // in-animation waits on it so it never starts while the tree is mounting.
  const pendingIn = useRef(false);

  // Section y-coords are relative to the day content, which sits 16px into the
  // scroll content below the header inset the header also overlays — so the
  // section lands just under the header with a small breathing gap.
  useEffect(() => {
    registerJournalScroller((y) => scrollRef.current?.scrollTo({ y: y + 4, animated: true }));
    return () => registerJournalScroller(null);
  }, []);

  // Phase 2 — runs when the out-animation completes: swap the content while
  // it's invisible, pre-positioned on the incoming side.
  const swap = useCallback((next: string, dir: number) => {
    tx.value = dir * SHIFT;
    fade.value = 0;
    pendingIn.current = true;
    setShownDk(next);
    scrollRef.current?.scrollTo({ y: 0, animated: false });
  }, [tx, fade, SHIFT]);

  // Phase 3 — the swapped-in day's first layout (keyed by dk, so it always
  // remounts): the new tree is rendered and sized, slide it in now.
  const onIncomingLayout = useCallback(() => {
    if (!pendingIn.current) return;
    pendingIn.current = false;
    tx.value = withTiming(0, TIMING);
    fade.value = withTiming(1, TIMING);
  }, [tx, fade]);

  // Phase 1 — a date change starts the out-animation.
  useEffect(() => {
    // Android (often slower hardware): skip the slide choreography entirely
    // and swap the day in a single commit — the animation frames cost more
    // than they're worth there. iOS keeps the full sequence.
    if (Platform.OS === 'android') {
      if (dk !== shownDk) {
        setShownDk(dk);
        scrollRef.current?.scrollTo({ y: 0, animated: false });
      }
      return;
    }
    if (dk === shownDk) {
      // Rapid taps landed back on the day already shown mid-flight: if it's
      // not waiting on a fresh mount, just animate it back into place.
      if (!pendingIn.current) {
        tx.value = withTiming(0, TIMING);
        fade.value = withTiming(1, TIMING);
      }
      return;
    }
    const dir = dk > shownDk ? 1 : -1;
    tx.value = withTiming(-dir * SHIFT, TIMING);
    // A restart mid-flight cancels this callback (finished=false), so only
    // the final out-animation performs the swap.
    fade.value = withTiming(0, TIMING, (finished) => {
      if (finished) scheduleOnRN(swap, dk, dir);
    });
  }, [dk, shownDk, swap, tx, fade, SHIFT]);

  const slideStyle = useAnimatedStyle(() => ({
    opacity: fade.value,
    transform: [{ translateX: tx.value }],
  }));
  // The date label rides the same shared values as the content — identical
  // phases and timing, just a much smaller travel so it reads inside the
  // button — and renders `shownDk`, so the text swaps when the content does.
  const labelStyle = useAnimatedStyle(() => ({
    opacity: fade.value,
    transform: [{ translateX: tx.value * (24 / SHIFT) }],
  }));

  return (
    <Screen
      // The date picker is narrow and centred: it never reaches the open
      // folding iPhone's status bar corner, so it stays centred.
      headerCentered
      scrollRef={scrollRef}
      onScroll={Platform.OS === 'ios' ? pullScroll : undefined}
      onHeaderHeight={setHeaderH}
      refreshControl={Platform.OS === 'android'
        ? <RefreshControl refreshing={refreshing} onRefresh={androidRefresh} colors={[p.accent]} progressBackgroundColor={p.surface} progressViewOffset={headerH} />
        : undefined}
      header={
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 10, paddingHorizontal: 16 }}>
          <HeaderBrand />
          <View style={{ flex: 1, maxWidth: 300 }}>
            {/* One capsule: the two chevrons are round buttons inset a few
                points inside its ends, each on its own fill. */}
            <View style={{ flexDirection: 'row', alignItems: 'center', height: 44, padding: 3, backgroundColor: p.surface, borderColor: p.border, borderWidth: 1, borderRadius: 999, overflow: 'hidden' }}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Previous day"
                onPress={() => shiftCurrent(-1)}
                style={({ pressed }) => ({ width: 36, height: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center', backgroundColor: pressed ? p.border : p.surface2 })}
              >
                {/* Nudged toward the point: a chevron is seen as the triangle it
                    outlines, whose centre sits toward the open side, so a
                    geometrically centred one looks pushed off its circle. */}
                <View style={{ transform: [{ translateX: -1 }] }}><Icon name="chevronLeft" size={18} color={p.text} strokeWidth={2.4} /></View>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Pick a day"
                onPress={() => openSheet((c) => <Calendar current={getCurrentKey()} onPick={setCurrentKey} controls={c} />, { fitContent: true })}
                style={{ flex: 1, alignSelf: 'stretch', justifyContent: 'center', paddingHorizontal: 10, overflow: 'hidden' }}
              >
                <Animated.View style={labelStyle}>
                  <Text numberOfLines={1} style={{ color: shownDk === todayKey() ? p.accent : p.text, fontSize: 17, fontWeight: '600', textAlign: 'center' }}>{fmtDateLong(shownDk)}</Text>
                </Animated.View>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Next day"
                disabled={isToday}
                onPress={() => shiftCurrent(1)}
                style={({ pressed }) => ({ width: 36, height: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center', backgroundColor: pressed ? p.border : p.surface2 })}
              >
                <View style={{ opacity: isToday ? 0.3 : 1, transform: [{ translateX: 1 }] }}><Icon name="chevronRight" size={18} color={p.text} strokeWidth={2.4} /></View>
              </Pressable>
            </View>
            {/* Halloween week: hangs just inside the pill's right corner. */}
            {halloween ? <View pointerEvents="none" style={{ position: 'absolute', top: 0, right: 22 }}><HangingSpider top={-14} left={0} /></View> : null}
          </View>
          <HeaderCog />
        </View>
      }
    >
      {Platform.OS === 'ios' ? (
        // The pull graphic: a dim brand squiggle that the accent red fills
        // left → right as you pull (an overflow-hidden copy on top whose
        // width rides the drag); fully red = far enough to trigger the check.
        <Animated.View pointerEvents="none" style={[{ position: 'absolute', top: headerH, left: 0, right: 0, alignItems: 'center' }, pullWrapStyle]}>
          <View style={{ width: MARK_W, height: MARK_H }}>
            <BrandMark size={MARK_H} color={p.border} />
            <Animated.View style={[{ position: 'absolute', top: 0, left: 0, bottom: 0, overflow: 'hidden' }, pullFillStyle]}>
              <BrandMark size={MARK_H} color={p.accent} />
            </Animated.View>
          </View>
        </Animated.View>
      ) : null}
      <Animated.View key={shownDk} onLayout={onIncomingLayout} style={slideStyle}>
        <DayContent dk={shownDk} />
      </Animated.View>
    </Screen>
  );
}
