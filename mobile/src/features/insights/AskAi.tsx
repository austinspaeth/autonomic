/**
 * The AI reports: prompts the app builds from the user's own data for them to
 * paste into an AI of their choice. Listed on the Report tab (`AiReportList`).
 * The Insights tab used to carry a floating "Get AI Insights & Reports" pill
 * opening the same list in a sheet; it was removed when the Report tab arrived.
 */
import React, { useMemo, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import Animated from 'react-native-reanimated';
import { useAccordion } from '../../components/ui';
import { Icon } from '../../components/Icon';
import { useSheets } from '../../components/Sheet';
import { ACCENT, radius, usePalette } from '../../theme';
import { getState } from '../../store/store';
import { todayKey } from '../../lib/dates';
import { resolveProtocol } from '../../lib/scoring/day';
import { dayHasOwnData } from '../../lib/demo';
import {
  APPOINTMENT_CARD, CRASH_CARD, IMPACT_CARD, REPORT_CARDS, buildDataExport, buildDoctorPrompt, buildPrompt, reportDateRange,
  type ReportRange,
} from '../../lib/analysis/reports';
import type { ReportOrigin } from '../../lib/ping';
import { PromptSheet } from '../PromptSheet';
import { pingReport } from '../../store/ping';
import { profileCtx } from '../../lib/scoring';

/* ---------- the sheet ---------- */

/**
 * The state reports are built from: the user's own, always. Resolved at press time
 * off fresh store state so it can never disagree with what the view decided to
 * render — which is also why the sample-month fallback is gone from here. Insights
 * stopped showing demo data on an empty journal, so a report built from the sample
 * month would have been prose about somebody else's body, under a Pro button.
 */
const reportState = () => getState();

const RANGES: { val: ReportRange; label: string }[] = [
  { val: 'day', label: 'Today' },
  { val: 'week', label: 'Past week' },
  { val: 'month', label: 'Past month' },
  { val: 'year', label: 'Past year' },
];

/**
 * The AI reports list, shown in place on the Report tab's "AI reports" card.
 *
 * `guard` runs before anything opens and returns false to stop it: the Report
 * tab gates each tap (the paywall for a free tier).
 */
/** Every AI report the list offers; also the `rpt` ping's vocabulary. */
export type AiReportKind = 'data' | 'overall' | 'doctor' | 'appointment' | 'crash' | 'impact';

export function AiReportList({ guard, from = 'insights' }: {
  guard?: () => boolean;
  /** Which tab the list is on, so the `rpt` ping can tell them apart. */
  from?: ReportOrigin;
}) {
  const p = usePalette();
  const { openSheet } = useSheets();
  const [expanded, setExpanded] = useState(false);
  const acc = useAccordion(expanded);

  /**
   * How much data each period actually holds.
   *
   * This replaces a `toast('No data available for this period')` that could never
   * be seen: the sheet stack is an RN Modal, which paints above the toast layer, so
   * tapping "Today" on a day with nothing logged silently did nothing at all.
   * Showing the count up front makes the choice informed instead, and an empty
   * period simply can't be chosen.
   *
   * Counted with `dayHasOwnData` rather than `entryCount`, which counts loggable
   * entries and so reads zero for a day whose only content is water, a note or a
   * meal — content the export renders perfectly well. Resolved once when the sheet
   * opens; the journal cannot change while it is on screen.
   */
  const periods = useMemo(() => {
    const state = reportState();
    return RANGES.map((r) => {
      const { keys } = reportDateRange(r.val, todayKey(), state.days);
      return { ...r, n: keys.filter((k) => dayHasOwnData(state.days[k])).length };
    });
  }, []);

  const open = (kind: AiReportKind, range: ReportRange = 'all') => {
    if (guard && !guard()) return;
    pingReport(kind, from);
    const state = reportState();
    // The builders resolve their own keys from the range; only the label is needed
    // here. Nothing is gated on emptiness any more — an empty period is disabled in
    // the picker below, which is a visible answer rather than an invisible one.
    const { rangeText } = reportDateRange(range, todayKey(), state.days);
    const ctx = {
      ...profileCtx(state.profile),
      protocol: resolveProtocol(state.settings.protocol),
      customTypes: state.customTypes,
    };

    if (kind === 'data') {
      openSheet((c) => (
        <PromptSheet
          title="Data for prompt"
          rangeText={rangeText}
          prompt={buildDataExport(state, ctx, range, todayKey())}
          controls={c}
          closeAllOnCopy
          subtitle="Structured data only, no analysis prompt. Paste it into an AI to get specific reports or data back."
        />
      ));
      return;
    }

    if (kind === 'doctor') {
      openSheet((c) => <PromptSheet title="Medical summary for doctor" rangeText={rangeText} prompt={buildDoctorPrompt(state, ctx, range, todayKey())} controls={c} closeAllOnCopy />);
      return;
    }

    const [card, title] =
      kind === 'appointment' ? [APPOINTMENT_CARD, 'Prepare for my appointment']
        : kind === 'crash' ? [CRASH_CARD, 'Crash analysis']
          : kind === 'impact' ? [IMPACT_CARD, 'Impact statement']
            : [REPORT_CARDS.find((x) => x.id === 'overall')!, 'Full health report'];
    openSheet((c) => <PromptSheet title={title} rangeText={rangeText} prompt={buildPrompt(state, ctx, [card], range, todayKey())} controls={c} closeAllOnCopy />);
  };

  return (
    <View>
      {/* One container, and the periods slide open inside it. `useAccordion` is
          the app's shared collapse motion (Journal streak card, annual offer), so
          this opens exactly like every other expanding row: chevron rotating in
          place, measured height on a plain timing curve, never a spring. */}
      <View style={{ backgroundColor: p.sunk, borderColor: p.border, borderWidth: 1, borderRadius: 16, marginBottom: 9, overflow: 'hidden' }}>
        <ReportRow
          icon="download"
          title="Data for prompt"
          sub={expanded ? 'Pick a period' : 'Your numbers, no analysis prompt'}
          onPress={() => setExpanded((v) => !v)}
          chevStyle={acc.chevStyle}
          bare
        />
        <Animated.View style={[{ overflow: 'hidden' }, acc.bodyStyle]}>
          <View style={[acc.measureStyle, { paddingHorizontal: 11, paddingBottom: 11, gap: 7 }]} onLayout={acc.onContentLayout}>
            {periods.map((r) => {
              const empty = r.n === 0;
              return (
                <Pressable
                  key={r.val}
                  disabled={empty}
                  // Collapse on choose: the picker has served its purpose, and
                  // coming back to an already-open accordion reads as a stuck menu.
                  onPress={() => { setExpanded(false); open('data', r.val); }}
                  accessibilityRole="button"
                  accessibilityState={{ disabled: empty }}
                  accessibilityLabel={empty ? `${r.label}, nothing logged` : `${r.label}, ${r.n} days of data`}
                  style={({ pressed }) => [
                    {
                      flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10,
                      borderWidth: 1, borderColor: p.border, borderRadius: radius.control,
                      backgroundColor: p.surface2, paddingVertical: 12, paddingHorizontal: 14,
                    },
                    empty && { opacity: 0.45 },
                    pressed && { opacity: 0.7 },
                  ]}
                >
                  <Text style={{ color: p.text, fontSize: 14.5, fontWeight: '600' }}>{r.label}</Text>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                    <Text style={{ color: p.textDim, fontSize: 12.5 }}>
                      {empty ? 'nothing logged' : r.val === 'day' ? 'logged today' : `${r.n} ${r.n === 1 ? 'day' : 'days'}`}
                    </Text>
                    {empty ? null : <Icon name="chevronRight" size={15} color={p.textDim} />}
                  </View>
                </Pressable>
              );
            })}
          </View>
        </Animated.View>
      </View>

      <ReportRow icon="chart" title="Full health report" sub="Every tracked area, all time" onPress={() => open('overall')} />
      <ReportRow icon="clipboard" title="Medical summary for doctor" sub="Print-ready clinical document, all time" onPress={() => open('doctor')} />
      {/* Three that write something the person USES: a script for a visit, a
          look back at each crash, and a statement of what the illness costs
          them. lib/analysis/reports.ts says why each is an AI job. */}
      <ReportRow icon="stethoscope" title="Prepare for my appointment" sub="Questions to ask, and who to see" onPress={() => open('appointment')} />
      <ReportRow icon="trendDown" title="Crash analysis" sub="What led up to each crash, all time" onPress={() => open('crash')} />
      <ReportRow icon="user" title="Impact statement" sub="For work, school or disability" onPress={() => open('impact', 'year')} />

      <Text style={{ color: p.textDim, fontSize: 11.5, lineHeight: 17, marginTop: 8 }}>
        Nothing is sent anywhere by the app. Each of these builds a prompt you copy and paste yourself.
      </Text>
    </View>
  );
}

function ReportRow({ icon, title, sub, onPress, chevStyle, bare }: {
  icon: React.ComponentProps<typeof Icon>['name'];
  title: string;
  sub: string;
  onPress: () => void;
  /** When present, the chevron points DOWN and rotates via `useAccordion`. */
  chevStyle?: React.ComponentProps<typeof Animated.View>['style'];
  /** Rendered inside a container that already draws the card chrome. */
  bare?: boolean;
}) {
  const p = usePalette();
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      style={({ pressed }) => [
        { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 13 },
        !bare && { marginBottom: 9, backgroundColor: p.sunk, borderColor: p.border, borderWidth: 1, borderRadius: 16 },
        pressed && { opacity: 0.7 },
      ]}
    >
      <View style={{ width: 32, height: 32, borderRadius: 11, backgroundColor: p.accentSoft, alignItems: 'center', justifyContent: 'center' }}>
        <Icon name={icon} size={15} color={ACCENT} strokeWidth={2.1} />
      </View>
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text style={{ color: p.text, fontSize: 14.5, fontWeight: '700' }}>{title}</Text>
        <Text numberOfLines={1} style={{ color: p.textDim, fontSize: 12.5, marginTop: 2 }}>{sub}</Text>
      </View>
      {chevStyle
        ? <Animated.View style={chevStyle}><Icon name="chevron" size={16} color={p.textDim} /></Animated.View>
        : <Icon name="chevronRight" size={16} color={p.textDim} />}
    </Pressable>
  );
}
