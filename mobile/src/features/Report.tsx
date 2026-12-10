/**
 * The Autonomic Report on screen: the "Generating report" pill, and the card
 * that shows the finished PDF with Download and Share under it.
 *
 * The flow is the health import's: a tap in the Reports tab starts the build
 * (`startReport`, src/store/report.ts), a pill in the floating slot says it is
 * happening, and when it is done the pill hands over to a card. The pill lives
 * in the root layout, inside the SheetProvider, so it can open that card from
 * wherever the user went in the meantime.
 *
 * The preview is the very page the PDF was printed from (kept beside it as
 * HTML), scaled to the card in a WebView: the same engine on both platforms,
 * so the preview cannot disagree with the file. Android's WebView cannot draw
 * a PDF at all, which is why it is not the PDF itself.
 *
 * Download is the system's own save dialog (`saveFileAs` in modules/app-env:
 * the Files export picker on iOS, the create-document dialog on Android), and
 * Share is the system share sheet. Every outcome is reported INSIDE the card,
 * never with `toast()`, which cannot be seen from inside a sheet.
 */
import React, { useEffect, useState, useSyncExternalStore } from 'react';
import { ActivityIndicator, Animated, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';
import { BlurView } from 'expo-blur';
import * as Sharing from 'expo-sharing';
import { SheetControls, SheetFooter, useSheets } from '../components/Sheet';
import { Button, ConfirmDeleteSheet } from '../components/ui';
import { useToast } from '../components/Toast';
import { Icon } from '../components/Icon';
import { radius, usePalette } from '../theme';
import { usePillAnchor } from '../store/fold';
import { pillDepth, recedeStyle, setPillSlotClaim, subscribePillSlot } from '../store/pillSlot';
import {
  REPORTS_DIR_NAME, deleteReport, readReportPage, reportPhase, subscribeReport, takeReportFailure, takeReportResult,
  type ReportFile,
} from '../store/report';
import { PAGE_H_PX, PAGE_W_PX, countPages, pageStackPx, withZoom } from '../lib/report/html';
import { addDays, dateFromKey } from '../lib/dates';
import { REPORT_DAYS, md } from '../lib/report/model';
import { openFile, saveFileAs } from '../../modules/app-env';
import { logError } from '../lib/diagnostics/errorLog';
import { StoreError } from './Paywall';

const PILL_H = 46;

/* ───────────────────────────── the pill ───────────────────────────── */

export function ReportPill() {
  const { openSheet } = useSheets();
  const toast = useToast();
  const anchor = usePillAnchor();
  const phase = useSyncExternalStore(subscribeReport, reportPhase, reportPhase);
  const depth = useSyncExternalStore(subscribePillSlot, () => pillDepth('report'), () => pillDepth('report'));
  const opacity = React.useRef(new Animated.Value(0)).current;
  const [shown, setShown] = useState(false);

  useEffect(() => {
    if (phase === 'generating') {
      setShown(true);
      setPillSlotClaim('report', true);
      Animated.timing(opacity, { toValue: 1, duration: 220, useNativeDriver: true }).start();
      return;
    }
    // Done: hand the slot back as the fade starts, then the card or the failure.
    setPillSlotClaim('report', false);
    Animated.timing(opacity, { toValue: 0, duration: 260, useNativeDriver: true }).start(() => setShown(false));
    const file = takeReportResult();
    if (file) openReportSheet(openSheet, file);
    const failed = takeReportFailure();
    // No sheet is open at this moment (the card opens only on success), so a
    // toast is visible here.
    if (failed) toast(failed, 3500);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase]);
  useEffect(() => () => setPillSlotClaim('report', false), []);

  if (!shown) return null;
  const r = recedeStyle(depth);
  const inner = (
    <View style={styles.row}>
      <ActivityIndicator size="small" color="#fff" />
      <Text numberOfLines={1} style={styles.label}>Generating report…</Text>
    </View>
  );
  return (
    <Animated.View pointerEvents="none" style={[styles.wrap, { ...anchor, opacity }]}>
      <View
        accessible
        accessibilityRole="progressbar"
        accessibilityLabel="Generating report"
        style={[styles.pill, { opacity: r.opacity, transform: [{ translateY: r.translateY }, { scale: r.scale }] }]}
      >
        {Platform.OS === 'android'
          ? <View style={[styles.stack, { backgroundColor: '#0a0a0e' }]}>{inner}</View>
          : <BlurView intensity={40} tint="dark" style={styles.stack}>{inner}</BlurView>}
      </View>
    </Animated.View>
  );
}

/* ───────────────────────────── the card ───────────────────────────── */

/** What a stored report covers, in the card and the Past reports list. The
 *  Autonomic Report is its fixed window; the Stand Test Report is every test
 *  up to the day it was made. */
export function reportPeriod(file: Pick<ReportFile, 'kind' | 'dk'>): string {
  const year = dateFromKey(file.dk).getFullYear();
  if (file.kind === 'stand') return `Every stand test to ${md(file.dk)}, ${year}`;
  return `${md(addDays(file.dk, -(REPORT_DAYS - 1)))} to ${md(file.dk)}, ${year}`;
}

type OpenSheet = ReturnType<typeof useSheets>['openSheet'];

/** The card, with the app's entry-card header: trash, then ✕. */
export const openReportSheet = (openSheet: OpenSheet, file: ReportFile) =>
  openSheet((c) => <ReportSheet file={file} controls={c} />, {
    destructive: { onPress: () => confirmDeleteReport(openSheet, file), label: 'Delete report' },
  });

/** Asked in the small one-question card, as every delete in the app is. A
 *  delete closes the whole stack: the card beneath shows a file that is gone. */
function confirmDeleteReport(openSheet: OpenSheet, file: ReportFile): void {
  openSheet((c) => (
    <ConfirmDeleteSheet
      title="Delete this report?"
      message="It will be removed from this phone. Copies you downloaded or shared are not affected."
      onConfirm={() => {
        c.closeAll();
        void deleteReport(file).catch((e) => logError('report.delete', e));
      }}
      controls={c}
    />
  ), { fitContent: true });
}

type Note = { kind: 'error' | 'info'; text: string } | null;

function ReportSheet({ file, controls: _controls }: { file: ReportFile; controls: SheetControls }) {
  const p = usePalette();
  const [busy, setBusy] = useState<'download' | 'share' | null>(null);
  const [note, setNote] = useState<Note>(null);
  const period = reportPeriod(file);
  // The page the PDF was printed from: the preview draws it, and it says how
  // many pages the PDF has. Loaded once here for both.
  const [html, setHtml] = useState<string | null>(file.html ?? null);
  const [loaded, setLoaded] = useState(!!file.html);
  useEffect(() => {
    if (loaded) return;
    let live = true;
    void readReportPage(file).then((h) => { if (live) { setHtml(h); setLoaded(true); } });
    return () => { live = false; };
  }, [file, loaded]);
  const pages = html ? countPages(html) : 0;

  const share = async () => {
    setNote(null);
    setBusy('share');
    try {
      if (!(await Sharing.isAvailableAsync())) {
        setNote({ kind: 'error', text: 'This device has no way to share the report.' });
        return;
      }
      await Sharing.shareAsync(file.uri, { mimeType: 'application/pdf', UTI: 'com.adobe.pdf', dialogTitle: `Share ${file.title}` });
    } catch (e) {
      logError('report.share', e);
      setNote({ kind: 'error', text: 'The report could not be shared.' });
    } finally {
      setBusy(null);
    }
  };

  // The system's own viewer: Quick Look on iOS, the default PDF app on
  // Android (which needs a content:// URI it is granted to read).
  const view = async () => {
    setNote(null);
    try {
      const uri = Platform.OS === 'android' ? await FileSystem.getContentUriAsync(file.uri) : file.uri;
      const out = await openFile(uri, 'application/pdf');
      if (out === 'missing') await share();
      else if (out === 'noapp') setNote({ kind: 'error', text: 'No app on this phone opens PDFs. Use Share or Download instead.' });
      else if (out === 'failed' || out === 'unavailable') setNote({ kind: 'error', text: 'The report could not be opened.' });
    } catch (e) {
      logError('report.view', e);
      setNote({ kind: 'error', text: 'The report could not be opened.' });
    }
  };

  const download = async () => {
    setNote(null);
    setBusy('download');
    try {
      const out = await saveFileAs(file.uri, file.name, 'application/pdf');
      if (out === 'saved') setNote({ kind: 'info', text: `Saved a copy as “${file.name}”.` });
      else if (out === 'missing') {
        // A binary built before the save dialog existed: the share sheet's
        // "Save to Files" is the way there.
        setBusy(null);
        await share();
      } else if (out === 'failed' || out === 'unavailable') {
        setNote({ kind: 'error', text: 'The save dialog could not be opened. Use Share to save the report instead.' });
      }
    } finally {
      setBusy(null);
    }
  };

  return (
    <View>
      <Text style={{ fontSize: 21, fontWeight: '700', color: p.text, lineHeight: 32, paddingRight: 58 }}>{file.title}</Text>
      <Text style={{ fontSize: 13, lineHeight: 19, color: p.textDim, marginTop: 2, marginBottom: 16 }}>
        {[period, pages ? `${pages} ${pages === 1 ? 'page' : 'pages'}` : '', `Saved in ${REPORTS_DIR_NAME} on this device`].filter(Boolean).join(' · ')}
      </Text>

      <ReportPreview file={file} html={html} loaded={loaded} onOpen={() => { void view(); }} />

      {note ? (
        <View style={{ marginTop: 14 }}>
          {note.kind === 'error'
            ? <StoreError text={note.text} />
            : (
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                <Icon name="check" size={15} color={p.textDim} />
                <Text style={{ flex: 1, fontSize: 13, lineHeight: 19, color: p.textDim }}>{note.text}</Text>
              </View>
            )}
        </View>
      ) : null}

      {/* The footer is already a row: the two buttons share it. */}
      <SheetFooter>
        <Button
          title={busy === 'download' ? 'Opening…' : 'Download'}
          icon="download"
          disabled={!!busy}
          onPress={() => { void download(); }}
          style={{ flex: 1 }}
        />
        <Button
          title={busy === 'share' ? 'Opening…' : 'Share'}
          icon="upload"
          variant="primary"
          disabled={!!busy}
          onPress={() => { void share(); }}
          style={{ flex: 1 }}
        />
      </SheetFooter>
    </View>
  );
}

/** Points between two pages in the preview. */
const PAGE_GAP = 10;

/**
 * The report at the card's width, every page of it, page under page with a
 * gap between them. The preview is as tall as the whole report and the sheet
 * itself scrolls, rather than a page-sized window scrolling inside a scrolling
 * sheet. A tap on any page opens the PDF in the system viewer.
 */
function ReportPreview({ file, html, loaded, onOpen }: {
  file: ReportFile; html: string | null; loaded: boolean; onOpen: () => void;
}) {
  const p = usePalette();
  const [w, setW] = useState(0);

  const zoom = w ? w / PAGE_W_PX : 0;
  const h = w ? Math.round(PAGE_H_PX * zoom) : 0;
  const pages = html ? Math.max(1, countPages(html)) : 1;
  const many = pages > 1;
  // The whole stack, scaled: every page plus the gaps between them.
  const stackH = w ? Math.ceil(pageStackPx(pages, PAGE_GAP / zoom) * zoom) : 0;
  // Loaded lazily, like every native-backed module on a tap path: a binary
  // without it shows the fallback instead of failing to open the card.
  const WebView = React.useMemo(() => {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      return (require('react-native-webview') as typeof import('react-native-webview')).WebView;
    } catch {
      return null;
    }
  }, []);

  const doc = w && html && WebView ? (
    <WebView
      originWhitelist={['*']}
      source={{ html: withZoom(html, zoom, many ? { gapPx: PAGE_GAP, gapColor: p.bg } : {}) }}
      style={{ width: w, height: many ? stackH : h, backgroundColor: many ? p.bg : '#fff' }}
      scrollEnabled={false}
      showsVerticalScrollIndicator={false}
      showsHorizontalScrollIndicator={false}
      javaScriptEnabled={false}
      setBuiltInZoomControls={false}
      // The page scales itself (a transform); Android must not refit it.
      scalesPageToFit={false}
      pointerEvents="none"
      accessibilityLabel={`Preview of the ${file.title}`}
    />
  ) : null;

  const fallback = (
    <View style={{ height: h || 300, alignItems: 'center', justifyContent: 'center', gap: 8 }}>
      {w && loaded && !html ? <Icon name="report" size={26} color="#8C8590" /> : <ActivityIndicator color="#8C8590" />}
      {w && loaded && !html ? <Text style={{ color: '#6B6371', fontSize: 13 }}>{file.name}</Text> : null}
    </View>
  );

  return (
    <View
      onLayout={(e) => setW(Math.floor(e.nativeEvent.layout.width))}
      style={[styles.paper, { height: (many && doc ? stackH : h) || 300, borderColor: p.border, backgroundColor: many ? p.bg : '#fff' }]}
    >
      <Pressable
        onPress={onOpen}
        accessibilityRole="button"
        accessibilityLabel={many ? `Open the ${file.title}, ${pages} pages` : `Open the ${file.title}`}
        style={{ flex: 1 }}
      >
        {doc ?? fallback}
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { position: 'absolute', left: 0, right: 0, alignItems: 'center', zIndex: 2 },
  pill: {
    height: PILL_H, borderRadius: 999, overflow: 'hidden', borderWidth: 1, borderColor: '#34343b',
    shadowColor: '#000', shadowOpacity: 0.35, shadowRadius: 20, shadowOffset: { width: 0, height: 10 }, elevation: 8,
  },
  stack: { backgroundColor: 'rgba(6,6,9,0.82)' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 9, height: PILL_H - 2, paddingHorizontal: 18, justifyContent: 'center' },
  label: { color: '#fff', fontSize: 14, fontWeight: '600' },
  paper: {
    backgroundColor: '#fff', borderRadius: radius.control, borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden',
  },
});
