/**
 * Small store-facing pieces shared by the paywall, the code card and the
 * Settings sheets. Kept out of ./Paywall so ./AccessCode can use them while
 * the paywall stacks the code card, without a require cycle.
 */
import React from 'react';
import { Linking, Text, View } from 'react-native';
import { Icon } from '../components/Icon';
import { radius, usePalette } from '../theme';
import { PRO_WEB_URL } from '../lib/billingUnavailable';

/** Upgrade when the store cannot sell: a one-time Pro code on the website.
 *  Every upgrade button the app draws goes here while `useBillingUnavailable()`
 *  is true, and nothing beside it may show a price or a discount. */
export const openProWebPage = () => { void Linking.openURL(PRO_WEB_URL).catch(() => {}); };

/** A store failure has to be reported INSIDE the sheet: the sheet stack is one
 *  RN Modal painted above the ToastProvider, so a toast here is invisible and
 *  the tap reads as a dead button (see CLAUDE.md). */
export function StoreError({ text }: { text: string }) {
  const p = usePalette();
  return (
    <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 9, padding: 12, borderRadius: radius.control, borderWidth: 1, borderColor: 'rgba(214,59,59,0.45)', backgroundColor: 'rgba(214,59,59,0.10)' }}>
      <Icon name="alert" size={16} color="#d63b3b" />
      <Text style={{ flex: 1, color: p.text, fontSize: 13, lineHeight: 19 }}>{text}</Text>
    </View>
  );
}

/** The same rule's other half: an action that SUCCEEDED inside a sheet has to
 *  say so inside it too. Restore is the case that needs it — a restore which
 *  finds the subscription you already hold changes nothing on screen, so
 *  without this the button is indistinguishable from a dead one. */
export function StoreOkNotice({ text }: { text: string }) {
  const p = usePalette();
  return (
    <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 9, padding: 12, borderRadius: radius.control, borderWidth: 1, borderColor: 'rgba(34,197,94,0.45)', backgroundColor: 'rgba(34,197,94,0.10)' }}>
      <Icon name="check" size={16} color="#22c55e" />
      <Text style={{ flex: 1, color: p.text, fontSize: 13, lineHeight: 19 }}>{text}</Text>
    </View>
  );
}
