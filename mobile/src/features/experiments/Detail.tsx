/**
 * ONE experiment, opened: the verdict, how each outcome compared, and the days
 * behind it.
 *
 * It wears the app's own grammar rather than a new one: `Section` blocks on the
 * sheet (the workout and sleep reports' shape), the Insights evidence chart
 * (`LineChart` with `marks` shading the days the result is about and leaving
 * unknown days as gaps), and the header pill's edit / delete / close.
 *
 * Every sentence is a fixed template from lib/experiments/copy. The name the
 * user typed is the sheet's title and appears nowhere else, so nothing here can
 * misspell, pluralise or misread it.
 *
 * Colour: a better change is Good green, a worse one Bad red, a non-finding
 * grey; a bar's OPACITY is how much evidence stands behind it. The verdict line
 * itself is white text with a tone dot, and nothing that grades the EVIDENCE
 * is ever red.
 */
import React, { useEffect, useMemo, useState } from 'react';
import { Text, TextInput, View } from 'react-native';
import { LineChart } from '../../components/charts';
import { Icon } from '../../components/Icon';
import { Section, SectionHead } from '../../components/summary';
import { Button, ConfirmDeleteSheet } from '../../components/ui';
import type { SheetControls } from '../../components/Sheet';
import { GRADE_COLORS, radius, usePalette } from '../../theme';
import { fmtShort, todayKey } from '../../lib/dates';
import { onDay } from '../../lib/analysis/buckets';
import { firstBaselineRmssd } from '../../lib/scoring/baseline';
import {
  collectingLine, contextLine, countsLine, dayState, delayLabel, gapText, GROUP_LABEL, keysBetween,
  LEGEND_GAPS, legendShaded, MAX_RUNNING, OUTCOME_LABEL, outcomeTone, runningCount, shiftedMarks,
  statesOf, summaryLine, type Group,
} from '../../lib/experiments';
import type { Experiment, ExperimentOutcome } from '../../lib/types';
import { getState, useStateWhen } from '../../store/store';
import { pingFinding } from '../../store/ping';
import { addExperimentAsTrigger, deleteExperiment, endExperiment, isTriggerNamed, keepTesting, NAME_MAX, renameExperiment } from '../../store/experiments';

export const GOOD_GREEN = GRADE_COLORS.good;
export const BAD_RED = GRADE_COLORS.crash;
/** The shaded days: the palette's one "noticed, not graded" colour, the same
 *  the Insights finding sheets shade with. */
const MARK = GRADE_COLORS.warning;

export function groupOf(e: Experiment): Group {
  return e.result ? e.result.verdict : 'collecting';
}

export function toneColor(g: Group, dim: string): string {
  return g === 'positive' ? GOOD_GREEN : g === 'negative' ? BAD_RED : dim;
}

export type OpenedFrom = 'journal' | 'insights' | 'past';

/* ---------- the diverging bars ---------- */

/** |effect| at which a bar reaches the end of its half. A rank-biserial of 0.6
 *  is a very large separation between two groups of days. */
const BAR_FULL = 0.6;
const LABEL_W = 118;
const VALUE_W = 64;

function OutcomeBar({ o }: { o: ExperimentOutcome }) {
  const p = usePalette();
  const tone = outcomeTone(o);
  const color = tone === 'good' ? GOOD_GREEN : tone === 'bad' ? BAD_RED : p.textDim;
  const visible = o.gap != null && gapText(o) !== '0';
  const share = visible ? Math.max(0.06, Math.min(1, Math.abs(o.effect) / BAR_FULL)) : 0;
  const higher = (o.gap || 0) > 0;
  // A finding is drawn at its evidence; a non-finding is a faint grey whisper.
  const opacity = tone ? 0.35 + 0.65 * o.strength : 0.45;
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', minHeight: 34 }}>
      <Text numberOfLines={1} style={{ width: LABEL_W, color: p.text, fontSize: 13.5 }}>{OUTCOME_LABEL[o.id]}</Text>
      <View style={{ flex: 1, height: 10, flexDirection: 'row', alignItems: 'center' }}>
        <View style={{ flex: 1, height: 8, borderTopLeftRadius: 4, borderBottomLeftRadius: 4, backgroundColor: p.bg, flexDirection: 'row', justifyContent: 'flex-end', overflow: 'hidden' }}>
          {visible && !higher ? <View style={{ width: `${share * 100}%`, backgroundColor: color, opacity, borderTopLeftRadius: 4, borderBottomLeftRadius: 4 }} /> : null}
        </View>
        <View style={{ width: 1.5, height: 14, backgroundColor: p.border }} />
        <View style={{ flex: 1, height: 8, borderTopRightRadius: 4, borderBottomRightRadius: 4, backgroundColor: p.bg, flexDirection: 'row', overflow: 'hidden' }}>
          {visible && higher ? <View style={{ width: `${share * 100}%`, backgroundColor: color, opacity, borderTopRightRadius: 4, borderBottomRightRadius: 4 }} /> : null}
        </View>
      </View>
      <Text numberOfLines={1} style={{ width: VALUE_W, textAlign: 'right', color: tone ? color : p.textDim, fontSize: 13.5, fontWeight: '700', fontVariant: ['tabular-nums'] }}>
        {gapText(o)}
      </Text>
    </View>
  );
}

function Compared({ outcomes }: { outcomes: ExperimentOutcome[] }) {
  const p = usePalette();
  return (
    <Section>
      <SectionHead title="Compared to other days" />
      <View style={{ flexDirection: 'row', marginTop: 10, marginBottom: 2 }}>
        <View style={{ width: LABEL_W }} />
        <View style={{ flex: 1, flexDirection: 'row', justifyContent: 'space-between' }}>
          <Text style={{ color: p.textDim, fontSize: 11.5 }}>lower</Text>
          <Text style={{ color: p.textDim, fontSize: 11.5 }}>higher</Text>
        </View>
        <View style={{ width: VALUE_W }} />
      </View>
      {outcomes.map((o) => <OutcomeBar key={o.id} o={o} />)}
      <Text style={{ color: p.textDim, fontSize: 12, marginTop: 8 }}>Fainter bar, less evidence.</Text>
    </Section>
  );
}

/* ---------- the evidence ---------- */

interface Evidence {
  keys: string[];
  rmssd: (number | null)[];
  marks: (number | null)[];
  lag: number;
  counts: { exposed: number; without: number; unknown: number };
}

function EvidenceBlock({ ev, color, context }: { ev: Evidence; color: string; context?: string | null }) {
  const p = usePalette();
  const [sel, setSel] = useState<number | null>(null);
  const last = (() => { for (let i = ev.rmssd.length - 1; i >= 0; i--) if (ev.rmssd[i] != null) return i; return -1; })();
  const at = sel != null && ev.rmssd[sel] != null ? sel : last;
  return (
    <Section>
      <SectionHead title="Evidence" />
      <Text style={{ color: p.text, fontSize: 13.5, marginTop: 6, fontVariant: ['tabular-nums'] }}>{countsLine(ev.counts)}</Text>
      {at >= 0 ? (
        <>
          <View style={{ marginTop: 14 }}>
            <SectionHead
              title="Morning RMSSD"
              value={String(Math.round(ev.rmssd[at] as number))}
              unit="ms"
              when={onDay(fmtShort(ev.keys[at]))}
            />
          </View>
          <View style={{ marginTop: 8 }}>
            <LineChart
              buckets={ev.keys.map((k) => ({ label: fmtShort(k) }))}
              series={[{ values: ev.rmssd, color }]}
              marks={ev.marks}
              markColor={MARK}
              height={160}
              hideHeader
              onSelect={setSel}
            />
          </View>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: 16, rowGap: 6, marginTop: 10 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 7 }}>
              <View style={{ width: 14, height: 10, borderRadius: 3, backgroundColor: MARK, opacity: 0.45 }} />
              <Text style={{ color: p.textDim, fontSize: 12 }}>{legendShaded(ev.lag)}</Text>
            </View>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 7 }}>
              <View style={{ flexDirection: 'row', gap: 4 }}>
                <View style={{ width: 5, height: 2, borderRadius: 1, backgroundColor: p.textDim }} />
                <View style={{ width: 5, height: 2, borderRadius: 1, backgroundColor: p.textDim }} />
              </View>
              <Text style={{ color: p.textDim, fontSize: 12 }}>{LEGEND_GAPS}</Text>
            </View>
          </View>
        </>
      ) : (
        <Text style={{ color: p.textDim, fontSize: 13, marginTop: 10 }}>No morning readings in this run yet.</Text>
      )}
      {context ? (
        <View style={{ flexDirection: 'row', gap: 8, alignItems: 'center', marginTop: 14, paddingVertical: 9, paddingHorizontal: 11, borderRadius: radius.card, backgroundColor: p.surface, borderWidth: 1, borderColor: p.border }}>
          <Icon name="info" size={15} color={p.textDim} />
          <Text style={{ flex: 1, fontSize: 12.5, lineHeight: 17, color: p.textDim }}>{context}</Text>
        </View>
      ) : null}
    </Section>
  );
}

/** The run still collecting, read live: the same columns the engine reads,
 *  without the cost of scoring every day. */
function liveEvidence(e: Experiment): Evidence {
  const s = getState();
  const keys = keysBetween(e.startDk, todayKey());
  const states = keys.map((k) => dayState(s.days[k], e.id));
  const counts = { exposed: 0, without: 0, unknown: 0 };
  states.forEach((st) => { if (st === 'on') counts.exposed++; else if (st === 'off') counts.without++; else counts.unknown++; });
  return { keys, rmssd: keys.map((k) => firstBaselineRmssd(s.days[k])), marks: shiftedMarks(states, 0), lag: 0, counts };
}

/* ---------- the sheet ---------- */

export function ExperimentSheet({ id, from, controls }: { id: string; from: OpenedFrom; controls: SheetControls }) {
  const p = usePalette();
  const state = useStateWhen((s) => [s.experiments, s.days, s.customTypes, s.hiddenTypes]);
  const e = state.experiments?.[id];
  const full = runningCount(state.experiments) >= MAX_RUNNING;

  // A result being read is the "fnd" event; a run still collecting is not one.
  useEffect(() => {
    if (getState().experiments?.[id]?.result) pingFinding(`experiment-${from}`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Deleted from its own header: nothing left to show.
  useEffect(() => { if (!e) controls.close(); }, [e, controls]);

  const ev = useMemo<Evidence | null>(() => {
    if (!e) return null;
    const r = e.result;
    if (!r) return liveEvidence(e);
    const states = statesOf(r.states);
    return {
      keys: keysBetween(r.startDk, r.at).slice(0, r.rmssd.length),
      rmssd: r.rmssd,
      marks: shiftedMarks(states, r.lag),
      lag: r.lag,
      counts: { exposed: r.exposed, without: r.without, unknown: r.unknown },
    };
  }, [e, state.days]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!e || !ev) return null;
  const r = e.result;
  const g = groupOf(e);
  const color = toneColor(g, p.textDim);
  const sub = r ? `${delayLabel(r.lag)} · ${r.days} days` : `${ev.keys.length} ${ev.keys.length === 1 ? 'day' : 'days'} so far`;
  const line = r ? summaryLine(r) : collectingLine(ev.counts.exposed, ev.counts.without);

  return (
    <View>
      {/* Held clear of the header pill (edit, delete, close) over the corner. */}
      <Text style={{ color: p.text, fontSize: 21, fontWeight: '800', letterSpacing: -0.3, paddingRight: 130, marginBottom: 14 }}>{e.name}</Text>

      <Section>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          <View style={{ width: 9, height: 9, borderRadius: 5, backgroundColor: color }} />
          <Text style={{ color: p.text, fontSize: 16, fontWeight: '700' }}>{GROUP_LABEL[g]}</Text>
        </View>
        <Text style={{ color: p.textDim, fontSize: 13, marginTop: 4 }}>{sub}</Text>
        <Text style={{ color: p.text, fontSize: 15, lineHeight: 21, marginTop: 10 }}>{line}</Text>
      </Section>

      {r ? <Compared outcomes={r.outcomes} /> : null}

      <EvidenceBlock
        ev={ev}
        color={g === 'positive' || g === 'negative' ? color : p.text}
        context={r?.context ? contextLine(r.context) : null}
      />

      {r?.verdict === 'negative' ? <TriggerOffer id={e.id} added={isTriggerNamed(state, e.name)} /> : null}

      <View style={{ flexDirection: 'row', gap: 10, marginTop: 4 }}>
        {e.status !== 'ended' ? (
          <Button title="End experiment" onPress={() => { endExperiment(e.id); controls.close(); }} />
        ) : null}
        {e.status !== 'running' ? (
          <Button
            title="Keep testing"
            variant="primary"
            disabled={full}
            onPress={() => { if (keepTesting(e.id)) controls.close(); }}
          />
        ) : null}
      </View>
      {e.status !== 'running' && full ? (
        <Text style={{ color: p.textDim, fontSize: 12.5, textAlign: 'center', marginTop: 10 }}>
          {`You have ${MAX_RUNNING} running. End one to test this again.`}
        </Text>
      ) : null}
      <Text style={{ textAlign: 'center', fontSize: 12, lineHeight: 17, color: p.textDim, marginTop: 16, paddingHorizontal: 8 }}>
        Patterns in your own log, not a cause.
      </Text>
    </View>
  );
}

/* ---------- a negative result, kept as a trigger ---------- */

/**
 * On a negative result only: keep the thing as one of the user's triggers, so
 * the trigger picker offers it by name from then on. Once it is there (added
 * here or by hand earlier, `isTriggerNamed`) the row says so instead, and a
 * failure is said inside the sheet, never with a toast.
 */
function TriggerOffer({ id, added }: { id: string; added: boolean }) {
  const p = usePalette();
  const [failed, setFailed] = useState(false);
  return (
    <Section>
      <SectionHead title="Triggers" />
      <Text style={{ color: p.textDim, fontSize: 13.5, lineHeight: 19, marginTop: 6, marginBottom: 12 }}>
        {added
          ? 'This is in your triggers, so you can log it from Triggers in your Journal.'
          : 'Add it to your triggers to log it from Triggers in your Journal.'}
      </Text>
      {added ? (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 7 }}>
          <Icon name="check" size={16} color={p.text} strokeWidth={2.6} />
          <Text style={{ color: p.text, fontSize: 14.5, fontWeight: '700' }}>Added to your triggers</Text>
        </View>
      ) : (
        <View style={{ flexDirection: 'row' }}>
          <Button title="Add as a trigger" onPress={() => setFailed(!addExperimentAsTrigger(id))} />
        </View>
      )}
      {failed && !added ? (
        <Text style={{ color: BAD_RED, fontSize: 12.5, marginTop: 8 }}>Could not add it. Try again, or add it from Triggers in your Journal.</Text>
      ) : null}
    </Section>
  );
}

/* ---------- edit and delete, from the header pill ---------- */

export function RenameSheet({ id, controls }: { id: string; controls: SheetControls }) {
  const p = usePalette();
  const cur = getState().experiments?.[id]?.name || '';
  const [name, setName] = useState(cur);
  const ok = !!name.trim();
  return (
    <View>
      <Text style={{ color: p.text, fontSize: 21, fontWeight: '800', letterSpacing: -0.2, paddingRight: 60, marginBottom: 14 }}>Rename experiment</Text>
      <TextInput
        value={name}
        onChangeText={setName}
        maxLength={NAME_MAX}
        autoFocus
        returnKeyType="done"
        onSubmitEditing={() => { if (ok && renameExperiment(id, name)) controls.close(); }}
        style={{ color: p.text, fontSize: 17, fontWeight: '600', backgroundColor: p.surface2, borderWidth: 1, borderColor: p.border, borderRadius: radius.control, paddingHorizontal: 14, paddingVertical: 13, marginBottom: 16 }}
        placeholderTextColor={p.textDim}
      />
      <View style={{ flexDirection: 'row' }}>
        <Button title="Save" variant="primary" disabled={!ok} onPress={() => { if (renameExperiment(id, name)) controls.close(); }} />
      </View>
    </View>
  );
}

export function DeleteExperimentSheet({ id, controls }: { id: string; controls: SheetControls }) {
  return (
    <ConfirmDeleteSheet
      title="Delete this experiment?"
      message="It and every day you checked it off will be removed from your journal. This can't be undone."
      onConfirm={() => { deleteExperiment(id); controls.closeAll(); }}
      controls={controls}
    />
  );
}
