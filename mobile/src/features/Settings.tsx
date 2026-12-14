/**
 * Menu / settings sheets: Profile, Theme, Devices, Apple Health, Import/Export.
 * Import/Export uses the exact PWA JSON format via the document picker + share.
 */
import React, { useState } from 'react';
import { Alert, Linking, Pressable, Text, View } from 'react-native';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system/legacy';
import Constants from 'expo-constants';
import * as Haptics from 'expo-haptics';
import { SheetControls, useSheets } from '../components/Sheet';
import { Button, Segmented, Toggle } from '../components/ui';
import { CheckField, DateField, HeightField, TextField, onlyNumeric } from '../components/Field';
import { EXERTION_BPM_MAX, EXERTION_BPM_MIN, validExertionBpm } from '../lib/exertion';
import { LINE_ABOVE_RESTING } from '../lib/budget/baseline';
import { BrandMark, Icon, IconName } from '../components/Icon';
import { useToast } from '../components/Toast';
import { radius, usePalette } from '../theme';
import { clearAllData, getState, replaceState, save, useAppState, useStore } from '../store/store';
import { deleteAllBackups } from '../lib/backup';
import { deleteAllReports } from '../store/report';
import { ageFromBirthday } from '../lib/dates';
import { CPAP_INTERRUPTED_AWAKE_MIN } from '../lib/scoring/day';
import { cmToInches, getUnits, heightCmText, weightText, weightToLb, weightUnit, type UnitSystem } from '../lib/units';
import { DATE_KEY_RE, assertImportVersion, isPlainObject } from '../lib/migrate';
import { CancelSurveySheet } from './CancelSurvey';
import { useIap, paywallBypassed, restore, priceOf, storeName, isMonthlySku, yearlySku } from '../store/iap';
import { getTrialDaysLeft, useAccessGrant, useTier } from '../store/tier';
import { AccessCodeSheet } from './AccessCode';
import { grantStatusText, showsAsPro } from '../lib/accessCode';
import { StoreError, StoreOkNotice, usePaywall } from './Paywall';
import { healthAppName } from '../lib/health';
import { DevicesScreen } from './Devices';
import { HealthScreen } from './Health';
import { CycleSettingsSheet } from './cycle/CycleSettings';
import { disableCycle } from '../store/cycle';
import { NotificationsRow } from './Reminders';
import { exportJson, openExportSheet } from './ExportSheet';
import { showWelcomeAgain } from './Onboarding';
import { PromptSheet } from './PromptSheet';
import { openWhatsNew } from './WhatsNew';
import { collectAppDiagnostics } from '../lib/diagnostics/collectApp';
import { formatAppDiagnostics } from '../lib/diagnostics/appReport';
// One address for every route into support: this card and the Insights failure
// state. A second copy is a second thing to forget when it changes, and the one
// the user is told to write to must be the one that is watched.
import { SupportCard } from './SupportCard';
import { disablePressure, enablePressure, usePressureStatus } from '../store/pressure';
import { isPingExcluded, pingFeature, setPingExcluded } from '../store/ping';
import { setPartnerExportOn, usePartnerExportOn } from '../store/partnerExport';
import { currentOta, versionLabel } from '../lib/otaRevision';

const PRIVACY_URL = 'https://autonomic.care/privacy-policy/';
const TERMS_URL = 'https://autonomic.care/terms-of-service/';

/** Hold the brand card this long to collect the whole-app support dump. Same
 *  duration as the Bluetooth and camera dumps: far past any accidental press,
 *  because it is a support tool rather than a feature. */
const DIAGNOSTICS_HOLD_MS = 8000;
/** The export sheet's own hold. Much shorter than the support dumps' 8s
 *  because it is not a support dump: it hides a feature testers are meant to
 *  REACH, not a diagnostic reached once by being told where it is. */
const EXPORT_HOLD_MS = 3000;

/** Collect and present the support dump. Collection touches native modules
 *  (camera, Bluetooth, health, watch) and takes a moment, so the haptic and
 *  toast confirm the hold landed rather than leaving a dead-feeling card. */
async function runAppDiagnostics(
  openSheet: (b: (c: SheetControls) => React.ReactNode) => void,
  toast: (m: string) => void,
) {
  Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
  toast('Collecting diagnostics…');
  try {
    const report = await collectAppDiagnostics();
    openSheet((c) => (
      <PromptSheet
        controls={c}
        title="App diagnostics"
        rangeText="App diagnostics"
        subtitle="A snapshot of this app's current state: version, permissions, connected services, subscription, storage and recent errors. Send it to support. It contains no health data and nothing that identifies you."
        prompt={formatAppDiagnostics(report)}
        header={<ExcludeDeviceSwitch />}
      />
    ));
  } catch {
    toast('Could not collect diagnostics');
  }
}

/** The owner's and testers' switch: this phone sends no analytics pings, so a
 *  test purchase (free and real to Play) never reaches the dashboard as a sale.
 *  Lives here rather than in Settings proper because nobody else needs it. */
function ExcludeDeviceSwitch() {
  const [on, setOn] = useState(isPingExcluded());
  const exportOn = usePartnerExportOn();
  return (
    <View style={{ marginTop: 12 }}>
      <CheckField
        label="Exclude this device from analytics"
        value={on}
        onChange={(v) => { setPingExcluded(v); setOn(v); }}
      />
      <CheckField
        label="Show stand test export"
        value={exportOn}
        onChange={setPartnerExportOn}
      />
    </View>
  );
}

export function MenuSheet({ controls }: { controls: SheetControls }) {
  const p = usePalette();
  const { openSheet } = useSheets();
  const state = useAppState();
  const tier = useTier();
  // A long access code (over 180 days left) reads as Pro on the row, the same rule the sheet
  // it opens follows.
  const gifted = useAccessGrant();
  const proByCode = tier === 'trial' && gifted && showsAsPro(getTrialDaysLeft());
  const toast = useToast();
  const pressure = usePressureStatus();
  // Row badge: `true` keeps the green "Connected" pill; a {text, color} pair
  // renders the same pill in any tint (e.g. the accent "Trial" state).
  // `onLongPress` is how a row hides a second, unlabelled destination behind
  // the same 8-second hold the brand card and the capture reports use.
  const item = (icon: IconName, title: string, sub: string, onPress: () => void, badge?: boolean | { text: string; color: string }, onLongPress?: () => void, holdMs: number = DIAGNOSTICS_HOLD_MS) => {
    const b = badge === true ? { text: 'Connected', color: '#22c55e' } : badge || null;
    const soft = (hex: string) => {
      const n = parseInt(hex.slice(1), 16);
      return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, 0.15)`;
    };
    return (
      <Pressable
        onPress={onPress}
        onLongPress={onLongPress}
        delayLongPress={onLongPress ? holdMs : undefined}
        style={({ pressed }) => [{ flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 15, borderTopWidth: 1, borderTopColor: p.border }, pressed && { opacity: 0.5 }]}
      >
        <Icon name={icon} size={22} color={p.textDim} />
        <View style={{ flex: 1 }}><Text style={{ color: p.text, fontSize: 17 }}>{title}</Text><Text style={{ color: p.textDim, fontSize: 13 }}>{sub}</Text></View>
        {b ? (
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5, backgroundColor: soft(b.color), paddingHorizontal: 9, paddingVertical: 4, borderRadius: 999 }}>
            <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: b.color }} />
            <Text style={{ color: b.color, fontSize: 12, fontWeight: '600' }}>{b.text}</Text>
          </View>
        ) : null}
      </Pressable>
    );
  };
  const appVer = Constants.expoConfig?.version ?? '1.0.0';
  // Which OTA on top of the store build this phone runs (lib/otaRevision).
  const ota = currentOta();
  return (
    <View>
      <Text style={{ fontSize: 21, fontWeight: '700', color: p.text, marginBottom: 16 }}>Settings</Text>
      {/* Near-black brand card, inset to match content: 18px left/right (content
          padding). Holding it for 8s opens the whole-app support dump — the
          same hidden gesture as the Bluetooth and camera reports, deliberately
          unlabelled so it's reached by being told about it, not by accident. */}
      <Pressable
        onLongPress={() => runAppDiagnostics(openSheet, toast)}
        delayLongPress={DIAGNOSTICS_HOLD_MS}
        style={{ marginBottom: 16, paddingVertical: 24, borderRadius: radius.card, backgroundColor: '#131315', flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 9 }}
      >
        <BrandMark size={26} />
        <Text style={{ fontSize: 22, fontWeight: '800', color: p.text, letterSpacing: -0.3 }}>Autonomic</Text>
      </Pressable>
      {item('user', 'Profile', 'Name, units, sex, birthday, height, weight, pacemaker, CPAP', () => openSheet((c) => <ProfileSheet controls={c} />))}
      <NotificationsRow />
      {item('bluetooth', 'Devices', 'Heart-rate straps', () => openSheet(() => <DevicesScreen />), !!state.settings.lastBleDeviceId)}
      {item('heart', healthAppName(), 'Read & write health data', () => openSheet(() => <HealthScreen />), !!state.settings.healthEnabled)}
      {/* Cycle-aware tracking, offered whatever the profile says: profile sex
          only ever drove the HRV norms. */}
      {item('droplet', 'Cycle', 'Cycle aware tracking', () => openSheet((c) => <CycleSettingsSheet controls={c} />),
        state.settings.cycle?.enabled ? { text: 'On', color: '#22c55e' } : undefined)}
      {pressure.available
        ? item('gauge', 'Barometric pressure', 'See if weather changes affect you', () => openSheet((c) => <PressureSettingsSheet controls={c} />, { fitContent: true }),
          pressure.on ? { text: 'On', color: '#22c55e' } : undefined)
        : null}
      {item('star', 'Subscription', 'Manage plan or restore', () => openSheet((c) => <SubscriptionSheet controls={c} />),
        tier === 'pro' || proByCode ? { text: 'Pro', color: '#22c55e' } : tier === 'trial' ? { text: 'Trial', color: p.accent } : undefined)}
      {/* Tap is the full JSON export it always was. Holding it for 3s opens the
          format + range sheet, which is in beta for testers, and
          `openExportSheet` is all a plain tap would need once it ships. */}
      {item('download', 'Export data', 'Download everything as JSON', () => exportJson(), undefined, () => openExportSheet(openSheet), EXPORT_HOLD_MS)}
      {item('upload', 'Import data', 'Replace everything from a JSON file', () => importData(controls, toast))}
      {item('trash', 'Clear all data', 'Erase everything on this device', () => openSheet((c) => <ClearDataSheet controls={c} />, { fitContent: true }))}
      {item('sparkles', 'Show welcome screen', 'Replay the first-run guide', () => { controls.closeAll(); showWelcomeAgain(); })}
      {item('info', 'Legal information', 'Disclaimer, privacy & terms', () => openSheet((c) => <LegalSheet controls={c} />))}
      {item('rocket', "What's new", `Release notes for v${appVer}`, () => openWhatsNew(openSheet))}
      <SupportCard />
      <View style={{ marginTop: 22 }}>
        <Text style={{ fontSize: 12.5, color: p.textDim, textAlign: 'center', lineHeight: 18 }}>
          We appreciate you for using Autonomic, we hope it genuinely helps you in your journey!
        </Text>
        <Text style={{ fontSize: 12.5, color: p.textDim, textAlign: 'center', marginTop: 4 }}>- Autonomic team</Text>
        <View style={{ height: 1, backgroundColor: p.border, marginVertical: 16 }} />
        <Text style={{ fontSize: 12, color: p.textDim, textAlign: 'center' }}>{versionLabel(appVer, ota.embedded, ota.revision)}</Text>
        <Text style={{ fontSize: 11, color: p.textDim, textAlign: 'center', marginTop: 16, lineHeight: 16 }}>
          Autonomic is a personal tracking tool, not a medical device. It does not diagnose or treat any condition. Discuss changes to medication, supplements, or your protocol with a clinician.
        </Text>
        <Text style={{ fontSize: 12, color: p.textDim, textAlign: 'center', marginTop: 16 }}>Built in Charleston, South Carolina 🇺🇸</Text>
        <Text style={{ fontSize: 12, color: p.textDim, textAlign: 'center', marginTop: 4 }}>© 2026 DiscoveryMark LLC</Text>
      </View>
    </View>
  );
}

/** The barometer's on/off, with what it does said once. The only place it can be
 *  switched OFF: the wizard row only ever turns it on. */
function PressureSettingsSheet({ controls }: { controls: SheetControls }) {
  const p = usePalette();
  const toast = useToast();
  const { on } = usePressureStatus();
  const [busy, setBusy] = useState(false);
  const turnOn = async () => {
    setBusy(true);
    const ok = await enablePressure();
    setBusy(false);
    if (ok) controls.close();
    else toast('Allow Motion & Fitness for Autonomic in Settings');
  };
  return (
    <View style={{ gap: 14 }}>
      <Text style={{ fontSize: 21, fontWeight: '700', color: p.text }}>Barometric pressure</Text>
      <Text style={{ fontSize: 15, lineHeight: 21, color: p.textDim }}>
        Your phone has a barometer. With this on, Autonomic records air pressure when you open the app and checks
        whether low pressure days line up with how you feel. You will only hear about it if they do.
      </Text>
      <Text style={{ fontSize: 15, lineHeight: 21, color: p.textDim }}>Nothing leaves your phone.</Text>
      {on
        ? <Button title="Turn off" variant="default" onPress={() => { disablePressure(); controls.close(); }} />
        : <Button title={busy ? 'Turning on…' : 'Turn on'} variant="primary" onPress={turnOn} />}
    </View>
  );
}

/** Said once, as the switch goes on: flipping it re-grades history, so the
 *  user should know what it does before they meet a different score. */
function PacemakerNoticeSheet({ controls }: { controls: SheetControls }) {
  const p = usePalette();
  return (
    <View>
      <Text style={{ fontSize: 20, fontWeight: '700', color: p.text, marginBottom: 8 }}>Scoring with a pacemaker</Text>
      <Text style={{ fontSize: 14, color: p.textDim, lineHeight: 20, marginBottom: 10 }}>
        A pacemaker sets the lowest rate your heart can drop to, so a low overnight or resting heart rate says more about its
        setting than about your recovery.
      </Text>
      <Text style={{ fontSize: 14, color: p.textDim, lineHeight: 20, marginBottom: 20 }}>
        This changes how your sleep and resting heart rate are computed. Your overnight low will no longer lower your sleep
        grade, and resting heart rate will no longer count toward your daily score. Both are still recorded and shown. Past
        days are re-scored the same way.
      </Text>
      <Button title="OK" variant="primary" onPress={() => controls.close()} />
    </View>
  );
}

/** The CPAP twin of the notice above: said once as the switch goes on, since
 *  past nights re-grade under it. */
function CpapNoticeSheet({ controls }: { controls: SheetControls }) {
  const p = usePalette();
  return (
    <View>
      <Text style={{ fontSize: 20, fontWeight: '700', color: p.text, marginBottom: 8 }}>Scoring with a CPAP</Text>
      <Text style={{ fontSize: 14, color: p.textDim, lineHeight: 20, marginBottom: 10 }}>
        Putting your mask back on or adjusting it wakes you for a moment, and most watches record each of those as time
        awake. That can mark a night as interrupted even when it felt restful.
      </Text>
      <Text style={{ fontSize: 14, color: p.textDim, lineHeight: 20, marginBottom: 20 }}>
        With this on, a night only counts as interrupted when your watch recorded more than {CPAP_INTERRUPTED_AWAKE_MIN} minutes
        awake in total. How long you slept and your overnight heart rate count the same as before. Past nights are re-scored
        the same way. This also applies to APAP and BiPAP.
      </Text>
      <Button title="OK" variant="primary" onPress={() => controls.close()} />
    </View>
  );
}

/** A label on the left, its two-way toggle on the right. */
const PROFILE_ROW = { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingTop: 8, paddingBottom: 12, paddingHorizontal: 4 } as const;
const PROFILE_SEG_W = 184;

function ProfileSheet({ controls }: { controls: SheetControls }) {
  const p = usePalette();
  const { openSheet } = useSheets();
  const prof = getState().profile;
  const [name, setName] = useState(prof.name || '');
  const [sex, setSex] = useState(prof.sex || '');
  const [birthday, setBirthday] = useState(prof.birthday || '');
  // Height and weight stay in their STORED units (inches, pounds) for the life
  // of the sheet; the metric fields are text over them. Flipping the units back
  // and forth therefore never drifts a value nobody edited.
  const [units, setUnitsDraft] = useState<UnitSystem>(getUnits());
  const [weight, setWeight] = useState(prof.weight || '');
  const [height, setHeight] = useState(prof.height || '');
  const [weightShown, setWeightShown] = useState(() => weightText(prof.weight, units));
  const [heightCm, setHeightCm] = useState(() => heightCmText(prof.height));
  const pickUnits = (u: UnitSystem) => {
    setUnitsDraft(u);
    setWeightShown(weightText(weight, u));
    setHeightCm(heightCmText(height));
  };
  const [pacemaker, setPacemaker] = useState(!!prof.pacemaker);
  const [cpap, setCpap] = useState(!!prof.cpap);
  // A hand-set exertion line for pacing. The box only matters while ticked,
  // and Save waits for a usable number rather than quietly dropping it.
  const [exertionOn, setExertionOn] = useState(prof.exertionBpm != null);
  const [exertionText, setExertionText] = useState(prof.exertionBpm != null ? String(prof.exertionBpm) : '');
  const exertionBpm = validExertionBpm(exertionText);
  const exertionBad = exertionOn && exertionBpm == null;
  const age = ageFromBirthday(birthday);
  return (
    <View>
      <Text style={{ fontSize: 21, fontWeight: '700', color: p.text, marginBottom: 16 }}>Profile</Text>
      <TextField label="Name (optional)" value={name} onChange={setName} />
      <Text style={{ fontSize: 13, lineHeight: 18, color: p.textDim, marginTop: -4, marginBottom: 14 }}>
        Only used to put your name on reports you make for your doctor.
      </Text>
      <View style={PROFILE_ROW}>
        <Text style={{ color: p.text, fontSize: 15, fontWeight: '600' }}>Sex</Text>
        {/* Tapping the chosen one again clears it: "not set" is a real answer,
            and it is the one this control has no segment for. */}
        <Segmented
          options={[{ val: 'Male', label: 'Male' }, { val: 'Female', label: 'Female' }]}
          value={sex}
          onChange={(v) => setSex(sex === v ? '' : v)}
          style={{ width: PROFILE_SEG_W }}
        />
      </View>
      <DateField
        label="Birthday"
        value={birthday}
        onChange={setBirthday}
        trailing={age != null ? (
          <View style={{ backgroundColor: 'rgba(255,255,255,0.05)', borderRadius: radius.pill, paddingHorizontal: 9, paddingVertical: 3 }}>
            <Text style={{ fontSize: 13.5, fontWeight: '600', color: p.textDim }}>{`${age} yrs`}</Text>
          </View>
        ) : null}
      />
      <View style={{ flexDirection: 'row', gap: 10 }}>
        {units === 'metric' ? (
          <TextField
            label="Height"
            unit="cm"
            value={heightCm}
            onChange={(t) => { const v = onlyNumeric(t); setHeightCm(v); setHeight(cmToInches(v)); }}
            keyboardType="decimal-pad"
          />
        ) : (
          <HeightField label="Height" value={height} onChange={setHeight} />
        )}
        <TextField
          label="Weight"
          unit={weightUnit(units)}
          value={weightShown}
          onChange={(t) => { const v = onlyNumeric(t); setWeightShown(v); setWeight(weightToLb(v, units)); }}
          keyboardType="decimal-pad"
        />
      </View>
      <Text style={{ color: p.textFaint, fontSize: 12.5, lineHeight: 18, marginHorizontal: 4, marginTop: 2, marginBottom: 18 }}>Age and sex set your healthy HRV ranges and heart rate zones.</Text>
      <Pressable
        onPress={() => {
          const v = !pacemaker;
          setPacemaker(v);
          if (v) openSheet((c) => <PacemakerNoticeSheet controls={c} />, { fitContent: true });
        }}
        accessibilityRole="switch"
        accessibilityState={{ checked: pacemaker }}
        style={{ flexDirection: 'row', alignItems: 'center', gap: 12, borderTopWidth: 1, borderBottomWidth: 1, borderColor: 'rgba(255,255,255,0.05)', paddingVertical: 14, paddingHorizontal: 4 }}
      >
        <View style={{ flex: 1 }}>
          <Text style={{ color: p.text, fontSize: 15, fontWeight: '600' }}>I have a pacemaker</Text>
          <Text style={{ color: p.textDim, fontSize: 12.5, marginTop: 2 }}>Resting heart rate stops counting toward scores</Text>
        </View>
        <Toggle on={pacemaker} />
      </Pressable>
      <Pressable
        onPress={() => {
          const v = !cpap;
          setCpap(v);
          if (v) openSheet((c) => <CpapNoticeSheet controls={c} />, { fitContent: true });
        }}
        accessibilityRole="switch"
        accessibilityState={{ checked: cpap }}
        style={{ flexDirection: 'row', alignItems: 'center', gap: 12, borderBottomWidth: 1, borderColor: 'rgba(255,255,255,0.05)', paddingVertical: 14, paddingHorizontal: 4 }}
      >
        <View style={{ flex: 1 }}>
          <Text style={{ color: p.text, fontSize: 15, fontWeight: '600' }}>I sleep with a CPAP</Text>
          <Text style={{ color: p.textDim, fontSize: 12.5, marginTop: 2 }}>Brief wake-ups no longer lower your sleep grade</Text>
        </View>
        <Toggle on={cpap} />
      </Pressable>
      <Pressable
        onPress={() => setExertionOn((v) => !v)}
        accessibilityRole="switch"
        accessibilityState={{ checked: exertionOn }}
        style={{ flexDirection: 'row', alignItems: 'center', gap: 12, borderBottomWidth: exertionOn ? 0 : 1, borderColor: 'rgba(255,255,255,0.05)', paddingVertical: 14, paddingHorizontal: 4, marginBottom: exertionOn ? 0 : 12 }}
      >
        <View style={{ flex: 1 }}>
          <Text style={{ color: p.text, fontSize: 15, fontWeight: '600' }}>I have my own exertion heart rate</Text>
          <Text style={{ color: p.textDim, fontSize: 12.5, marginTop: 2 }}>{`Pacing uses it instead of ${LINE_ABOVE_RESTING} bpm above your resting`}</Text>
        </View>
        <Toggle on={exertionOn} />
      </Pressable>
      {exertionOn ? (
        <View style={{ borderBottomWidth: 1, borderColor: 'rgba(255,255,255,0.05)', paddingTop: 4, marginBottom: 12 }}>
          <View style={{ flexDirection: 'row' }}>
            <TextField label="Exertion heart rate" unit="bpm" value={exertionText} onChange={setExertionText} keyboardType="numeric" />
          </View>
          {exertionBad && exertionText ? (
            <Text style={{ color: p.textDim, fontSize: 12.5, marginTop: -4, marginBottom: 12, marginHorizontal: 4 }}>{`Enter a heart rate from ${EXERTION_BPM_MIN} to ${EXERTION_BPM_MAX}.`}</Text>
          ) : null}
        </View>
      ) : null}
      <View style={[PROFILE_ROW, { paddingBottom: 20 }]}>
        <Text style={{ color: p.text, fontSize: 15, fontWeight: '600' }}>Units</Text>
        <Segmented
          options={[{ val: 'imperial', label: 'Imperial' }, { val: 'metric', label: 'Metric' }]}
          value={units}
          onChange={pickUnits}
          style={{ width: PROFILE_SEG_W }}
        />
      </View>
      <Button title="Save" variant="primary" disabled={exertionBad} onPress={() => {
        const s = getState();
        const cpapTurnedOn = cpap && !s.profile.cpap;
        s.profile = {
          ...(name.trim() ? { name: name.trim().slice(0, 80) } : {}),
          sex, birthday, weight: weight.trim(), height: height.trim(),
          ...(pacemaker ? { pacemaker: true } : {}), ...(cpap ? { cpap: true } : {}),
          ...(exertionOn && exertionBpm != null ? { exertionBpm } : {}),
        };
        s.settings.units = units;
        save();
        // A profile set to Male turns cycle-aware tracking off: the Journal card
        // and every phase adjustment go with it. The logged days stay, and
        // Settings → Cycle can still turn it back on.
        if (sex === 'Male' && s.settings.cycle?.enabled) disableCycle();
        if (cpapTurnedOn) pingFeature('cpap');
        controls.close();
      }} />
      <View style={{ height: 20 }} />
    </View>
  );
}

function SubscriptionSheet({ controls }: { controls: SheetControls }) {
  const p = usePalette();
  const { openSheet } = useSheets();
  const { isPro, products, activeSku } = useIap();
  const tier = useTier();
  const openPaywall = usePaywall('settings');
  const [busy, setBusy] = useState(false);
  const active = products.find((s) => s.productId === activeSku);
  const price = active ? priceOf(active, activeSku ?? yearlySku()) : undefined;
  const period = isMonthlySku(activeSku) ? 'month' : 'year';
  const daysLeft = getTrialDaysLeft();
  // Access held open by a code is not a trial that is about to be sold to.
  const gifted = useAccessGrant();
  // A long code reads as Pro: nothing to count down and nothing to sell.
  const proByCode = tier === 'trial' && gifted && showsAsPro(daysLeft);
  // Reported INSIDE the sheet, never by toast: the sheet stack is one RN Modal
  // painted above the ToastProvider, so a toast raised from here is invisible
  // and Restore reads as a dead button (see CLAUDE.md). It is the one control
  // that needs the positive case said out loud too — restoring the
  // subscription you already hold changes nothing else on this screen.
  const [restored, setRestored] = useState<'ok' | 'none' | null>(null);
  const onRestore = async () => {
    if (busy) return;
    setBusy(true);
    setRestored(null);
    const ok = await restore();
    setBusy(false);
    setRestored(ok ? 'ok' : 'none');
  };
  const status = isPro ? 'Subscription active'
    : tier === 'trial' && gifted ? grantStatusText(daysLeft)
    : tier === 'trial' ? `Free trial · ${daysLeft} day${daysLeft === 1 ? '' : 's'} left`
    : 'Free plan';
  const blurb = isPro
    ? `${price ? `Your plan renews ${period}ly at ${price}. ` : ''}Change your plan or cancel anytime in ${storeName()}. Cancelling keeps access until the period ends.`
    : proByCode
      ? 'You have Pro from an access code. Nothing to pay and nothing to cancel.'
    : tier === 'trial' && gifted
      ? 'You have full access from an access code. Nothing to pay and nothing to cancel.'
    : tier === 'trial'
      ? 'You have full access while your trial lasts. After it ends you keep journaling and unlimited HRV and POTS capture free forever; Pro unlocks your pacing budget and the deep-analysis tools.'
      : `You're on the free plan. Journaling, HRV and POTS captures stay free forever. Upgrade for your daily pacing budget, full history, Insights, POTS results, experiment results and AI reports, or restore a previous purchase from ${storeName()}.`;
  return (
    <View>
      <Text style={{ fontSize: 21, fontWeight: '700', color: p.text, marginBottom: 14 }}>Subscription</Text>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 14 }}>
        <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: isPro || proByCode ? '#22c55e' : tier === 'trial' ? p.accent : p.textDim }} />
        <Text style={{ color: p.text, fontSize: 15, fontWeight: '600' }}>{status}</Text>
      </View>
      <Text style={{ color: p.textDim, fontSize: 14, lineHeight: 21, marginBottom: 16 }}>{blurb}</Text>
      <View style={{ gap: 10 }}>
        {!isPro && !proByCode ? <Button title="Upgrade to Pro" variant="primary" onPress={() => { controls.close(); openPaywall(); }} /> : null}
        {/* Hidden from a subscriber, for whom a code
            would be spent and change nothing. A bypassed build (dev,
            TestFlight, sideload) reads as Pro with nobody having paid, and is
            where a code gets tried, so it shows there too. */}
        {!isPro || paywallBypassed() ? (
          <Button title="Redeem a code" variant="default" onPress={() => openSheet((c) => <AccessCodeSheet controls={c} />, { fitContent: true })} />
        ) : null}
        <Button title={busy ? 'Restoring…' : 'Restore purchase'} variant="default" disabled={busy} onPress={onRestore} />
        {/* Only while something is actually being paid for: a code or a trial
            has nothing to cancel. The card asks why, then sends them to the
            store, which is the only place a subscription can be cancelled. */}
        {isPro && !proByCode ? (
          <Button title="Cancel subscription" variant="danger" onPress={() => openSheet((c) => <CancelSurveySheet controls={c} />, { fitContent: true })} />
        ) : null}
        {restored === 'ok' ? <StoreOkNotice text="Subscription restored." /> : null}
        {restored === 'none' ? (
          <StoreError text={`No active subscription found on this ${storeName()} account.`} />
        ) : null}
      </View>
      <View style={{ height: 20 }} />
    </View>
  );
}

function LegalSheet({ controls }: { controls: SheetControls }) {
  const p = usePalette();
  const para = (t: string) => <Text style={{ color: p.textDim, fontSize: 14, lineHeight: 21, marginBottom: 14 }}>{t}</Text>;
  return (
    <View>
      <Text style={{ fontSize: 21, fontWeight: '700', color: p.text, marginBottom: 14 }}>Legal Information</Text>
      {para('Autonomic is a personal logging and educational tool. It is not a medical device, and it does not diagnose, treat, cure, or prevent any condition or provide medical advice. Scores, thresholds, and charts are for education and self-tracking only.')}
      {para('Always talk to your doctor before starting, stopping, or changing medications, supplements, exercise, or any part of your protocol. Never disregard professional medical advice because of something you saw in this app.')}
      {para('AI insights are prompts you paste into a third-party AI service of your choice (Claude, ChatGPT, Gemini, or others). Anything those services say comes from them, not from Autonomic. We only assemble your logged data for analysis.')}
      {para('Your data stays on this device. Autonomic has no accounts, no servers, and no analytics; nothing is collected or transmitted unless you export or share it yourself.')}
      <View style={{ flexDirection: 'row', gap: 10, marginTop: 4 }}>
        <Button title="Privacy Policy" variant="ghost" onPress={() => Linking.openURL(PRIVACY_URL)} />
        <Button title="Terms of Service" variant="ghost" onPress={() => Linking.openURL(TERMS_URL)} />
      </View>
      <View style={{ height: 8 }} />
      <Button title="Done" variant="primary" onPress={controls.close} />
      <View style={{ height: 20 }} />
    </View>
  );
}

/* ---------- clear all data ---------- */
const CLEAR_TAPS = 5;

/** Confirm card for the irreversible wipe. The tap counter lives in this
 *  component's state, so closing the sheet unmounts it and any partial count
 *  starts over — a stale "one more tap" can never be waiting on reopen. */
function ClearDataSheet({ controls }: { controls: SheetControls }) {
  const p = usePalette();
  const toast = useToast();
  const [taps, setTaps] = useState(0);
  const [busy, setBusy] = useState(false);
  const left = CLEAR_TAPS - taps;
  const days = useStore((s) => Object.keys(s.state.days).length);

  const onDelete = async () => {
    if (busy) return;
    if (left > 1) { setTaps((t) => t + 1); return; }
    setBusy(true);
    clearAllData();
    // The daily snapshots are plaintext journals in Documents; the wipe isn't
    // real until they're gone too.
    await deleteAllBackups();
    // So are the Autonomic Report PDFs: each one is a page of that journal.
    await deleteAllReports();
    controls.closeAll();
    toast('All data cleared');
  };

  return (
    <View>
      <Text style={{ fontSize: 21, fontWeight: '700', color: p.text, marginBottom: 10, paddingRight: 56 }}>Clear all data?</Text>
      <Text style={{ color: p.textDim, fontSize: 14.5, lineHeight: 22, marginBottom: 18 }}>
        {`This erases everything on this device: ${days} logged day${days === 1 ? '' : 's'}, your profile, settings, backup snapshots and saved reports. It cannot be undone. Export a copy first if you might want it back.`}
      </Text>
      <View style={{ flexDirection: 'row', gap: 10, marginBottom: 10 }}>
        {/* Both neutral: the accent IS red in this theme, so a primary Export
            button would read as destructive next to the real one. */}
        <Button title="Cancel" variant="default" onPress={controls.close} />
        <Button title="Export data first" variant="default" onPress={() => exportJson()} />
      </View>
      <Button title={busy ? 'Clearing…' : 'Delete everything'} variant="danger" disabled={busy} onPress={onDelete} />
      <Text style={{ fontSize: 13, textAlign: 'center', marginTop: 10, color: taps ? '#d63b3b' : p.textDim }}>
        {taps === 0 ? 'Tap 5 times to confirm' : left === 1 ? 'One more tap to erase everything' : `${left} more taps`}
      </Text>
      <View style={{ height: 8 }} />
    </View>
  );
}

/* ---------- import / export ----------
 *
 * The SUCCESS paths below toast, and may: each one calls `controls.closeAll()`
 * first, so the sheet stack is empty by the time the toast is raised. The
 * FAILURE paths cannot, because the sheet is still open underneath and the
 * stack is one RN Modal painted above the ToastProvider — a toast there is
 * invisible, and an export that silently does nothing is indistinguishable
 * from a dead button (see CLAUDE.md). They use Alert, which is a native
 * dialog and paints above the Modal, and which this file already uses for the
 * import confirm. */
async function importData(controls: SheetControls, toast: (m: string) => void) {
  try {
    const res = await DocumentPicker.getDocumentAsync({ type: 'application/json', copyToCacheDirectory: true });
    if (res.canceled || !res.assets?.[0]) return;
    const asset = res.assets[0];
    const text = await FileSystem.readAsStringAsync(asset.uri);
    // The picker copied the journal file into our cache; remove it now that it's read.
    await FileSystem.deleteAsync(asset.uri, { idempotent: true }).catch(() => {});
    const parsed: unknown = JSON.parse(text);
    // Structure check only — replaceState() runs the file through migrate(),
    // which sanitizes day keys and entries before anything reaches MMKV.
    const days = isPlainObject(parsed) ? parsed.days : undefined;
    if (!isPlainObject(days)) throw new Error('Not an Autonomic Journal file');
    assertImportVersion(parsed);
    const nDays = Object.keys(days).filter((k) => DATE_KEY_RE.test(k)).length;
    Alert.alert('Replace all data?', `This replaces everything on this device with the imported file (${nDays} day${nDays === 1 ? '' : 's'}). This cannot be undone.`, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Replace', style: 'destructive', onPress: () => { replaceState(parsed, asset.name); controls.closeAll(); toast('Imported'); } },
    ]);
  } catch (e) {
    Alert.alert('Import failed', (e as Error).message);
  }
}
