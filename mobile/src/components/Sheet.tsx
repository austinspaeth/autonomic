/**
 * Bottom-sheet stack — the native replacement for the PWA's hand-rolled stacked
 * sheets. Sheets open ~90% height and are closed with the fixed ✕ (top-right) or
 * a tap on the backdrop — never a swipe gesture. They also carry an optional
 * header action and a fixed blurred footer for the primary action.
 * Sheets stack (edit-over-summary): the one beneath scales back iOS-style.
 *
 * openSheet(builder, opts) pushes a sheet; the builder receives { close, closeAll }.
 * Implemented as a SINGLE RN Modal at the provider that holds the whole stack as
 * absolutely-positioned Views. (iOS can only present one RN Modal at a time, so
 * one-Modal-per-sheet silently fails to stack — the 2nd never appears.)
 */
import React, { createContext, useContext, useEffect, useRef, useState } from 'react';
import {
  BackHandler, Keyboard, Modal, Platform, Pressable, ScrollView, StyleProp, StyleSheet, TextInput,
  View, ViewStyle,
} from 'react-native';
import type { ScrollViewInstance } from 'react-native';
import Animated, {
  Easing, useAnimatedStyle, useSharedValue, withSpring, withTiming,
} from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';
import { BlurView } from 'expo-blur';
import { useSafeAreaFrame, useSafeAreaInsets } from 'react-native-safe-area-context';
import { radius, usePalette } from '../theme';
import { noteCrumb } from '../lib/diagnostics/breadcrumbs';
import { notifyChartsBlur } from './charts';
import { Icon } from './Icon';
import { tapAwayBlur } from './tapAway';
import { useSheetFrame } from '../store/fold';

/** The pill's delete tint: the Button `danger` red (#d63b3b) lifted a step,
 *  because the pill it sits in is near-black glass and the darker red reads as
 *  brown there. */

export interface SheetControls {
  close: () => void;
  closeAll: () => void;
  /** Patch this sheet's own options after it has opened. A card that only
   *  learns what its header buttons should do once its content has run (the
   *  reading-complete card saves its entry on mount, and only then has one to
   *  edit or delete) cannot pass them at openSheet time. */
  setOptions: (patch: Partial<SheetOptions>) => void;
}
export interface SheetOptions {
  action?: { icon: 'edit'; onPress: () => void };
  /** A delete button in the header pill, left of Edit, tinted danger. The
   *  handler is responsible for confirming — see `confirmDelete` in
   *  features/forms.tsx, which is what every entry card uses. */
  destructive?: { onPress: () => void; label?: string };
  fullscreen?: boolean;
  /** Size the sheet to its content (up to ~90% cap). */
  fitContent?: boolean;
  /** Hide the ✕ and make the backdrop non-dismissing — the sheet closes itself. */
  hideClose?: boolean;
  /** The ✕ (and the backdrop) close the WHOLE stack rather than this sheet.
   *  For a card raised over something that is finished with — the results card
   *  over its own session card — where closing one step would leave the user
   *  looking at the screen the card was the answer to. */
  dismissAll?: boolean;
  /** Stretch the scroll content to fill the sheet so content can bottom-pin
   *  (e.g. via marginTop: 'auto') just above the footer divider. */
  grow?: boolean;
}
type Builder = (c: SheetControls) => React.ReactNode;

interface SheetEntry { id: number; builder: Builder; opts: SheetOptions; closing?: boolean }

interface SheetCtx {
  openSheet: (builder: Builder, opts?: SheetOptions) => void;
  closeSheet: () => void;
  closeAll: () => void;
  /** Open (non-closing) sheets — lets overlays outside the stack wait for it to clear. */
  depth: number;
}
const Ctx = createContext<SheetCtx | null>(null);
export const useSheets = () => {
  const c = useContext(Ctx);
  if (!c) throw new Error('useSheets outside provider');
  return c;
};

// Sheet ids are keys, so they have to be unique for the LIFE OF THE STACK, not
// just of this module. A plain module-level counter is not: Fast Refresh
// re-evaluates the module and resets it to 1 while the provider's state still
// holds a sheet with id 1, and the next open collides with it ("Encountered two
// children with the same key"). Parking the counter on globalThis survives the
// re-evaluation. Dev-only in practice, but the fix costs nothing.
const idHome = globalThis as unknown as { __autonomicSheetId?: number };
const nextSheetId = () => {
  idHome.__autonomicSheetId = (idHome.__autonomicSheetId ?? 0) + 1;
  return idHome.__autonomicSheetId;
};

export function SheetProvider({ children }: { children: React.ReactNode }) {
  const [stack, setStack] = useState<SheetEntry[]>([]);

  // Double-tap guard: on a janky frame (slow Androids especially) both taps of
  // an accidental double-press get queued and each opens the same sheet. Two
  // deliberate opens are never this close together, so drop the echo.
  const lastOpenAt = useRef(0);
  const openSheet = (builder: Builder, opts: SheetOptions = {}) => {
    const now = Date.now();
    if (now - lastOpenAt.current < 350) return;
    lastOpenAt.current = now;
    setStack((s) => [...s, { id: nextSheetId(), builder, opts }]);
  };
  // Closing is a two-step dance so the animation stays fluid: flag the sheet
  // `closing` (it plays its exit AND the card beneath immediately un-recedes,
  // because `behind` ignores closing sheets), then `remove` once the exit lands.
  // Each card's LIVE options, patches included (`controls.setOptions` keeps its
  // patch inside the card), so the back button below reads what the ✕ reads.
  const liveOpts = useRef(new Map<number, SheetOptions>());
  const remove = (id: number) => {
    liveOpts.current.delete(id);
    setStack((s) => s.filter((e) => e.id !== id));
  };
  const requestClose = (id: number) => setStack((s) => s.map((e) => (e.id === id ? { ...e, closing: true } : e)));
  const closeTop = () => setStack((s) => {
    for (let i = s.length - 1; i >= 0; i -= 1) {
      if (!s[i].closing) { const c = s.slice(); c[i] = { ...c[i], closing: true }; return c; }
    }
    return s;
  });
  // The hardware back button (Android), kept apart from `closeTop` because code
  // calls that directly to close its own card. Back must honour the top card's
  // `hideClose` and `dismissAll` exactly as its ✕ does. Popping one card off a
  // finished stack left a session card for an ended reading on screen with
  // every button a no-op. And a card with no ✕ closes itself: back on a live
  // camera reading popped the reading card while the capture kept running
  // behind the setup card, with nothing on screen to stop it. Every `hideClose`
  // card has its own way out (Cancel / Finish / Done).
  const backPress = () => setStack((s) => {
    for (let i = s.length - 1; i >= 0; i -= 1) {
      if (s[i].closing) continue;
      const o = liveOpts.current.get(s[i].id) ?? s[i].opts;
      if (o.hideClose) return s;
      if (o.dismissAll) return s.map((e) => ({ ...e, closing: true }));
      const c = s.slice(); c[i] = { ...c[i], closing: true }; return c;
    }
    return s;
  });
  const closeAll = () => setStack((s) => s.map((e) => ({ ...e, closing: true })));

  return (
    <Ctx.Provider value={{ openSheet, closeSheet: closeTop, closeAll, depth: stack.filter((e) => !e.closing).length }}>
      {children}
      {stack.length > 0 && (
        <SheetHost onRequestClose={backPress}>
          {/* Capture-phase touch hook (never claims the responder): any touch in
              the sheet stack blurs chart selections; a touched chart re-selects
              in the same event, so only taps *outside* a chart deselect. */}
          <View
            style={StyleSheet.absoluteFill}
            onStartShouldSetResponderCapture={() => { notifyChartsBlur(); return false; }}
            {...tapAwayBlur}
          >
            {stack.map((entry, i) => (
              <SheetView
                key={entry.id}
                entry={entry}
                isTop={i === stack.length - 1}
                behind={stack.slice(i + 1).some((e) => !e.closing)}
                closing={!!entry.closing}
                requestClose={() => requestClose(entry.id)}
                onExited={() => remove(entry.id)}
                closeAll={closeAll}
                liveOpts={liveOpts.current}
              />
            ))}
          </View>
        </SheetHost>
      )}
    </Ctx.Provider>
  );
}

/**
 * Where the sheet stack lives. iOS: one RN Modal (escapes every stacking
 * context; iOS keyboards overlay it and the manual footer-lift handles them).
 * Android: a plain full-screen overlay View in the ACTIVITY window instead —
 * an RN Modal is its own Android window, and that window pans itself when the
 * keyboard covers a focused input (windowSoftInputMode doesn't reach Modals),
 * shoving the whole sheet up on top of the footer-lift. In the activity window
 * (edge-to-edge) the keyboard simply overlays, matching the iOS model the
 * sheet's keyboard handling was built for. Back button mirrors onRequestClose.
 */
function SheetHost({ children, onRequestClose }: { children: React.ReactNode; onRequestClose: () => void }) {
  const onRequestCloseRef = useRef(onRequestClose); onRequestCloseRef.current = onRequestClose;
  useEffect(() => {
    if (Platform.OS !== 'android') return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => { onRequestCloseRef.current(); return true; });
    return () => sub.remove();
  }, []);
  if (Platform.OS === 'android') {
    return (
      <View style={[StyleSheet.absoluteFill, { zIndex: 999, elevation: 999 }]}>
        {children}
      </View>
    );
  }
  return (
    <Modal transparent visible animationType="none" statusBarTranslucent onRequestClose={onRequestClose}>
      {children}
    </Modal>
  );
}

const AnimatedPressable = Animated.createAnimatedComponent(Pressable);

/**
 * Height of the opaque strip to draw over the system navigation area, or 0.
 *
 * The app is edge-to-edge, so content scrolls under whatever the OS draws at
 * the bottom of the screen. Under iOS's home indicator and Android's gesture
 * handle that is a thin line and the right look. Under Android's THREE-BUTTON
 * bar it is 48dp of live content with three system icons printed across it: a
 * filter row colliding with the home button, a settings row cut through its
 * label. So when the bottom inset is tall enough to be a button bar, the tab
 * layout and the sheets paint that strip solid in their own surface colour.
 * Gesture navigation reports well under the bar, and keeps the see-through.
 */
export function navBarCover(bottomInset: number): number {
  return Platform.OS === 'android' && bottomInset >= 40 ? bottomInset : 0;
}

function SheetView({ entry, isTop, behind, closing, requestClose, onExited, closeAll, liveOpts }: {
  entry: SheetEntry; isTop: boolean; behind: boolean; closing: boolean;
  requestClose: () => void; onExited: () => void; closeAll: () => void;
  liveOpts: Map<number, SheetOptions>;
}) {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  // Size against the ACTUAL container frame, not a module-level Dimensions
  // snapshot. On Android the sheet host is a full-screen absoluteFill View in
  // the (edge-to-edge) activity window, but `Dimensions.get('window').height`
  // is device-inconsistent there — some devices subtract the status/nav bars,
  // some don't — so a snapshot made the card open to a device-dependent height.
  // useSafeAreaFrame() reports the frame the provider actually occupies (the
  // same area the host fills) and is reactive to rotation.
  const SCREEN_H = useSafeAreaFrame().height;
  // Centred on a wide window, and kept out of the closed folding iPhone's strip
  // (src/lib/fold.ts). Edge to edge on every ordinary phone, as before.
  const frame = useSheetFrame();
  const translateY = useSharedValue(SCREEN_H);
  const exiting = useRef(false);
  // 0 = front-most, 1 = pushed back behind a sheet stacked on top. Driven by the
  // `behind` prop so the recede (scale-down + lift) tweens instead of snapping.
  const recede = useSharedValue(behind ? 1 : 0);
  // Height of the on-screen keyboard, tweened in from the OS event so the sticky
  // footer rides just above it and the scroll content gains room to clear it.
  const kb = useSharedValue(0);
  // Same height but applied to the tail spacer INSTANTLY on show — the auto-scroll
  // below needs the extra scroll room to exist before scrollTo, or iOS clamps it.
  const kbSpace = useSharedValue(0);
  // Measured height of the card itself — a fitContent sheet rides up bodily on
  // the keyboard, and this is what caps the lift so its top can't leave the screen.
  const cardH = useSharedValue(0);
  const [kbOpen, setKbOpen] = useState(false);
  // A fitContent card rides up bodily on the keyboard, capped so its top never
  // leaves the screen. A tall one (six symptoms and a note) hits that cap with
  // the focused field still under the keyboard, so while the keyboard is up it
  // takes the scroll sheet's tail spacer instead and scrolls the field clear.
  const [fitOverflow, setFitOverflow] = useState(false);
  const fitRef = useRef(false);
  const topInsetRef = useRef(insets.top); topInsetRef.current = insets.top;
  const isTopRef = useRef(isTop); isTopRef.current = isTop;
  const [footer, setFooter] = useState<React.ReactNode>(null);
  // Measured footer height so scroll content clears it exactly — footers can be
  // taller than one row (e.g. the results card's stacked button cluster).
  const [footerH, setFooterH] = useState(0);
  const scrollRef = useRef<ScrollViewInstance>(null);
  const scrollY = useRef(0);
  // A sheet whose content fits should not scroll. The bounce on a card that has
  // nowhere to go reads as looseness, and on a live HRV reading it means the
  // rings can be dragged off centre mid-breath. Measured rather than declared,
  // so it re-decides itself as content (or the keyboard spacer) changes.
  const [scrollable, setScrollable] = useState(true);
  const viewH = useRef(0);
  const contentH = useRef(0);
  const fitCheck = () => {
    if (!viewH.current || !contentH.current) return;
    setScrollable(contentH.current > viewH.current + 1);
  };
  // Live mirrors for the keyboard listener (registered once, deps [kb]).
  const footerHRef = useRef(0);
  const hasFooterRef = useRef(false); hasFooterRef.current = !!footer;
  const bottomInsetRef = useRef(insets.bottom); bottomInsetRef.current = insets.bottom;
  const mounted = useRef(false);
  // Options as opened, patched by anything the content set through
  // controls.setOptions. Kept here rather than on the stack entry so a card
  // arming its own header buttons doesn't re-render the whole stack.
  const [optPatch, setOptPatch] = useState<Partial<SheetOptions>>({});
  const opts = React.useMemo(() => ({ ...entry.opts, ...optPatch }), [entry.opts, optPatch]);
  liveOpts.set(entry.id, opts);
  const full = opts.fullscreen;
  const fit = opts.fitContent && !full;
  fitRef.current = !!fit;
  const hideClose = opts.hideClose;
  // No swipe-to-dismiss and no grabber on any sheet — closing is always the ✕ (or a
  // backdrop tap). Reclaim the space the grabber used to occupy so content clears the ✕.
  const topPad = full ? insets.top + 12 : 24;
  const sheetH = full ? SCREEN_H : Math.min(SCREEN_H * 0.92, SCREEN_H - insets.top - 8);

  React.useEffect(() => {
    // Push up from the bottom with just a hint of elasticity — barely-there overshoot.
    translateY.value = withSpring(0, { damping: 23, stiffness: 200, mass: 0.9 });
    mounted.current = true;
  }, [translateY]);

  // Tween the card back (and forward again) as sheets stack on top / pop off. Same
  // ~duration as the incoming card's rise so the two move together, but damped so
  // the receding card doesn't bounce.
  React.useEffect(() => {
    recede.value = withSpring(behind ? 1 : 0, { damping: 21, stiffness: 210, mass: 0.9 });
  }, [behind, recede]);

  // Track the keyboard so the footer stays pinned above it. iOS gives us the
  // will-* events (with a duration) for a frame-perfect match; Android only the
  // did-* ones. Only the top-most sheet reacts — the ones receded behind it keep
  // their footer put.
  React.useEffect(() => {
    const ios = Platform.OS === 'ios';
    const onShow = (e: { endCoordinates: { height: number; screenY?: number }; duration?: number }) => {
      if (!isTopRef.current) return;
      // Android reports the keyboard's height ABOVE the system navigation bar
      // (ReactRootView: `imeInsets.bottom - barInsets.bottom`), while this
      // sheet is edge-to-edge and its footer starts at the screen's own bottom
      // edge. Lifting by the reported figure alone left the footer short by the
      // bar's height: with three-button navigation that is 48dp, which put the
      // Save button behind the keyboard on every form with a text field.
      const kbH = e.endCoordinates.height + (ios ? 0 : bottomInsetRef.current);
      kb.value = withTiming(kbH, { duration: e.duration || 250, easing: Easing.out(Easing.cubic) });
      kbSpace.value = kbH; // instant — see declaration
      setKbOpen(true);
      const overflow = fitRef.current && cardH.value + kbH > SCREEN_H - topInsetRef.current - 8;
      if (overflow) setFitOverflow(true);
      // Auto-scroll the focused field clear of the keyboard AND the raised footer
      // (fields near the sheet bottom are otherwise typed into blind). iOS refires
      // will-show on every focus change, so hopping between fields re-runs this.
      const input = TextInput.State.currentlyFocusedInput();
      const kbTop = ios ? (e.endCoordinates.screenY ?? SCREEN_H - kbH) : SCREEN_H - kbH;
      if (input && scrollRef.current) {
        const clear = () => input.measureInWindow((_x, y, _w, h) => {
          const clearBottom = kbTop - (hasFooterRef.current ? footerHRef.current : 0) - 12;
          const overlap = y + h - clearBottom;
          // scrollY + overlap is the same target however far a scroll already
          // in flight has got, so a second pass can only correct, never overshoot.
          if (overlap > 0) scrollRef.current?.scrollTo({ y: scrollY.current + overlap, animated: true });
        });
        // Small delay so the spacer's new height has landed in the content size.
        setTimeout(clear, 60);
        // An overflowing fit card grows to full height first, which re-renders
        // and moves its own lift, so measure again once that has settled.
        if (overflow) setTimeout(clear, 320);
      }
    };
    const onHide = (e?: { duration?: number }) => {
      kb.value = withTiming(0, { duration: (e && e.duration) || 250, easing: Easing.out(Easing.cubic) });
      kbSpace.value = withTiming(0, { duration: (e && e.duration) || 250, easing: Easing.out(Easing.cubic) });
      setKbOpen(false);
      setFitOverflow(false);
    };
    const s = Keyboard.addListener(ios ? 'keyboardWillShow' : 'keyboardDidShow', onShow);
    const h = Keyboard.addListener(ios ? 'keyboardWillHide' : 'keyboardDidHide', onHide);
    return () => { s.remove(); h.remove(); };
  }, [kb, kbSpace, cardH, SCREEN_H]);

  // Play the exit the moment we're flagged closing. The card beneath is already
  // returning (its `behind` flipped false), so the two animate simultaneously.
  React.useEffect(() => {
    if (closing && !exiting.current) {
      exiting.current = true;
      translateY.value = withTiming(SCREEN_H, { duration: 280, easing: Easing.in(Easing.cubic) }, (fin) => {
        if (fin) scheduleOnRN(onExited);
      });
    }
  }, [closing, onExited, translateY, SCREEN_H]);

  // Keep the latest close handlers in refs so `controls` (below) can be built once
  // and stay referentially stable — the provider re-creates these prop functions
  // on every render, but the sheet body must not see a new `controls` each time.
  const requestCloseRef = useRef(requestClose); requestCloseRef.current = requestClose;
  const closeAllRef = useRef(closeAll); closeAllRef.current = closeAll;

  const dismiss = () => (opts.dismissAll ? closeAllRef.current() : requestClose());

  // Backdrop fades in/out with the card's position — 1 when fully up, 0 offscreen.
  const backdropStyle = useAnimatedStyle(() => ({
    opacity: 1 - Math.min(1, Math.max(0, translateY.value / SCREEN_H)),
  }));

  // How far a fitContent card can ride up on the keyboard: the slack above it,
  // never more than the keyboard itself. Shared by the card and its footer, so
  // the two can never disagree about how much of the keyboard is still to cover.
  const cardLift = (kbH: number) => {
    'worklet';
    const slack = Math.max(0, SCREEN_H - cardH.value - insets.top - 8);
    return Math.min(kbH, slack);
  };

  const sheetStyle = useAnimatedStyle(() => {
    const scale = 1 - 0.08 * recede.value; // shrink to 0.92 when fully receded
    // Scaling is centered, so it drops the top edge by (1-scale)*sheetH/2. Lift by
    // that much PLUS a peek so the card's top rounds out above the incoming sheet
    // — the iOS "stacked cards" look.
    const peek = 22 * recede.value;
    const lift = recede.value * 0.04 * sheetH + peek;
    // A fitContent card does not scroll while it fits, so to clear the keyboard
    // the whole card rides up on it instead (and scrolls only past the cap). Capped at the slack
    // above the card so its top (and title) can never leave the screen.
    const kbShift = fit ? cardLift(kb.value) : 0;
    return {
      transform: [
        { translateY: translateY.value - lift - kbShift },
        { scale },
      ],
    };
  });

  // Lift the footer by the keyboard height and shed the home-indicator inset as it
  // rises (the keyboard already covers that safe area).
  //
  // A fitContent card lifts BODILY in sheetStyle, so the footer only takes what
  // the card could not: a tall card has little slack above it, the lift is
  // capped there, and the remainder of the keyboard was left sitting over the
  // Save button. Three symptoms plus a note is exactly that card — the only way
  // out was to dismiss the keyboard first, with nothing on screen to say so.
  // The footer is opaque and the strip it covers is the card's own bottom edge,
  // which the keyboard was covering anyway.
  const footerStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: fit ? -Math.max(0, kb.value - cardLift(kb.value)) : -kb.value }],
    paddingBottom: 14 + insets.bottom * (1 - Math.min(1, kb.value / 24)),
  }));
  // Spacer at the tail of the scroll content so a focused field can scroll clear
  // of both the keyboard and the raised footer.
  const spacerStyle = useAnimatedStyle(() => ({ height: kbSpace.value }));

  const controls = React.useMemo<SheetControls>(() => ({
    close: () => requestCloseRef.current(),
    closeAll: () => closeAllRef.current(),
    setOptions: (patch) => setOptPatch((o) => ({ ...o, ...patch })),
  }), []);
  // Build the sheet body once per entry. Memoizing is load-bearing: a sheet's
  // content can register a fixed footer via SheetFooter -> setFooter, which
  // re-renders this component. Without the memo we'd rebuild `content`, re-render
  // SheetFooter, and its (dep-less) effect would setFooter again — an infinite
  // update loop ("Maximum update depth exceeded"). The content's own components
  // still re-render from their own state; only the parent cascade is cut.
  const content = React.useMemo(() => entry.builder(controls), [entry, controls]);
  // Stable context value so a footer update doesn't force SheetFooter (a consumer)
  // to re-render through the context and re-trigger the loop above.
  const ctxValue = React.useMemo(() => ({ setFooter }), [setFooter]);
  // Which card is up, for the crash context trail (lib/diagnostics/crumbs): the
  // component's own name, which the release bundle keeps (metro.config.js).
  React.useEffect(() => {
    const name = sheetName(content);
    noteCrumb(`sheet:${name}`);
    return () => noteCrumb(`close:${name}`);
    // Once per card: `content` is memoized on the entry.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entry.id]);

  return (
    <>
      {isTop && (
        full
          ? <Animated.View pointerEvents="none" style={[styles.backdrop, { backgroundColor: p.bg }, backdropStyle]} />
          : hideClose
            ? <Animated.View pointerEvents="none" style={[styles.backdrop, { backgroundColor: p.overlay }, backdropStyle]} />
            : <AnimatedPressable style={[styles.backdrop, { backgroundColor: p.overlay }, backdropStyle]} onPress={dismiss} />
      )}
      <Animated.View
        pointerEvents={isTop ? 'auto' : 'none'}
        onLayout={(e) => { cardH.value = e.nativeEvent.layout.height; }}
        style={[
          styles.sheet,
          { left: full ? 0 : frame.left, right: full ? 0 : frame.right },
          fit ? { maxHeight: sheetH } : { height: sheetH },
          { backgroundColor: p.surface, borderColor: p.border, borderTopLeftRadius: full ? 0 : 18, borderTopRightRadius: full ? 0 : 18 },
          sheetStyle,
        ]}
      >
        <SheetContentContext.Provider value={ctxValue}>
          <ScrollView
            ref={scrollRef}
            // A fit card sizes to its content (capped by the card's maxHeight);
            // it only ever scrolls while an overflowing keyboard is up.
            style={fit ? { flexGrow: 0 } : { flex: 1 }}
            scrollEnabled={scrollable}
            onLayout={(e) => { viewH.current = e.nativeEvent.layout.height; fitCheck(); }}
            onContentSizeChange={(_w, h) => { contentH.current = h; fitCheck(); }}
            contentContainerStyle={{ padding: 18, paddingTop: topPad, paddingBottom: footer ? Math.max(120, footerH + 20) : 24 + insets.bottom, ...(opts.grow && !fit ? { flexGrow: 1 } : null) }}
            keyboardShouldPersistTaps="handled"
            // Scrolling a form never drops the keyboard: dragging to reach the
            // field you are typing into is not a request to stop typing. A tap
            // away (tapAway.ts) or the footer's chevron dismisses it.
            keyboardDismissMode="none"
            onScroll={(e) => { scrollY.current = e.nativeEvent.contentOffset.y; }}
            scrollEventThrottle={16}
            showsVerticalScrollIndicator={false}
          >
            {content}
            {(!fit || fitOverflow) && <Animated.View style={spacerStyle} />}
          </ScrollView>
        </SheetContentContext.Provider>

        {/* Close (and the optional delete + edit) live together in one
            tinted-glass pill. Delete sits furthest from ✕, so the two taps that
            end the card are never neighbours. */}
        {((!full && !hideClose) || opts.action || opts.destructive) && (
          <SheetPill
            lone={[!full && !hideClose, !!opts.action, !!opts.destructive].filter(Boolean).length === 1}
            style={styles.headerPill}
          >
            {opts.destructive && (
              <SheetPillButton icon="trash" size={16} onPress={opts.destructive.onPress} label={opts.destructive.label || 'Delete'} />
            )}
            {opts.action && (
              <SheetPillButton icon={opts.action.icon} size={16} onPress={opts.action.onPress} label="Edit" />
            )}
            {!full && !hideClose && <SheetPillButton icon="x" size={18} onPress={dismiss} label="Close" />}
          </SheetPill>
        )}
        {/* Nothing scrolls behind the system navigation buttons (see navBarCover). */}
        {!fit && !footer && navBarCover(insets.bottom) > 0 ? (
          <View pointerEvents="none" style={{ position: 'absolute', left: 0, right: 0, bottom: 0, height: navBarCover(insets.bottom), backgroundColor: p.surface }} />
        ) : null}
        {footer && (
          <Animated.View onLayout={(e) => { setFooterH(e.nativeEvent.layout.height); footerHRef.current = e.nativeEvent.layout.height; }} style={[styles.footer, { backgroundColor: p.surface, borderTopColor: p.border }, footerStyle]}>
            {kbOpen && (
              <Pressable onPress={() => Keyboard.dismiss()} style={[styles.kbDismiss, { backgroundColor: p.surface2, borderColor: p.border }]} hitSlop={6}>
                <Icon name="chevron" size={20} color={p.textDim} />
              </Pressable>
            )}
            {footer}
          </Animated.View>
        )}
      </Animated.View>
    </>
  );
}

/**
 * The floating tinted-glass pill the sheet's ✕ rides in: blurred background,
 * near-black tint, dark grey border. Exported so sheet *content* can put its own
 * control (the camera wizard's back arrow) in matching chrome — position it and
 * the two read as one row. `lone` gives a single button equal padding all round
 * so the pill is a circle, not an egg.
 */
export function SheetPill({ children, lone, style }: {
  children: React.ReactNode; lone?: boolean; style?: StyleProp<ViewStyle>;
}) {
  return (
    <View style={[styles.pill, lone && { paddingHorizontal: 6 }, style]}>
      {/* Android gets no real blur (expo-blur renders plain translucency
          there) — use a solid fill instead of glass. */}
      {Platform.OS === 'ios' ? <BlurView intensity={45} tint="dark" style={StyleSheet.absoluteFill} /> : null}
      <View style={[StyleSheet.absoluteFill, { backgroundColor: Platform.OS === 'ios' ? 'rgba(6,6,8,0.67)' : '#0a0a0d' }]} />
      {children}
    </View>
  );
}

/** One grey circular icon button inside a `SheetPill`. */
export function SheetPillButton({ icon, size = 18, onPress, label, disabled, color }: {
  icon: React.ComponentProps<typeof Icon>['name']; size?: number; onPress: () => void; label: string; disabled?: boolean;
  /** Overrides the default dim-grey glyph (the delete button's red). */
  color?: string;
}) {
  const p = usePalette();
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      hitSlop={8}
      accessibilityRole="button"
      accessibilityLabel={label}
      style={[styles.pillBtn, { backgroundColor: p.surface2 }]}
    >
      <Icon name={icon} size={size} color={color || p.textDim} />
    </Pressable>
  );
}

/** The component name of a sheet's root element, for the breadcrumb trail.
 *  Nothing from its props — a crumb is a name this code chose, never data. */
function sheetName(content: React.ReactNode): string {
  if (!React.isValidElement(content)) return '?';
  const type = content.type as { displayName?: string; name?: string } | string;
  if (typeof type === 'string') return type;
  return type.displayName || type.name || '?';
}

/**
 * Lets a sheet's content register a fixed footer (primary action row).
 *
 * The footer is lifted into the sheet's own state, so registering it is a SECOND
 * update queued inside the commit of whatever rendered it. That is harmless once
 * per render and fatal at sample rate: it used to run after EVERY render (no
 * deps, and a clear-then-set on each one), and the live HRV card re-renders on
 * every strap notification. On Android a backgrounded reading's notifications
 * arrive as one back-to-back burst on resume, each commit ended with the footer
 * update still pending, and after ~50 of them React 19 called it an infinite
 * loop ("Maximum update depth exceeded", `crash.stack` emit < bump < collect <
 * monitorListener). So: register only when the children change identity, clear
 * only on unmount, and a card that re-renders at a high rate must hand this
 * stable children (`Session.tsx` memoizes its footer for exactly that reason).
 */
const SheetContentContext = createContext<{ setFooter: (n: React.ReactNode) => void } | null>(null);
export function SheetFooter({ children }: { children: React.ReactNode }) {
  const ctx = useContext(SheetContentContext);
  React.useEffect(() => { ctx?.setFooter(children); }, [ctx, children]);
  React.useEffect(() => () => ctx?.setFooter(null), [ctx]);
  return null;
}

const styles = StyleSheet.create({
  backdrop: { ...StyleSheet.absoluteFill },
  sheet: { position: 'absolute', left: 0, right: 0, bottom: 0, borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden' },
  // Pill chrome (shared with SheetPill) and its fixed top-right placement, kept
  // apart so content can reuse the chrome without the positioning.
  pill: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingVertical: 6, paddingHorizontal: 10, borderRadius: 999, borderWidth: 1, borderColor: '#46464e', overflow: 'hidden' },
  headerPill: { position: 'absolute', top: 10, right: 14 },
  pillBtn: { width: 36, height: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center' },
  footer: { position: 'absolute', left: 0, right: 0, bottom: 0, paddingHorizontal: 18, paddingTop: 12, borderTopWidth: StyleSheet.hairlineWidth, flexDirection: 'row', gap: 10 },
  kbDismiss: { width: 46, borderRadius: radius.control, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
});

export { radius };
