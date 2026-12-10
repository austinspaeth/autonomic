/**
 * "How did you hear about Autonomic?" — a small card, asked once per install.
 *
 * The rules are in lib/heardFrom (pure + tested): an install with a completed
 * HRV reading, looking at the Journal with nothing open over it. This file is
 * the calm-moment wiring and the card.
 *
 * Six answers two to a row, each a plain button, and a full-width Other that
 * opens a field (Submit beneath it, disabled until something is typed; the words go to
 * `POST /ping/hdt`, the letter `O` to the counter). Tapping one sends the `hdy` ping with its
 * letter and closes the card. The ✕, a tap outside the card and Android back
 * all close it too, and that is final: the card is spent when it is RAISED
 * (`noteHeardFromAsked`, stamped before it renders), so it never comes back.
 * A close with no answer is reported as `X`, from the card's own unmount, since
 * the sheet has no dismiss callback and the unmount is the one thing every way
 * of closing it shares.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Platform, Text, View, type TextInputInstance } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { useSheets } from '../components/Sheet';
import { TextField } from '../components/Field';
import { Button } from '../components/ui';
import { heardFromDue } from '../lib/heardFrom';
import { heardFromMemory, noteHeardFromAsked } from '../lib/heardFromMemory';
import { hasHrvReading } from '../lib/hrvQuality';
import type { HeardFromAnswer } from '../lib/ping';
import { pingHeardFrom, postHeardFromText } from '../store/ping';
import { useStore } from '../store/store';
import { usePalette } from '../theme';
import { getSessionSnapshot, subscribeSession } from './hrv/sessionStore';

/** How long the Journal must sit calm before the card rises: lets a results
 *  card finish closing and the screen settle, so it never lands mid-motion. */
const SETTLE_MS = 1200;

/** Shown two to a row, in this order, with Other full width beneath. The
 *  store answer names the store this phone actually has; the ping's platform
 *  letter is what tells them apart. */
const ANSWERS: { key: HeardFromAnswer; label: string }[] = [
  { key: 'facebook', label: 'Facebook' },
  { key: 'store', label: Platform.OS === 'android' ? 'Google Play' : 'App Store' },
  { key: 'google', label: 'Google Search' },
  { key: 'tiktok', label: 'TikTok' },
  { key: 'instagram', label: 'Instagram' },
  { key: 'reddit', label: 'Reddit' },
  { key: 'doctor', label: 'Doctor or Clinic' },
  { key: 'friend', label: 'From a Friend' },
];
const ROWS = [ANSWERS.slice(0, 2), ANSWERS.slice(2, 4), ANSWERS.slice(4, 6), ANSWERS.slice(6, 8)];

function HeardFromCard({ close }: { close: () => void }) {
  const p = usePalette();
  const answered = useRef(false);
  // Every way of closing the card unmounts it; one that did not come through a
  // button is a close without an answer.
  useEffect(() => () => { if (!answered.current) pingHeardFrom('dismissed'); }, []);
  const pick = (a: HeardFromAnswer) => {
    if (answered.current) return;
    answered.current = true;
    pingHeardFrom(a);
    close();
  };
  // Other opens a field in its place, with Submit beneath it, disabled until
  // something is typed.
  // Opening the field is not an answer: closing the card from there is still
  // a close without one.
  const [typing, setTyping] = useState(false);
  const [text, setText] = useState('');
  const inputRef = useRef<TextInputInstance>(null);
  useEffect(() => { if (typing) inputRef.current?.focus(); }, [typing]);
  const submit = () => {
    if (answered.current || !text.trim()) return;
    answered.current = true;
    pingHeardFrom('other');
    postHeardFromText(text);
    close();
  };
  return (
    <View>
      <Text style={{ fontSize: 20, fontWeight: '700', color: p.text, marginBottom: 6, paddingRight: 48 }}>How did you hear about us?</Text>
      <Text style={{ fontSize: 14, color: p.textDim, lineHeight: 20, marginBottom: 18 }}>It helps us reach more people like you.</Text>
      <View style={{ gap: 10 }}>
        {ROWS.map((row) => (
          <View key={row[0].key} style={{ flexDirection: 'row', gap: 10 }}>
            {row.map((a) => <Button key={a.key} title={a.label} onPress={() => pick(a.key)} />)}
          </View>
        ))}
        {typing ? (
          <View>
            <TextField label="Where did you hear about us?" value={text} onChange={setText} inputRef={inputRef} style={{ flex: 0, marginBottom: 0 }} />
            <Button title="Submit" variant="primary" onPress={submit} disabled={!text.trim()} style={{ flex: 0, marginTop: 10 }} />
          </View>
        ) : (
          <View style={{ flexDirection: 'row' }}>
            <Button title="Other" onPress={() => setTyping(true)} />
          </View>
        )}
      </View>
    </View>
  );
}

/**
 * Raise the card at the first calm moment on the Journal. Called from the
 * Journal screen, which is the only place that knows it is the one on screen.
 */
export function useHeardFromPrompt(): void {
  const { openSheet, depth } = useSheets();
  // Once asked there is nothing to scan for; until then, any completed reading.
  const hasReading = useStore((s) => heardFromMemory().asked || hasHrvReading(s.state.days));
  const [focused, setFocused] = useState(false);
  useFocusEffect(useCallback(() => { setFocused(true); return () => setFocused(false); }, []));
  // Re-evaluate when a live reading starts or ends: a MINIMIZED reading leaves
  // the sheet stack empty, and the card must not land on a paced reading.
  const [, setTick] = useState(0);
  useEffect(() => subscribeSession(() => setTick((t) => t + 1)), []);
  useEffect(() => {
    const sub = AppState.addEventListener('change', () => setTick((t) => t + 1));
    return () => sub.remove();
  }, []);

  const moment = () => ({
    memory: heardFromMemory(),
    hasReading,
    journalFocused: focused,
    sheetDepth: depth,
    capturing: getSessionSnapshot().status !== 'idle',
    active: AppState.currentState === 'active',
  });
  const due = heardFromDue(moment());
  const momentRef = useRef(moment);
  momentRef.current = moment;
  // openSheet is a new function every render; held in a ref so a Journal
  // re-render does not restart the settle timer.
  const openRef = useRef(openSheet);
  openRef.current = openSheet;

  useEffect(() => {
    if (!due) return undefined;
    const t = setTimeout(() => {
      // Asked again at the moment of raising: anything may have opened in the
      // meantime, and a card that loses the race simply waits for the next calm.
      if (!heardFromDue(momentRef.current())) return;
      noteHeardFromAsked();
      pingHeardFrom('shown');
      openRef.current((c) => <HeardFromCard close={c.close} />, { fitContent: true });
    }, SETTLE_MS);
    return () => clearTimeout(t);
  }, [due]);
}
