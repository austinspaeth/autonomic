/**
 * Reports — doctor PDFs made on the phone, AI report prompts, and past reports.
 *
 * Layout follows the Claude Design comp "Reports View" (R1): a switch at the
 * top between making a new report and finding a past one. It is drawn in the
 * Insights card grammar (`InsightCard`, `CardRow`, ./insights/style), not a
 * language of its own, so the tab reads as the same app.
 *
 * The AI reports (`AiReportList`) live here and only here. Of the
 * doctor reports, the Autonomic Report (the one-page PDF, src/store/report.ts)
 * is live: a tap raises the "Generating report" pill, then the card with the
 * PDF, Download and Share. The Stand Test Report (every stand test overlaid,
 * then tabled) and the Medication and Activity Report (a timeline of every
 * medication and activity against HRV and resting HR, then its tables) take
 * the same path, and so does the Symptom Report. Past
 * reports lists the PDFs kept on this device, newest first, and shows its empty
 * state when there are none, never the comp's sample rows: a list of reports
 * nobody made would be fiction about the reader's own history.
 */
import React, { useEffect, useState, useSyncExternalStore } from 'react';
import { useIsFocused } from 'expo-router';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { Screen } from '../../src/components/Header';
import { HeaderBrand, HeaderCog } from '../../src/features/HeaderChrome';
import { BrandMark, Icon, type IconName } from '../../src/components/Icon';
import { HelpDot, Segmented } from '../../src/components/ui';
import { useToast } from '../../src/components/Toast';
import { GRADE_COLORS, radius, usePalette } from '../../src/theme';
import { CardRow, InsightCard } from '../../src/features/insights/Card';
import { AiReportList } from '../../src/features/insights/AskAi';
import { usePaywall } from '../../src/features/Paywall';
import { useTier } from '../../src/store/tier';
import { useSheets } from '../../src/components/Sheet';
import { hasMedsOrActivities, hasStandTests, hasSymptoms, listReports, reportPhase, reportsVersion, startReport, subscribeReport, type ReportFile } from '../../src/store/report';
import { openReportSheet, reportPeriod } from '../../src/features/Report';
import { pingViewOpened } from '../../src/store/ping';
import * as S from '../../src/features/insights/style';
import type { HelpContent } from '../../src/lib/help';

type View_ = 'new' | 'past';

/** `'brand'` draws the Autonomic logo mark in place of an icon. */
interface DoctorReport { id: string; icon: IconName | 'brand'; title: string; sub: string }

/** The doctor reports: the one page a doctor reads, the orthostatic workup a
 *  POTS specialist acts on, the "is the new drug working" timeline, and the
 *  symptom tracker. */
const DOCTOR_REPORTS: DoctorReport[] = [
  { id: 'visit', icon: 'brand', title: 'Autonomic Report', sub: 'One pager for doctor visit' },
  { id: 'pots', icon: 'standing', title: 'Stand Test Report', sub: 'Every test · HR rise and BP' },
  { id: 'meds', icon: 'pill', title: 'Meds and Activities', sub: 'What changed, and what followed' },
  { id: 'symptoms', icon: 'clipboard', title: 'Symptom Tracker Report', sub: 'Every symptom, day by day' },
];

const DOCTOR_HELP: HelpContent = {
  what: 'PDFs built on your phone from your own log. No account and no upload: print them, email them, AirDrop them or hand over the phone.',
  why: 'A doctor has minutes, not months. A short document with your real numbers makes the visit about what has changed rather than about remembering it.',
};

const AI_HELP: HelpContent = {
  what: 'Prompts built from your own log, from a full health report to a crash analysis or a summary for your next appointment. Each one has your data already in it, ready to paste into the AI you already use and trust.',
  why: 'Autonomic never sends your data to an AI. Nothing leaves your phone until you copy or share it yourself.',
};

const TILE_W = 150;

export default function ReportsScreen() {
  const p = usePalette();
  const toast = useToast();
  const [view, setView] = useState<View_>('new');
  // `see` R, the twin of Insights' `see` I: the two tabs compared on one route.
  const focused = useIsFocused();
  useEffect(() => { if (focused) pingViewOpened('reports'); }, [focused]);
  const soon = () => toast('Coming soon', 2000);
  const { openSheet } = useSheets();
  // Past reports: re-read whenever the tab is shown and whenever a report
  // finishes, so the one just made is already listed, and after a delete.
  const phase = useSyncExternalStore(subscribeReport, reportPhase, reportPhase);
  const stored = useSyncExternalStore(subscribeReport, reportsVersion, reportsVersion);
  const [past, setPast] = useState<ReportFile[] | null>(null);
  useEffect(() => {
    if (!focused || phase !== 'idle') return;
    let live = true;
    void listReports().then((r) => { if (live) setPast(r); });
    return () => { live = false; };
  }, [focused, phase, view, stored]);
  // The AI reports are Pro, exactly as on Insights: a free tier meets them and
  // the paywall answers the tap.
  const tier = useTier();
  const openPaywall = usePaywall('reports-ai');
  // The doctor PDFs are Pro too, behind their own wall letter (`D`), so the
  // dashboard can tell a PDF tap from an AI-report tap.
  const openPdfPaywall = usePaywall('reports-pdf');
  const pdfGuard = () => {
    if (tier !== 'free') return true;
    openPdfPaywall();
    return false;
  };
  const visitReport = () => { if (pdfGuard()) startReport('visit'); };
  // Nothing to report is said before any pill: a page with no tests on it
  // would be a document about nothing. No sheet is open here, so a toast shows.
  const standReport = () => {
    if (!pdfGuard()) return;
    if (hasStandTests()) startReport('stand');
    else toast('No stand tests yet. Add one under Readings, POTS Test.', 3500);
  };
  const medsReport = () => {
    if (!pdfGuard()) return;
    if (hasMedsOrActivities()) startReport('meds');
    else toast('Nothing to report yet. Log a medication or an activity first.', 3500);
  };
  const symptomReport = () => {
    if (!pdfGuard()) return;
    if (hasSymptoms()) startReport('symptoms');
    else toast('No symptoms logged in the last 90 days.', 3500);
  };
  const aiGuard = () => {
    if (tier !== 'free') return true;
    openPaywall();
    return false;
  };

  return (
    <Screen
      header={
        <View style={{ paddingHorizontal: 16, flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          <HeaderBrand />
          <View style={{ flex: 1 }}>
            <Segmented<View_>
              options={[{ val: 'new', label: 'New report' }, { val: 'past', label: 'Past reports' }]}
              value={view}
              onChange={setView}
            />
          </View>
          <HeaderCog />
        </View>
      }
    >
      {view === 'new' ? (
        <>
          <View style={[S.CARD_HEAD, { marginTop: 4 }]}>
            <Text style={[S.CARD_TITLE, { color: p.textDim }]}>For your doctor</Text>
            {/* The Cycle card's Beta pill, in the palette's violet. */}
            <View style={{ borderWidth: 1, borderColor: GRADE_COLORS.warning, borderRadius: radius.pill, marginLeft: 8, paddingHorizontal: 7, paddingVertical: 1.5 }}>
              <Text style={{ color: GRADE_COLORS.warning, fontSize: 10.5, fontWeight: '700', letterSpacing: 0.5, textTransform: 'uppercase' }}>Beta</Text>
            </View>
            <HelpDot title="For your doctor" text={DOCTOR_HELP} />
          </View>
          <Text style={[S.CARD_DESC, { color: p.textDim, marginBottom: 12 }]}>
            PDFs built on your phone. Print, email or AirDrop them.
          </Text>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            style={{ marginHorizontal: -16, marginBottom: 16 }}
            contentContainerStyle={{ paddingHorizontal: 16, gap: 10 }}
          >
            {DOCTOR_REPORTS.map((r) => <DoctorTile key={r.id} report={r} onPress={r.id === 'visit' ? visitReport : r.id === 'pots' ? standReport : r.id === 'meds' ? medsReport : r.id === 'symptoms' ? symptomReport : soon} />)}
          </ScrollView>

          <InsightCard title="AI reports" helpText={AI_HELP}>
            <View style={{ marginTop: 12 }}>
              <AiReportList guard={aiGuard} from="reports" />
            </View>
          </InsightCard>
        </>
      ) : past && past.length ? (
        <InsightCard title="Past reports" desc="Kept on this device. Open one to download or share it again.">
          <View style={{ marginTop: 4 }}>
            {past.map((f) => (
              <CardRow key={f.uri} onPress={() => openReportSheet(openSheet, f)}>
                <Icon name="report" size={17} color={p.text} />
                <View style={{ flex: 1 }}>
                  <Text style={[S.ROW_TITLE, { color: p.text }]}>{f.title}</Text>
                  <Text style={[S.ROW_SUB, { color: p.textDim }]}>{reportPeriod(f)}</Text>
                </View>
                <Icon name="chevronRight" size={15} color={p.textDim} />
              </CardRow>
            ))}
          </View>
        </InsightCard>
      ) : (
        <>
          <InsightCard
            title="No reports yet"
            desc="Doctor reports you make are kept here on this device. Open one again to download or share it."
          >
            <Pressable
              onPress={() => setView('new')}
              accessibilityRole="button"
              style={({ pressed }) => [S.CARD_BUTTON, { borderColor: p.accent, backgroundColor: p.accent }, pressed && { opacity: 0.7 }]}
            >
              <Text style={[S.CARD_BUTTON_TEXT, { color: '#fff' }]}>Make a report</Text>
            </Pressable>
          </InsightCard>
        </>
      )}
    </Screen>
  );
}

function DoctorTile({ report, onPress }: { report: DoctorReport; onPress: () => void }) {
  const p = usePalette();
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={`${report.title}. ${report.sub}`}
      style={({ pressed }) => [{
        width: TILE_W, borderWidth: 1, borderRadius: radius.card, borderColor: p.border, backgroundColor: p.surface,
        paddingVertical: 14, paddingHorizontal: 13, gap: 10,
      }, pressed && { opacity: 0.7 }]}
    >
      <View style={{ width: 34, height: 34, borderRadius: 12, backgroundColor: p.bg, alignItems: 'center', justifyContent: 'center' }}>
        {report.icon === 'brand'
          ? <BrandMark size={11} color={p.text} />
          : <Icon name={report.icon} size={17} color={p.text} />}
      </View>
      <View style={{ flex: 1, gap: 4 }}>
        <Text style={[S.ROW_TITLE, { color: p.text, fontSize: 14.5 }]}>{report.title}</Text>
        <Text style={[S.ROW_SUB, { color: p.textDim, fontSize: 12 }]}>{report.sub}</Text>
      </View>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5, borderTopWidth: 1, borderTopColor: p.border, paddingTop: 9 }}>
        <Icon name="lock" size={11} color={p.textDim} strokeWidth={2.4} />
        <Text style={{ fontSize: 11.5, fontWeight: '600', color: p.textDim }}>On device</Text>
      </View>
    </Pressable>
  );
}
