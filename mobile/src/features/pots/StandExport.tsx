/**
 * The hidden "Export test data" button under a strap stand test: builds the
 * partner document (lib/pots/standExport) and opens it in the shared prompt
 * sheet, where Share sends it as a .json file and Copy takes the text.
 *
 * Shown only while the switch on the support dump is on (store/partnerExport),
 * and only for a test the strap captured: a hand-entered or watch test has no
 * series behind it to send.
 */
import React from 'react';
import { Platform, View } from 'react-native';
import { useSheets } from '../../components/Sheet';
import { Button } from '../../components/ui';
import { PromptSheet } from '../PromptSheet';
import { buildStandExport, standExportFileName, stringifyStandExport } from '../../lib/pots/standExport';
import { getWaveform } from '../../store/store';
import { usePartnerExportOn } from '../../store/partnerExport';
import type { Entry } from '../../lib/types';

function appVersion(): string {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return String(require('expo-constants').default?.expoConfig?.version ?? 'unknown');
  } catch { return 'unknown'; }
}

export const isStrapStandTest = (r: Entry) => r.type === 'standTest' && r.source === 'polar';

export function StandExportButton({ entry }: { entry: Entry }) {
  const { openSheet } = useSheets();
  const on = usePartnerExportOn();
  if (!on || !isStrapStandTest(entry)) return null;
  const open = () => {
    const now = Date.now();
    const doc = buildStandExport({
      entry,
      waveform: getWaveform(String(entry.id)),
      appVersion: appVersion(),
      platform: Platform.OS,
      nowMs: now,
      utcOffsetMin: -new Date(now).getTimezoneOffset(),
    });
    openSheet((c) => (
      <PromptSheet
        controls={c}
        title="Stand test data"
        rangeText="JSON"
        subtitle="This test's heart rate, beat intervals and timing as one file. It leaves your phone only if you share or copy it."
        prompt={stringifyStandExport(doc)}
        file={{ name: standExportFileName(entry), mimeType: 'application/json' }}
      />
    ));
  };
  return (
    <View style={{ flexDirection: 'row', marginTop: 14 }}>
      <Button title="Export test data" variant="default" onPress={open} />
    </View>
  );
}
