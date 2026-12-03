/**
 * The completion tone (assets/sounds/tone.mp3, ~2 s).
 *
 * Played when an HRV reading finishes (baseline or training, any sensor:
 * `finishSession`), and twice in a strap stand test: when it is time to stand
 * up and when the test completes (`StandTestSession`). Those are the moments
 * somebody is sitting or lying still with the phone face down, eyes off the
 * screen, which is exactly when a sound says more than the haptic does.
 *
 * Three rules:
 *  - It plays even with the ringer switch on silent (`playsInSilentMode`): a
 *    cue for "stand up now" that a muted phone swallows is a stand test timed
 *    wrong, and the user started the reading on purpose. Other audio is ducked
 *    for the two seconds, never stopped.
 *  - Foreground only. The app declares no background audio (the expo-audio
 *    plugin is configured with `enableBackgroundPlayback: false`, so no
 *    `UIBackgroundModes audio` and no media-playback foreground service);
 *    a reading that finishes in the background already posts a notification.
 *  - It may never be the reason anything fails. expo-audio is loaded lazily
 *    and guarded, so a binary without it (an OTA reaching an older build) and
 *    a headless wake-up that never plays anything both stay silent.
 */
type Player = { play: () => void; seekTo: (s: number) => Promise<void> };

let player: Player | null | undefined;
let modeSet = false;

function load(): Player | null {
  if (player !== undefined) return player;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const audio = require('expo-audio') as typeof import('expo-audio');
    if (!modeSet) {
      modeSet = true;
      void audio.setAudioModeAsync({ playsInSilentMode: true, interruptionMode: 'duckOthers', shouldPlayInBackground: false }).catch(() => {});
    }
    player = audio.createAudioPlayer(require('../../assets/sounds/tone.mp3')) as unknown as Player;
  } catch {
    player = null;
  }
  return player;
}

/** Play the tone from the start. Silent on any failure. */
export function playTone(): void {
  try {
    const p = load();
    if (!p) return;
    void p.seekTo(0).catch(() => {}).finally(() => {
      try { p.play(); } catch { /* silent */ }
    });
  } catch { /* silent */ }
}
