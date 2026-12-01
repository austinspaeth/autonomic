/**
 * Launch-time recovery screen. The root layout mounts this in place of
 * OnboardingGate when the store loaded empty or unreadable (`loadIssue` in
 * src/store/store.ts), e.g. after a reinstall where Documents came back via
 * device backup but the encrypted journal (or its Keychain key) did not.
 * Offers the rotating JSON snapshots from Documents/backups to restore with
 * one tap; "Start fresh" falls through to onboarding. Resolves silently when
 * there are no snapshots to offer (every genuinely fresh install lands here
 * for one frame).
 */
import React, { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, AppState as RNAppState, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { backgroundLaunchStatus } from '../../modules/background-launch';
import { Icon } from '../components/Icon';
import { useToast } from '../components/Toast';
import { Button } from '../components/ui';
import { listBackups, restoreBackup, type BackupSnapshot } from '../lib/backup';
import { fmtDateFull } from '../lib/dates';
import { getErrorLog } from '../lib/diagnostics/errorLog';
import { vanishMessage, vanishWhyMessage } from '../lib/errorReport';
import { versionRun } from '../lib/storeMemory';
import { noteJournalVanished } from '../lib/vanish';
import { loadIssue, retryStoreLoad, startOverWithoutJournal, storeBlocked, storeLoadFacts, useStoreLoaded } from '../store/store';
import { reportFault } from '../store/errorReport';
import { usePalette, radius } from '../theme';

const DAY_MS = 86_400_000;
/** How long a journal whose key will not read is waited for, with the app on
 *  screen, before the person is offered a way on. A locked key answers the
 *  moment the phone is unlocked, so this only ever runs out on a real fault. */
const UNLOCK_WAIT_TRIES = 8;
const UNLOCK_RETRY_MS = 1000;

type IssueKind = 'fresh' | 'corrupt' | 'locked' | 'keyLost';
/** Read through a call so the compiler does not narrow a binding the store
 *  reassigns on every load. */
const issueKind = (): IssueKind | null => loadIssue?.kind ?? null;

/** Whole days between a snapshot's day key and today, 0 when it is today's. */
function ageInDays(dayKey: string): number {
  const t = Date.parse(`${dayKey}T00:00:00`);
  if (!Number.isFinite(t)) return 0;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return Math.max(0, Math.round((today.getTime() - t) / DAY_MS));
}

/** The last abnormal exit the OS or the crash hook reported, as its tag's own
 *  word (`native.exit` is a memory kill). Never a message. */
function lastNativeExit(): string | null {
  try {
    const hit = getErrorLog().filter((e) => e.tag.startsWith('native.')).pop();
    return hit ? hit.tag.slice('native.'.length) : null;
  } catch {
    return null;
  }
}

/** Both rows of a vanish. Nothing here may throw into the caller's flow. */
function reportVanish(kind: IssueKind, snaps: BackupSnapshot[]) {
  try {
    const f = storeLoadFacts();
    reportFault('store.vanished', vanishMessage({
      kind,
      snapshots: snaps.length,
      newestAgeDays: snaps.length ? ageInDays(snaps[0].date) : 0,
      days: snaps.length ? snaps[0].days : 0,
      encrypted: !!f?.encrypted,
      key: f?.key ?? 'none',
      marker: f?.marker ?? 'none',
      slot: f?.slot ?? null,
    }));
    const run = versionRun();
    reportFault('store.vanishedWhy', vanishWhyMessage({
      kind,
      fileA: f?.fileA ?? null,
      fileB: f?.fileB ?? null,
      keysA: f?.keysA ?? null,
      keyError: f?.keyError ?? null,
      launch: Platform.OS === 'ios' ? backgroundLaunchStatus() : 'android',
      settledAfterMs: f?.settledAfterMs ?? null,
      attempts: f?.attempts ?? null,
      prevVersion: run.prev,
      launches: run.launches,
      lastExit: lastNativeExit(),
    }));
  } catch { /* reporting must never cost the user their recovery screen */ }
}

export function RestoreGate({ onDone }: { onDone: () => void }) {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const toast = useToast();
  const [snaps, setSnaps] = useState<BackupSnapshot[] | null>(null);
  // What this screen is ABOUT, fixed when it is committed: the store's own
  // `loadIssue` moves on (to 'fresh') the moment the person chooses a way on.
  const [kind, setKind] = useState<IssueKind>('fresh');
  const [busy, setBusy] = useState(false);
  const resolved = useRef(false);
  // Set by the tap that gives up on the journal on disk, so the load that tap
  // causes is not mistaken for the journal coming back on its own.
  const gaveUp = useRef(false);
  const loaded = useStoreLoaded();
  const finish = () => {
    if (resolved.current) return;
    resolved.current = true;
    onDone();
  };

  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let tries = 0;

    const offer = (k: IssueKind) => {
      listBackups()
        .then((s) => {
          if (!alive) return;
          const notLoaded = k === 'locked' || k === 'keyLost';
          // A journal that loaded empty with no snapshots is a fresh install.
          // One that could NOT BE LOADED is never that, snapshots or not.
          if (!s.length && !notLoaded) { finish(); return; }
          // The screen is committed FIRST. Everything below is bookkeeping, and a
          // throw in any of it would otherwise reject this promise, land in the
          // .catch, and walk the user past the backups that would have saved
          // them and into onboarding. Nothing diagnostic is worth that trade.
          setKind(k);
          setSnaps(s);
          try {
            // Snapshots beside an empty journal is the one signature a fresh
            // install cannot produce. Protect the snapshots, then report it.
            if (s.length) noteJournalVanished();
          } catch { /* same rule */ }
          reportVanish(k, s);
        })
        .catch(() => {
          if (!alive) return;
          // Without a list there is still a journal that would not open, and
          // onboarding over it is the one outcome this screen exists to stop.
          if (storeBlocked()) { setKind(k); setSnaps([]); } else finish();
        });
    };

    const settle = () => {
      if (!alive) return;
      // Not loaded because the key would not read: try again before anything
      // is offered. Unlocking the phone is all it usually takes.
      if (issueKind() === 'locked') {
        if (retryStoreLoad()) { settle(); return; }
        // Time only counts with the app on screen: a locked phone is not a fault.
        if (RNAppState.currentState === 'active') tries++;
        if (tries < UNLOCK_WAIT_TRIES) { timer = setTimeout(settle, UNLOCK_RETRY_MS); return; }
      }
      const k = issueKind();
      if (!k) { finish(); return; }
      offer(k);
    };
    settle();
    return () => { alive = false; if (timer) clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** The journal on disk is being given up on, by a tap. False = stay here. */
  const letGo = (): boolean => {
    if (!storeBlocked()) return true;
    gaveUp.current = true;
    if (startOverWithoutJournal()) return true;
    gaveUp.current = false;
    toast('Storage is not available yet. Restart your phone and try again.');
    return false;
  };

  /** The journal has opened after all. Holding data: done. Empty with nothing
   *  to restore: a fresh install. Otherwise this is now the ordinary restore
   *  question, over the snapshots already listed. True when the screen is done. */
  const afterLoad = (): boolean => {
    const k = issueKind();
    if (!k || (k === 'fresh' && !snaps?.length)) { finish(); return true; }
    setKind(k);
    return false;
  };

  // The store also retries on its own (every app-state change, and a slow
  // poll). If that opens the journal while this screen is still saying it
  // could not be opened, the screen must go: a snapshot tapped here would
  // otherwise REPLACE the journal that just loaded.
  useEffect(() => {
    if (!loaded || !snaps || gaveUp.current) return;
    if (kind !== 'locked' && kind !== 'keyLost') return;
    afterLoad();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded, snaps, kind]);

  const tryAgain = () => {
    if (busy) return;
    if (!retryStoreLoad()) { toast('Still not available'); return; }
    if (afterLoad() && !issueKind()) toast('Journal opened');
  };

  const restore = async (s: BackupSnapshot) => {
    if (busy) return;
    if (!letGo()) return;
    setBusy(true);
    try {
      const n = await restoreBackup(s);
      toast(`Restored ${n} day${n === 1 ? '' : 's'}`);
      finish();
    } catch (e) {
      setBusy(false);
      // Surface the schema-guard message verbatim; anything else gets a generic line.
      const msg = e instanceof Error && e.message.includes('newer version') ? e.message : 'Could not read that backup';
      toast(msg);
    }
  };

  // Checking for snapshots: hold a blank cover for the beat it takes, so a
  // fresh install never flashes this screen before onboarding.
  if (!snaps) {
    return (
      <View style={[StyleSheet.absoluteFill, { backgroundColor: p.bg, zIndex: 100, elevation: 100, alignItems: 'center', justifyContent: 'center' }]}>
        <ActivityIndicator color={p.accent} />
      </View>
    );
  }

  const title = kind === 'locked' ? 'Your journal could not be opened' : 'Restore your journal?';
  const body = kind === 'locked'
    ? 'Its encryption key could not be read. Restarting your phone and unlocking it usually fixes this. Nothing has been changed or deleted.'
    : kind === 'keyLost'
      ? 'The journal on this device cannot be opened because its encryption key is missing. This can happen after restoring a phone without its Keychain.'
      : kind === 'corrupt'
        ? 'Your saved journal could not be read. You can restore it from a backup snapshot kept on this device.'
        : 'Backup snapshots from a previous install were found on this device.';
  const notLoaded = kind === 'locked' || kind === 'keyLost';
  return (
    <View style={[StyleSheet.absoluteFill, { backgroundColor: p.bg, zIndex: 100, elevation: 100, paddingTop: insets.top + 28, paddingHorizontal: 20 }]}>
      <Text style={{ fontSize: 28, fontWeight: '800', color: p.text, marginBottom: 8 }}>{title}</Text>
      <Text style={{ color: p.textDim, fontSize: 15, lineHeight: 21, marginBottom: 20 }}>{body}</Text>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingBottom: 12 }}>
        {snaps.length ? (
        <View style={{ backgroundColor: p.surface, borderRadius: radius.card, borderWidth: 1, borderColor: p.border, paddingHorizontal: 16 }}>
          {snaps.map((s, i) => (
            <Pressable
              key={s.name}
              disabled={busy}
              onPress={() => restore(s)}
              style={({ pressed }) => [
                { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 14, borderTopWidth: i === 0 ? 0 : 1, borderTopColor: p.border },
                (pressed || busy) && { opacity: 0.5 },
              ]}
            >
              <Icon name="download" size={22} color={p.accent} />
              <View style={{ flex: 1 }}>
                <Text style={{ color: p.text, fontSize: 17, fontWeight: '600' }}>{fmtDateFull(s.date)}</Text>
                <Text style={{ color: p.textDim, fontSize: 13, marginTop: 1 }}>{`${s.days} day${s.days === 1 ? '' : 's'} logged`}</Text>
              </View>
              {busy ? <ActivityIndicator color={p.textDim} /> : <Icon name="chevronRight" size={20} color={p.textDim} />}
            </Pressable>
          ))}
        </View>
        ) : null}
        <Text style={{ color: p.textDim, fontSize: 13, lineHeight: 18, marginTop: 12 }}>
          {snaps.length
            ? (notLoaded
              ? 'You can carry on from a backup snapshot kept on this device. Newest first.'
              : 'Newest first. You can also import a backup file later from Settings.')
            : 'There are no backup snapshots on this device. If you exported your journal, you can import that file from Settings after starting fresh.'}
        </Text>
      </ScrollView>
      <View style={{ flexDirection: 'row', gap: 12, paddingBottom: insets.bottom + 12, paddingTop: 8 }}>
        {kind === 'locked' ? <Button title="Try again" disabled={busy} onPress={tryAgain} /> : null}
        <Button title="Start fresh" variant="ghost" disabled={busy} onPress={() => { if (letGo()) finish(); }} />
      </View>
    </View>
  );
}
