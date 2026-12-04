import React, { useEffect, useRef, useState } from 'react';
import { Animated as RNAnimated, Dimensions, Easing, Platform, Pressable, Text, useWindowDimensions, View } from 'react-native';
import { useIsFocused } from 'expo-router';
import { Tabs, type BottomTabBarProps } from 'expo-router/js-tabs';
import { BlurView } from 'expo-blur';
import Animated, { Easing as REasing, useAnimatedStyle, useSharedValue, withSpring, withTiming } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { BrandMark, brandMarkWidth, Icon, IconName } from '../../src/components/Icon';
import { ChristmasMark } from '../../src/components/Christmas';
import { TurkeyMark } from '../../src/components/TurkeyMark';
import { PUMPKIN } from '../../src/lib/seasonal';
import { useChristmas, useHalloween, useThanksgiving } from '../../src/store/seasonal';
import { useToast } from '../../src/components/Toast';
import { HeaderRule, headerHeight } from '../../src/components/Header';
import { navBarCover, useSheets } from '../../src/components/Sheet';
import { MenuSheet } from '../../src/features/Settings';
import { GRADE_COLORS, usePalette } from '../../src/theme';
import { useInsightsUnseen } from '../../src/store/insightsBadge';
import { useAccessGrant, useTier } from '../../src/store/tier';
import { RailBar, SideNav, SolidCog, usePlanStatus } from '../../src/features/FoldNav';
import { currentSceneWidth, useHeaderTop, useNavLayout } from '../../src/store/fold';
import { noteCrumb } from '../../src/lib/diagnostics/breadcrumbs';
import { markSlotWidth, navMarkFits } from '../../src/lib/navMarkFit';

/**
 * The Journal is where the app opens, always.
 *
 * Without this the initial tab is whatever the router resolves the launch URL
 * to, which in a dev client is not always `/` — and landing a cold start on
 * Insights is both wrong and expensive (it is the one tab that builds a report
 * before it can paint).
 */
export const unstable_settings = { initialRouteName: 'index' };

const TABS: { name: string; label: string; icon: IconName }[] = [
  { name: 'index', label: 'Journal', icon: 'clipboard' },
  { name: 'analysis', label: 'Progress', icon: 'chart' },
  { name: 'insights', label: 'Insight', icon: 'ai' },
];

const PAD = 5; // bar inner padding; the highlight pill is inset by this top/bottom
// Minimum breathing room between the floating bar and the screen edges.
const BAR_GUTTER = 12;
// Room the 20pt brand mark takes in the bar's row (every seasonal mark is laid
// out at the same width). Kept in step with the mark Pressable's style below.
const MARK_SLOT_W = markSlotWidth(brandMarkWidth(20));
// Slight elastic bounce (damping ratio ~0.7) — a soft overshoot, not springy.
const SPRING = { damping: 19, stiffness: 210, mass: 1 };

// Directional cross-slide between tabs: the outgoing view fades and pushes off
// toward the tab you left; the incoming view fades in from the opposite side.
// react-navigation feeds each scene a signed `progress` (0 = focused; +1 / -1
// for tabs after / before the active one), so the sign already encodes direction.
// Read at the moment of use, never cached at module load: the window is not a
// constant any more (a folding iPhone resizes the app between its two displays
// mid-session), and a width captured at launch would slide scenes by the wrong
// distance for the rest of the process.
const shiftFor = (width: number) => Math.round(width * 0.32);
// Beside the folding iPhone's sidebar the scenes are narrower than the window,
// and they slide by a share of their own width (src/store/fold).
const windowShift = () => shiftFor(currentSceneWidth() ?? Dimensions.get('window').width);
const TAB_TRANSITION = {
  animation: 'shift' as const,
  transitionSpec: {
    animation: 'timing' as const,
    config: { duration: 190, easing: Easing.out(Easing.cubic) },
  },
  sceneStyleInterpolator: ({ current }: { current: { progress: RNAnimated.Value } }) => ({
    sceneStyle: {
      opacity: current.progress.interpolate({ inputRange: [-1, 0, 1], outputRange: [0, 1, 0] }),
      transform: [{
        translateX: current.progress.interpolate({ inputRange: [-1, 0, 1], outputRange: [-windowShift(), 0, windowShift()] }),
      }],
    },
  }),
};

// ---- Android staged tab transition ----
// iOS runs TAB_TRANSITION above natively: both scenes cross-slide at once. On
// Android (often budget hardware) animating two full chart trees concurrently
// is what made tab switches take seconds, so the navigator keeps
// `animation: 'none'` (the scene swap is one instant commit) and the same
// motion is staged around it in strict sequence: the outgoing scene fades and
// slides off toward the tab you left, the scenes swap while nothing is
// visible, then the incoming scene (already rendered — lazy: false) slides in
// from the opposite side. Only one tree animates at a time, and the swap
// commit can never stutter a visible frame.
const SCENE_TIMING = { duration: 160, easing: REasing.out(REasing.cubic) };
// Every mounted scene's fx listener; the tab bar broadcasts a signed direction
// (+1 = moving to a tab on the right), or 0 to cancel back into place.
const sceneFx = new Set<(dir: number) => void>();
// True between the out-animation and the incoming scene gaining focus.
let scenePendingIn = false;
let sceneNavTimer: ReturnType<typeof setTimeout> | null = null;

/** Per-scene wrapper, installed Android-only via the navigator's
 *  `screenLayout`. Focused scene: animates out on a broadcast (or back in on a
 *  cancel). Hidden scenes: snap to the incoming-side pose so the swap can't
 *  flash, then slide in on gaining focus. */
function AndroidSceneFx({ children }: { children: React.ReactNode }) {
  const focused = useIsFocused();
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  const tx = useSharedValue(0);
  const fade = useSharedValue(1);
  useEffect(() => {
    const onFx = (dir: number) => {
      if (focusedRef.current) {
        tx.value = withTiming(dir === 0 ? 0 : -dir * windowShift(), SCENE_TIMING);
        fade.value = withTiming(dir === 0 ? 1 : 0, SCENE_TIMING);
      } else if (dir !== 0) {
        tx.value = dir * windowShift();
        fade.value = 0;
      }
    };
    sceneFx.add(onFx);
    return () => { sceneFx.delete(onFx); };
  }, [tx, fade]);
  // Gaining focus: slide in if the tab bar staged this switch; snap into place
  // otherwise (hardware back navigates tabs without going through the bar).
  useEffect(() => {
    if (!focused) return;
    if (scenePendingIn) {
      scenePendingIn = false;
      tx.value = withTiming(0, SCENE_TIMING);
      fade.value = withTiming(1, SCENE_TIMING);
    } else {
      tx.value = 0;
      fade.value = 1;
    }
  }, [focused, tx, fade]);
  const style = useAnimatedStyle(() => ({ opacity: fade.value, transform: [{ translateX: tx.value }] }));
  return <Animated.View style={[{ flex: 1 }, style]}>{children}</Animated.View>;
}

function FloatingTabBar({ state, navigateToTab }: BottomTabBarProps) {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const { openSheet } = useSheets();
  const insightsUnseen = useInsightsUnseen();
  const tabRoutes = state.routes.filter((r) => TABS.some((t) => t.name === r.name));
  const { width: winW, fontScale } = useWindowDimensions();

  // The bar sizes to its content, so a narrow phone — or an OS text size large
  // enough to widen the tab labels — can push it past the screen. `maxWidth`
  // below pins it to the available width, at which point the row's children
  // (none of them shrinkable) overflow and the shell clips the cog off the
  // edge. The brand mark is the only thing in the bar that does nothing, so
  // it's what gives way, keeping every control reachable.
  //
  // The decision is navMarkFits (src/lib/navMarkFit.ts): the tabs and the cog
  // are measured as ONE block whose width does not depend on whether the mark
  // is mounted, the mark's slot is a constant, and the sum is compared with the
  // space the shell can have. It used to be read off the row the mark sits in
  // and LATCHED once false; hiding the mark shrank that row, so nothing could
  // ever say it fitted again, and one stray layout pass mid-session (a sheet
  // closing, a resume) hid it until a cold start. Now every layout re-asks, in
  // both directions, and a real overflow (large text) clears by itself.
  const avail = winW - BAR_GUTTER * 2;
  const [rowW, setRowW] = useState(0);
  const [controlsW, setControlsW] = useState(0);
  const markFits = navMarkFits({ avail, border: 2, pad: PAD, controlsW, slotW: MARK_SLOT_W });
  useEffect(() => {
    if (!markFits) noteCrumb(`nav:markHidden:${Math.round(avail)}:${Math.round(controlsW)}:${fontScale.toFixed(2)}`);
  }, [markFits, avail, controlsW, fontScale]);
  const activeIndex = Math.max(0, tabRoutes.findIndex((r) => state.routes.indexOf(r) === state.index));
  // Which tab the user is on, for the crash context trail (lib/diagnostics/crumbs).
  const activeName = tabRoutes[activeIndex]?.name;
  useEffect(() => {
    const label = TABS.find((t) => t.name === activeName)?.label ?? activeName ?? '?';
    noteCrumb(`tab:${label.toLowerCase()}`);
  }, [activeName]);

  // Android staging: the pill (and icon tint) moves the moment a tab is
  // pressed, while navigation state only advances after the out-animation —
  // so the highlight follows an optimistic index until the two agree.
  const [optimistic, setOptimistic] = useState<number | null>(null);
  const shownIndex = Platform.OS === 'android' && optimistic != null ? optimistic : activeIndex;
  useEffect(() => {
    if (optimistic != null && optimistic === activeIndex) setOptimistic(null);
  }, [optimistic, activeIndex]);

  const pressTab = (routeKey: string, i: number) => {
    if (Platform.OS !== 'android') { navigateToTab(routeKey); return; }
    if (i === shownIndex) return;            // already there (or already heading there)
    const dir = i > shownIndex ? 1 : -1;
    setOptimistic(i);
    if (sceneNavTimer) { clearTimeout(sceneNavTimer); sceneNavTimer = null; }
    if (i === activeIndex) {
      // Mid-flight return to the scene still on screen: cancel the pending
      // switch and slide it back into place.
      scenePendingIn = false;
      sceneFx.forEach((l) => l(0));
      return;
    }
    scenePendingIn = true;
    sceneFx.forEach((l) => l(dir));
    // Navigate once the outgoing scene is fully off; the incoming scene's
    // focus effect (AndroidSceneFx) runs the slide-in.
    sceneNavTimer = setTimeout(() => { sceneNavTimer = null; navigateToTab(routeKey); }, SCENE_TIMING.duration + 20);
  };

  // Measured per-tab geometry drives the sliding highlight pill.
  const [layouts, setLayouts] = useState<{ x: number; w: number }[]>([]);
  const pillX = useSharedValue(0);
  const pillW = useSharedValue(0);
  useEffect(() => {
    const l = layouts[shownIndex];
    if (!l) return;
    if (pillW.value === 0) { pillX.value = l.x; pillW.value = l.w; } // first measure: snap
    else { pillX.value = withSpring(l.x, SPRING); pillW.value = withSpring(l.w, SPRING); }
    // Shared values are stable refs whose `.value` is deliberately mutated here;
    // listing them would only re-run this on a geometry change it just caused.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shownIndex, layouts]);
  const pillStyle = useAnimatedStyle(() => ({ transform: [{ translateX: pillX.value }], width: pillW.value }));

  // The plan tab hangs BELOW the bar, into the space the bar already floats
  // over, so no screen's bottom padding moves. Only a phone with too little
  // inset for it to clear the edge lifts the bar, and only by the shortfall.
  const tier = useTier();
  // Nor does anyone let in with an access code: the tab is a footnote that
  // sells, and a "Keep it" link under a gift of 999 days is a nag.
  const gifted = useAccessGrant();
  const showPlan = tier !== 'pro' && !gifted;
  const halloween = useHalloween();
  const thanksgiving = useThanksgiving();
  const christmas = useChristmas();
  const greeting = christmas ? 'Merry Christmas & Happy New Year :)' : thanksgiving ? 'Gobble gobble! Happy Thanksgiving! 🦃' : 'Happy Halloween 🎃';
  const toast = useToast();
  const [rowH, setRowH] = useState(0);
  const lift = showPlan ? Math.max(0, PLAN_TAB_H + PLAN_EDGE_GAP - 12 - insets.bottom) : 0;

  // The folding iPhone (src/lib/fold.ts): a vertical rail in the closed
  // phone's strip, or a column on the open phone in landscape. Same tabs, same
  // press handler; only where they are drawn changes.
  const layout = useNavLayout();
  if (layout.kind !== 'bar') {
    const items = tabRoutes.map((route) => {
      const tab = TABS.find((t) => t.name === route.name)!;
      return { key: route.key, label: tab.label, icon: tab.icon, badge: tab.name === 'insights' && insightsUnseen };
    });
    const nav = {
      items,
      active: shownIndex,
      onPress: (i: number) => pressTab(tabRoutes[i].key, i),
      onSettings: () => openSheet((c) => <MenuSheet controls={c} />),
    };
    // The same mark the bottom bar leads with, seasonal variants and their
    // greeting included, stacked at the top of the rail.
    const brand = (
      <Pressable
        disabled={!halloween && !thanksgiving && !christmas}
        onPress={() => toast(greeting, 3000)}
        hitSlop={8}
      >
        {christmas ? <ChristmasMark size={18} /> : thanksgiving
          ? <TurkeyMark width={brandMarkWidth(18)} />
          : <BrandMark size={18} color={halloween ? PUMPKIN : undefined} />}
      </Pressable>
    );
    return layout.kind === 'rail'
      ? <RailBar {...nav} edge={layout.edge} strip={layout.width} brand={brand} />
      : <SideNav {...nav} width={layout.width} />;
  }

  const cover = navBarCover(insets.bottom);
  return (
    <>
    {/* Three-button navigation: nothing scrolls behind the system buttons. */}
    {cover > 0 ? <View pointerEvents="none" style={{ position: 'absolute', left: 0, right: 0, bottom: 0, height: cover, backgroundColor: p.bg }} /> : null}
    <View pointerEvents="box-none" style={{ position: 'absolute', bottom: insets.bottom + 12 + lift - (showPlan ? PLAN_TAB_H : 0), left: 0, right: 0, alignItems: 'center' }}>
      <View style={{ zIndex: 2, elevation: 8 }}>
      <BarShell maxWidth={avail}>
      <View
        onLayout={(e) => {
          const { width, height } = e.nativeEvent.layout;
          setRowW((w) => (w === width ? w : width));
          setRowH((h) => (h === height ? h : height));
        }}
        style={{ flexDirection: 'row', alignItems: 'center', gap: 2, padding: PAD, backgroundColor: Platform.OS === 'ios' ? 'rgba(6,6,9,0.82)' : '#0a0a0e' }}
      >
        {markFits ? (
          <Pressable
            disabled={!halloween && !thanksgiving && !christmas}
            onPress={() => toast(greeting, 3000)}
            hitSlop={8}
            style={{ paddingLeft: 8, paddingRight: 6, marginRight: 8, justifyContent: 'center' }}
          >
            {/* Thanksgiving week wears the turkey: the same mark, with a
                feather fan behind it. Asked for at the BRAND MARK'S OWN WIDTH,
                so the bar's layout — and MARK_SLOT_W, which navMarkFits adds
                for the mark — is identical in and out of the week. */}
            {christmas ? <ChristmasMark size={20} /> : thanksgiving
              ? <TurkeyMark width={brandMarkWidth(20)} />
              : <BrandMark size={20} color={halloween ? PUMPKIN : undefined} />}
          </Pressable>
        ) : null}
        {/* The tabs and the cog, as ONE measured block (navMarkFits): its
            width is the same with or without the mark beside it. Its children
            don't shrink, so it reports its full width even while the shell
            clips it. The highlight pill lives in here too, so its x and the
            tabs' measured x share one origin. */}
        <View
          onLayout={(e) => {
            const w = e.nativeEvent.layout.width;
            setControlsW((prev) => (prev === w ? prev : w));
          }}
          style={{ flexDirection: 'row', alignItems: 'center', gap: 2, flexShrink: 0 }}
        >
        {/* Sliding highlight pill sits behind the tabs. */}
        <Animated.View
          pointerEvents="none"
          style={[{ position: 'absolute', top: 0, bottom: 0, left: 0, borderRadius: 999, backgroundColor: p.dark ? 'rgba(255,255,255,0.14)' : 'rgba(0,0,0,0.07)' }, pillStyle]}
        />
        {tabRoutes.map((route, i) => {
          const focused = i === shownIndex;
          const tab = TABS.find((t) => t.name === route.name)!;
          return (
            <Pressable
              key={route.key}
              onPress={() => pressTab(route.key, i)}
              onLayout={(e) => {
                const { x, width } = e.nativeEvent.layout;
                setLayouts((prev) => {
                  if (prev[i] && prev[i].x === x && prev[i].w === width) return prev;
                  const next = prev.slice();
                  next[i] = { x, w: width };
                  return next;
                });
              }}
              style={{ paddingHorizontal: 16, paddingVertical: 8, borderRadius: 999, alignItems: 'center' }}
            >
              <View>
                <Icon name={tab.icon} size={22} color={focused ? p.text : p.textDim} />
                {/* Unseen-findings dot: violet, the palette's "noticed, not
                    graded" colour — new information, not an alert. */}
                {tab.name === 'insights' && insightsUnseen ? (
                  <View
                    pointerEvents="none"
                    style={{ position: 'absolute', top: -2, right: -5, width: 7, height: 7, borderRadius: 999, backgroundColor: GRADE_COLORS.warning }}
                  />
                ) : null}
              </View>
              <Text style={{ fontSize: 11, fontWeight: '600', color: focused ? p.text : p.textDim, marginTop: 3 }}>{tab.label}</Text>
            </Pressable>
          );
        })}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Settings"
          onPress={() => openSheet((c) => <MenuSheet controls={c} />)}
          style={{ paddingHorizontal: 16, paddingVertical: 8, borderRadius: 999, alignItems: 'center', justifyContent: 'center', alignSelf: 'stretch' }}
        >
          <SolidCog size={22} color={p.textDim} />
        </Pressable>
        </View>
      </View>
      </BarShell>
      </View>
      {/* The tab is the bar's full outer width (row + its 1px border) and starts at
          the bar's vertical midpoint, where the pill is widest, so its straight
          sides continue the bar's outline and it reads as coming out of the bar. */}
      {showPlan ? (
        <PlanStatusTab
          width={rowW > 0 ? rowW + 2 : undefined}
          overlap={rowH > 0 ? rowH / 2 + 1 : PLAN_OVERLAP}
        />
      ) : null}
    </View>
    </>
  );
}

// Plan status tab: visible height, how far it tucks up under the bar before the
// bar has been measured (after that it runs up to the bar's midpoint), and the
// least clearance it keeps from the bottom of the screen.
const PLAN_TAB_H = 30;
const PLAN_OVERLAP = 2;
const PLAN_EDGE_GAP = 6;

/**
 * A small folder tab hanging off the bottom of the nav bar for anyone who is not
 * on Pro: days left for a trial, the monthly price for the free plan. It is the
 * bar's dark glass, borderless, as wide as the bar and running up behind it to its
 * midpoint, so it reads as part of the nav rather than a second floating pill.
 * The action is a link, not a button: this is a footnote, not a promotion. The
 * whole tab is the tap target and opens the paywall on the monthly plan. Pro
 * never renders it; their plan lives in Settings.
 */
function PlanStatusTab({ width, overlap }: { width?: number; overlap: number }) {
  const p = usePalette();
  // The copy and the paywall door are shared with the folding iPhone's sidebar
  // (features/FoldNav), which says the same thing in its own shape.
  const plan = usePlanStatus();
  if (!plan) return null;
  const { headline, detail, cta, open: openPaywall } = plan;

  const shell = {
    width, height: PLAN_TAB_H + overlap, paddingTop: overlap, paddingHorizontal: 20,
    flexDirection: 'row' as const, alignItems: 'center' as const, justifyContent: 'space-between' as const, gap: 9,
    borderBottomLeftRadius: 16, borderBottomRightRadius: 16, overflow: 'hidden' as const,
  };
  const content = (
    <>
      <Text numberOfLines={1} maxFontSizeMultiplier={1.3} style={{ flexShrink: 1, fontSize: 12, color: p.textDim }}>
        <Text style={{ fontWeight: '700', color: p.text }}>{headline}</Text> {detail}
      </Text>
      <Text
        maxFontSizeMultiplier={1.3}
        style={{ fontSize: 12, fontWeight: '700', color: p.accent, textDecorationLine: 'underline', textDecorationColor: 'rgba(224,49,39,0.33)' }}
      >
        {cta}
      </Text>
    </>
  );

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${headline} ${detail}. ${cta}`}
      onPress={openPaywall}
      hitSlop={{ bottom: 8, left: 6, right: 6 }}
      style={({ pressed }) => [{ marginTop: -overlap, zIndex: 1, elevation: 0 }, pressed && { opacity: 0.7 }]}
    >
      {Platform.OS === 'android'
        ? <View style={[shell, { backgroundColor: '#0a0a0e' }]}>{content}</View>
        : <BlurView intensity={60} tint="dark" style={[shell, { backgroundColor: 'rgba(6,6,9,0.7)' }]}>{content}</BlurView>}
    </Pressable>
  );
}

/** The floating bar's rounded shell — dark glass (BlurView) on iOS, a solid
 *  pill on Android where expo-blur renders plain translucency instead of blur. */
function BarShell({ children, maxWidth }: { children: React.ReactNode; maxWidth: number }) {
  const shell = {
    maxWidth,
    borderRadius: 999, overflow: 'hidden' as const, borderWidth: 1, borderColor: '#34343b',
    shadowColor: '#000', shadowOpacity: 0.35, shadowRadius: 20, shadowOffset: { width: 0, height: 10 }, elevation: 8,
  };
  if (Platform.OS === 'android') return <View style={[shell, { backgroundColor: '#0a0a0e' }]}>{children}</View>;
  return <BlurView intensity={40} tint="dark" style={shell}>{children}</BlurView>;
}

export default function TabLayout() {
  const p = usePalette();
  // On the open folding iPhone in landscape the scenes sit left of the sidebar
  // (src/lib/fold.ts). A MARGIN on a wrapper rather than padding on the scene,
  // so every absolutely positioned thing inside a scene (its header, overlays,
  // the pull mark) lays out in the content area without knowing about it.
  const layout = useNavLayout();
  const headerTop = useHeaderTop();
  const column = layout.kind === 'sidebar' ? layout.width : 0;
  const trail = column || (layout.kind === 'rail' && layout.edge === 'right' ? layout.width : 0);
  const lead = layout.kind === 'rail' && layout.edge === 'left' ? layout.width : 0;
  const offset = (children: React.ReactElement) => (column ? <View style={{ flex: 1, marginRight: column }}>{children}</View> : children);
  return (
    <View style={{ flex: 1 }}>
      {/* lazy: false pre-mounts every scene at startup, mirroring the journal's
          day-change rule (render first, then animate): switching tabs slides in
          an already-rendered tree instead of mounting heavy charts mid-transition. */}
      <Tabs
        tabBar={(props) => <FloatingTabBar {...props} />}
        // Android: the navigator itself never animates (the concurrent
        // cross-slide is what made tab switches take seconds on budget
        // hardware) — AndroidSceneFx stages the same motion around the
        // instant swap instead. iOS keeps the native directional slide.
        // sceneStyle: the scene container behind the fading views defaults to
        // react-navigation's light-theme white — the staged Android switch
        // holds nothing but that background on screen between out and in, so
        // it must be the app background or the gap flashes white.
        screenOptions={{ headerShown: false, lazy: false, sceneStyle: { backgroundColor: p.bg }, ...(Platform.OS === 'ios' ? TAB_TRANSITION : { animation: 'none' as const }) }}
        screenLayout={({ children }: { children: React.ReactElement }) => (
          Platform.OS === 'android' ? offset(<AndroidSceneFx>{children}</AndroidSceneFx>) : offset(children)
        )}
      >
        <Tabs.Screen name="index" />
        <Tabs.Screen name="analysis" />
        <Tabs.Screen name="insights" />
      </Tabs>
      {/* Fixed header rule: sits at the header's bottom edge, on top of the
          sliding scenes, so the divider stays put during tab transitions. */}
      <View pointerEvents="none" style={{ position: 'absolute', top: headerHeight(headerTop), left: lead, right: trail, height: 1 }}>
        <HeaderRule />
      </View>
    </View>
  );
}
