/**
 * The "Export test data" button under a strap stand test: builds the
 * partner document (lib/pots/standExport) and opens it in the shared prompt
 * sheet, where Share sends it as a .json file and Copy takes the text.
 *
 * Shown on every tier, but only for a strap test whose beat log is in the sidecar: a hand-entered
 * or watch test, or a strap test from before beats were kept, cannot fill the
 * partner schema's required quality fields.
 */
import React, { useMemo } from 'react';
import { Platform, View } from 'react-native';
import { useSheets } from '../../components/Sheet';
import { Button } from '../../components/ui';
import { PromptSheet } from '../PromptSheet';
import { buildStandExport, canExportStandTest, standExportFileName, stringifyStandExport } from '../../lib/pots/standExport';
import { getWaveform } from '../../store/store';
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
  const strap = isStrapStandTest(entry);
  const ready = useMemo(() => strap && canExportStandTest(getWaveform(String(entry.id))), [strap, entry.id]);
  if (!ready) return null;
  const open = () => {
    const doc = buildStandExport({
      entry,
      waveform: getWaveform(String(entry.id)),
      appVersion: appVersion(),
      platform: Platform.OS,
      utcOffsetMin: -new Date(Date.parse(String(entry.startedAt)) || Date.now()).getTimezoneOffset(),
    });
    if (!doc) return;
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
