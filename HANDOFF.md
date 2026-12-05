# SySlate — Handoff

Last updated: 2026-12-04
Repo: `C:\Users\david\Desktop\SySlate` (remote `https://github.com/Eric5964/SySlate.git`)
Branch: `main`
Last commit: `c9f7b9f` — "Fix restore of play counts, artist lines fit by width, first tablet pass" (2026-12-03)
Working tree: **dirty** — 14 modified files, nothing committed. See section 5.

> This is the only handoff document in the repo. `src/native/AudioEngine.js` still refers to an
> "original handoff doc" that does not exist here; this file replaces it.

---

## 1. What the app is

SySlate is a personal local-music player for iOS (Expo/React Native, custom native audio engine).
It scans folders on the device, builds playlists from the folder structure, and plays audio through
`AVAudioEngine` with a large set of audiophile features: 10-band EQ, parametric custom EQ, per-device
and per-playlist/per-song EQ, volume leveling (within-track compressor + between-track loudness
matching), crossfade and fade ramps, shuffle modes, queue management, listening stats, lyrics, DJ-disc
visualizer, themes, and backup/export of all settings and listening history.

Not a streaming app. No backend, no accounts, no analytics. Everything is local (`AsyncStorage` +
files in the app's Documents directory).

---

## 2. Build and run

Stack (from `package.json`):

- Expo `~51`, React Native `0.74.5`, React `18.2.0`
- `react-native-gesture-handler ~2.16.1`, `react-native-screens 3.31.1`,
  `@react-navigation/native` v7 / `stack` v6 / `bottom-tabs` v7
- No TypeScript, no test runner, no ESLint/Jest config.

Commands:

```powershell
npm install --legacy-peer-deps     # CI uses --legacy-peer-deps --ignore-scripts
npm start                          # expo start --dev-client
npx expo run:ios                   # native build; requires macOS + Xcode
```

**This checkout is on Windows.** You cannot produce an iOS build locally. The release path is the
GitHub Actions workflow in `.github/workflows/build.yml`, which runs on a macOS runner, builds an
unsigned IPA, and creates a GitHub Release automatically.

If you only change JS, `npm start` + the Expo dev client on a device is enough. If you change
`ios/**` (Swift/Obj-C), the IPA must be rebuilt — a JS reload will *not* pick it up.

### Release safety (read before pushing)

The CI workflow triggers on **every push to `main`/`master`** and immediately:

1. bundles JS (`react-native bundle`, production),
2. runs `pod install`,
3. builds an unsigned IPA,
4. uploads it as an artifact, and
5. **creates a GitHub Release tagged `v<run_number>`**.

So a push to `main` is a release, even with broken/unfinished work. Prefer a branch + PR, or push
only when the tree is intentional. Note `paths-ignore: '**.md'`, so committing only docs will not
trigger a build.

---

## 3. Architecture map

Entry: `index.js` → registers `src/App` and starts `src/services/PlaybackService.js`
(remote-control / lock-screen / Bluetooth listeners; plays the role the old
`react-native-track-player` service used to).

```
src/
  App.js                     Navigation (bottom tabs + stacks), startup overlay, restore gating
  ErrorBoundary.js
  context/
    PlaybackContext.js       ~2700 lines. THE core: queue, session restore, EQ application,
                             crossfade coordination, native metadata pushes, sleep timer,
                             playback rate, queue mutations, listen hooks. Most bugs live here.
    LibraryContext.js        thin context (playlists/allSongs supplied by App)
    PreferencesContext.js    all user settings (mirrors storage.js keys)
    ThemeContext.js          accent/base colors, uploads custom backgrounds
  native/
    AudioEngine.js           JS wrapper over the native module; mirrors track-player API shape.
                             Also owns useProgress/usePlaybackState hooks and progress seeds.
  services/
    PlaybackService.js       remote commands, fades/ramps, crossfade orchestration, skip logic
  screens/
    PlayerScreen.js          ~2200 lines. Full player: art/lyrics/viz swap, seek bar gestures,
                             title/artist, play count, DJ disc, background art.
    PlaylistsScreen.js, PlaylistDetailScreen.js, AllSongsScreen.js,
    StatsScreen.js, SettingsScreen.js (very large), DebugLogScreen.js
  components/
    ArtistText.js            width-measured one-line artist list (whole names + " ...")
    MiniPlayer.js, QueueModal.js, EQModal.js, CustomEQ.js, EQGraph.js,
    SongVisualizer.js, DJDisc.js, StableArt.js, SwipeableRow.js,
    BottomSheet.js, PureSlider.js, ScreenBackground.js, Icons.js, ...
  utils/
    artists.js               split/join/format/fit artists
    storage.js               ~2000 lines. All persisted settings, play counts, history,
                             backup/import/export, device EQ, EQ presets
    files.js, tags.js, importMusic.js, durations.js, lyrics.js, embeddedArt.js,
    shuffle.js, sortedOrder.js, eq.js, customEQ.js, layout.js, progressSeed.js,
    transportRamp.js, vizPending.js, perf.js, debugLog.js, ...
ios/SySlate/
  AudioEngine.swift          ~5800 lines. AVAudioEngine, EQ node, loudness analysis,
                             crossfades, fades, queue, remote commands, metadata.
  AudioEngine.m              RCT_EXTERN_METHOD bridge declarations.
```

Conventions worth knowing:

- Comments are intentionally long and explain *why* a thing exists (often referencing a past bug).
  Match that style; do not "clean up" those comments away.
- Most logic is in huge files (`PlaybackContext.js`, `PlayerScreen.js`, `SettingsScreen.js`,
  `AudioEngine.swift`). Navigate by symbol search, not by reading top-to-bottom.
- `PlayerScreen` uses the **old** gesture-handler component API (`PanGestureHandler`,
  `TapGestureHandler`), not the newer `Gesture`/`GestureDetector` API.
- Gesture callbacks are wrapped in `useRef` on purpose (recreating them mid-gesture caused an RNGH
  crash). Keep `onScrubRef` / `onProgressGestureEvent` referentially stable.

---

## 4. What changed most recently (committed)

Commit `c9f7b9f` landed: play-count restore correctness, artist lines that fit by width
(`ArtistText` + `fitArtists`), and a first tablet layout pass. Read that commit before touching
artist display or stats rows.

---

## 5. Uncommitted work in the tree

`git status` at handoff:

```
 M ios/SySlate/AudioEngine.m
 M ios/SySlate/AudioEngine.swift
 M src/App.js
 M src/components/EQModal.js
 M src/components/MiniPlayer.js
 M src/components/QueueModal.js
 M src/context/PlaybackContext.js
 M src/native/AudioEngine.js
 M src/screens/AllSongsScreen.js
 M src/screens/PlayerScreen.js
 M src/screens/PlaylistDetailScreen.js
 M src/screens/SettingsScreen.js
 M src/utils/artists.js
 M src/utils/storage.js
```

This is **5 unrelated pieces of work in one dirty tree**. Do not `git add -A` and push blindly.
Commit them in logical chunks (see section 8).

### 5.1 Artist ellipsis fix (this session — JS only, uncommitted)

Goal: `"..."` must appear only when the text genuinely does not fit; never unconditionally.

Root cause found: `PlaybackContext` pre-formatted artists to the first two names plus `" ..."`
before pushing them into native metadata, so the capped string came back through the native queue,
current track, and saved sessions.

Changes:

- `src/utils/artists.js`
  - Removed `ARTIST_DISPLAY_MAX` and the `max` argument of `formatArtists`; it now returns the whole
    list.
  - `splitArtists` strips a trailing `" ..."` (whitespace + three dots) so old sessions/native
    metadata do not keep a stale ellipsis. Names that genuinely end in `...` with no preceding
    space are preserved (verified: `"Artist..."` stays intact).
- `src/context/PlaybackContext.js` — sends the full formatted list to native; removed both capped
  calls.
- `src/screens/PlayerScreen.js`, `src/components/MiniPlayer.js`,
  `src/components/QueueModal.js`, `src/screens/AllSongsScreen.js`,
  `src/screens/PlaylistDetailScreen.js` — removed now-unused `formatArtists` imports/variables;
  rendering goes through `ArtistText` (measured).
- `src/screens/SettingsScreen.js` — updated the explanatory comment.
- `src/components/ArtistText.js` is unchanged: it lays out a hidden copy of the full list at the
  real width and keeps the whole names that fit, then appends `" ..."` (`fitArtists`).

Status: syntax-checked; helper behavior verified with a Babel/Node harness. **Not yet tested on a
device.** See problems 6 and 7.

### 5.2 Progress-bar gesture fix (this session — JS only, uncommitted)

Goal: a mostly-vertical drag that starts on the seek bar must not grab/scrub it, must not change
audio, and must not cause a visible jump.

Changes in `src/screens/PlayerScreen.js`:

- `onProgressStateChange` no longer calls `onScrub(...)` (or arms the 1.2 s safety timer) on
  `BEGAN`. Nothing is grabbed until a real horizontal move is seen.
- `onProgressGestureEvent` now ignores movement until
  `abs(translationX) >= 10 && abs(translationY) < abs(translationX)`; only then does it set
  `realDragMovedRef` and start updating `dragRatio`.
- Removed `abortScrub()` and its ref. Vertical failures used to restart the bar from the last
  polled position (up to ~0.5 s behind), which read as a jump. Now a gesture that never became a
  horizontal drag simply returns on END/CANCELLED/FAILED without touching the bar or committing.
- Added `maxDist={12}` to the `TapGestureHandler` so a short drag is not mistaken for a tap-to-seek.

The hold-on-bar backstop timer still exists: it is re-armed inside `onScrub` on every non-commit
update (1.2 s), so hold-then-commit still works.

Status: syntax-checked. **Not tested on a device.** See problem 8.

### 5.3 EQ switch + pre-amp + loudness (native, in progress)

- New native bridge methods, added to `ios/SySlate/AudioEngine.swift`,
  `ios/SySlate/AudioEngine.m`, and `src/native/AudioEngine.js`:
  - `setEQBandsWithPreAmp(bands, preAmp)`
  - `setEQParametricWithPreAmp(freqs, gains, bandwidths, types, preAmp)`
  - JS falls back to two separate calls on builds without the new methods.
- `PlaybackContext.applyEQPreset` now uses the combined call, so bands + pre-amp (+ leveling gain)
  change in one step instead of three staggered calls (which was audible as a burst/dip).
- Swift helper refactors: `applyEQBandValues`, `applyEQParametricValues`, `applyLoudnessForEQNow`
  (30 ms glide).
- Volume Leveling semantics changed: `eqResponsePower()` now returns a flat array of 1s, so the
  per-song gain is computed from the song alone and **no longer includes the EQ or pre-amp**.

Status: compiles conceptually, but **never built**. This is the highest-risk item in the tree.

### 5.4 Device EQ / backup / play-count import hardening

- `AudioEngine.swift` — Bluetooth outputs are keyed by `portName` instead of port type + UID, so a
  car no longer appears twice (A2DP for music, HFP for calls). Non-Bluetooth keys unchanged.
- `src/utils/storage.js`
  - `getDeviceEQ` migrates old `BluetoothA2DPOutput|…` / `BluetoothHFP|…` / `BluetoothLE|…` entries
    to `bluetooth|<name>`, preferring the A2DP entry.
  - `writeBackup` is now serialized through a promise queue; `readBackup` awaits the queue. Fixes
    two near-simultaneous settings writes losing one patch.
  - `exportAllSettings` flushes the deferred listen/history queues before exporting, so the newest
    seconds are not missing.
  - `importAllSettings` clears `playCountCache`, `looseIndex`, `idCountIndex` so freshly imported
    counts are not shadowed by cached ones.
- `PlaybackContext.playSongFromPlaylist`: removed `clearVizPending()` when ignoring a tap during the
  first half of a crossfade (it was clearing the marker of the song fading *in*).
- `EQModal.js` — fixed-height assign buttons and a reserved two-button footer block so the modal's
  height/list does not shift as the EQ selection changes.
- `App.js` — only a comment change (whole-width back swipe is intentional).
- `SettingsScreen.js` — `paddingBottom: 0` on the device EQ list container (the previous padding
  duplicated the section's own spacing).

### 5.5 Small notes

- The `PanGestureHandler` in `PlayerScreen.js` has exactly one `onHandlerStateChange`,
  `activeOffsetX` and `failOffsetY`. An earlier grep made it look duplicated because the search
  contexts overlapped; do not "fix" that by removing anything.
- The progress-bar thresholds (`activeOffsetX ±6` and the custom 10 px gate) should stay in sync if
  you tune them.

---

## 6. Problems, risks, and open questions

Ordered roughly by importance.

1. **Nothing is committed.** Five independent changes sit in one dirty tree. If the machine is lost,
   all of it is gone, and any push to `main` publishes a release containing all of it. Commit in
   chunks (section 8) before doing anything else, on a branch if possible.

2. **The native EQ work is unbuilt and the semantics are ambiguous.** `eqResponsePower()` now
   returns all 1s, which makes `applyLoudnessForEQNow` / `refreshLoudnessForEQ` a no-op (the target
   gain never changes when the EQ changes), even though the new combined bridge calls are built
   around "the gain is worked out for the new EQ and applied with the EQ itself." Confirm the
   intended behaviour with the product owner:
   - If leveling should be EQ-independent (comment says so), the gain-glide machinery and
     `currentLoudnessBands` tracking are dead code and should be removed/simplified.
   - If leveling should still account for the EQ (what the old code did), `eqResponsePower()` is a
     regression and will make songs noticeably louder/quieter when a heavy EQ is applied.
   - Either way, existing songs have saved `bands`; their gain is recomputed from bands on next play,
     so overall loudness can shift versus the previous build. Test with a few real tracks.
   - `biquadPower` in `AudioEngine.swift` is now unused. Swift will warn (not fail).

3. **A full native rebuild is required** to exercise 5.3/5.4. You are on Windows; use the CI build on
   a branch, or build on a Mac. A Metro reload only exercises the JS fallback paths. Verify:
   - EQ preset switch mid-song has no burst/dip.
   - Custom (parametric) EQ switch behaves the same.
   - Pre-amp still applies.
   - Volume Leveling still evens songs out, and the level is sane.
   - A car/Bluetooth headset appears once in Device EQs, and its EQ survives reconnect.

4. **Temporary debug logging is still in the tree.**
   - `src/screens/PlayerScreen.js`: many `[SEEK-DEBUG]` logs on every scrub/commit.
   - `src/services/PlaybackService.js` (~line 580): `[RAMP-DEBUG]`, explicitly marked temporary
     ("safe to strip once diagnosed").
   Strip or gate these before a release; they are noisy in device logs.

5. **Stale header comment** in `src/native/AudioEngine.js` says it is "Not wired into
   PlaybackService.js/PlaybackContext.js yet on purpose." It *is* wired (`index.js` starts
   `PlaybackService`; both import it). Fix the comment so the next agent is not misled.

6. **Artist ellipsis edge cases (device-test these):**
   - `ArtistText` renders the full, unmeasured string on the first layout pass, then swaps to the
     fitted string when the hidden copy reports its layout. On a narrow line this can show one frame
     of clipped text. If it is visible, initialize from a width estimate or render the hidden copy
     first.
   - `ArtistText` short-circuits when there is only one artist (`parts.length < 2`): that path is a
     plain `numberOfLines={1}` and relies on native ellipsis. So a single very long name is cut by
     the OS, possibly mid-name. Matches the requirement, but the behaviour differs from multi-artist
     lines.
   - `fitArtists` always appends `" ..."`, even when even one name does not fit. In that case the
     ellipsis is pushed off-screen and the OS clips the name anyway. Consider returning just the
     first name (no ellipsis) or letting the OS handle it when `k === 1` and it still overflows.
   - The full artist list is now pushed to iOS Now Playing / lock screen / CarPlay. iOS truncates it
     its own way (it can cut mid-name). That was accepted, but check those surfaces.
   - Old saved sessions keep only the capped text (the third+ artist names were never stored), so the
     cleanup can remove the stale `" ..."` but cannot recover the missing names until the session is
     rebuilt/played again. Not a bug, just don't expect old sessions to suddenly show every artist.

7. **No tests, no lint, no typecheck.** The only local verification available is a syntax parse:

   ```powershell
   node -e "const fs=require('fs');const p=require('@babel/parser');for(const f of ['src/screens/PlayerScreen.js','src/utils/artists.js']){try{p.parse(fs.readFileSync(f,'utf8'),{sourceType:'module',plugins:['jsx']});console.log('ok',f)}catch(e){console.log('FAIL',f,e.message);process.exit(1)}}"
   ```

   CI runs the real bundle step, so a syntax error fails the release build. Behavioural regressions
   can only be caught by running the app on a device.

8. **Progress-bar gesture trade-offs to validate:**
   - The scrub-start gate is `abs(tx) >= 10 && abs(ty) < abs(tx)`. A true 45-degree diagonal never
     starts until horizontal dominates; this may feel sticky. Tune the ratio or threshold if so.
   - The 10 px gate is separate from `activeOffsetX ±6`; two constants to keep consistent.
   - A started scrub that then moves vertically past `failOffsetY ±14` fails the pan. Because
     `realDragMovedRef` is already true, the END/FAILED path **commits** a seek at the last X. Decide
     whether a failed pan should instead abort without seeking.
   - A horizontal drag shorter than ~10 px can resolve as a tap (`maxDist=12`) and seek to the
     release point. Probably fine, but it is a deliberate consequence of the gate.
   - Device checklist: vertical swipe starting on the bar closes the player and does not change
     audio/bar; horizontal scrub seeks on release; tap seeks; hold still 1.2 s commits and does not
     double-commit on release; scrub during a crossfade does not break the fade.

9. **Bluetooth device EQ keyed by name** has failure modes: two outputs with the same name (common
   with generic "Car" / "AirPods" names) share one EQ entry; renaming a device creates a new entry;
   old per-port keys are migrated on read but are not deleted from `AsyncStorage` until the next
   `setDeviceEQ` write. Acceptable, but document it for the user if it surprises them.

10. **Backup write queue can block reads.** `readBackup` awaits `backupQueue`; a hung filesystem write
    (no timeout anywhere) would stall backup/restore reads indefinitely. Low probability, but if
    restore ever hangs, this is the first place to look. Also confirm nothing relies on
    `writeBackup` being fire-and-forget with respect to ordering.

11. **`app.json` inconsistencies:**
    - `platforms: ["ios"]` but an `android.package` (`com.patch.syslate`) is configured.
    - `supportsTablet: false` even though the last commit is "first tablet pass" and layout code
      handles tablets. Decide whether iPad support is actually shipping.
    - iOS bundle id is `com.david.syslate`; Android's is `com.patch.syslate`. Only matters if Android
      is ever built.

12. **`EQModal.js` constant ordering is fragile.** `BTN_H` is declared *after* the component but
    before `StyleSheet.create`, and is referenced inside the component's JSX. This works (render
    happens after module init), but it is easy to break by moving the styles. Consider hoisting the
    constant to the top of the file.

13. **Legacy-format scope:** `splitArtists`'s trailing `" ..."` cleanup applies to every caller,
    including genuine names that end in `" ..."` (space before the dots). Extremely unlikely, but if
    a real artist is affected, restrict the strip to values that were loaded from session/native
    metadata rather than to all input.

---

## 7. Where the bodies are buried

Short list of high-risk, frequently-regressed areas, based on the commit history and comments:

- **Progress bar** (`PlayerScreen.js`): seek commit guards, `dragRatio` vs. the poll, drift
  correction, crossfade phase 1/2 handling, "bar jumps to 0:00" class of bugs. Many commits are
  attempts at this.
- **Ramps/fades** (`PlaybackService.js` + native): fade ownership lock, `rampTimer`, skip during
  ramp, silence trim, crossfade halves. See `[RAMP-DEBUG]`.
- **Session restore** (`PlaybackContext.restoreSession`): cold launch must not autoplay; native
  snapshot + AsyncStorage must agree; artist strings may be legacy-capped.
- **Queue identity**: `_qid` (per-queue-instance id) vs. song `id`. Mixing them causes wrong-track
  seeks, wrong play counts, and duplicate queue entries. Always compare the right one.
- **Play counts**: newer keys are id-based (`playCountKeyN`/`baseCountKeyN`) with legacy
  path/id fallbacks; caches (`playCountCache`, `looseIndex`, `idCountIndex`) must be cleared on
  import/reset.
- **EQ application**: `applyEQPreset` is the single funnel; it now uses combined native calls. EQ
  layering (`eqLayer`, per-song, per-playlist, per-device) is easy to get wrong.
- **Gesture stability**: see section 3. Recreating `onScrub`/`onProgressGestureEvent` mid-gesture
  crashed RNGH before.

---

## 8. Suggested next steps

1. **Commit the current work in logical chunks** (on a branch, because `main` = release):
   - artist ellipsis: `utils/artists.js`, `PlaybackContext.js`, `PlayerScreen.js`,
     `MiniPlayer.js`, `QueueModal.js`, `AllSongsScreen.js`, `PlaylistDetailScreen.js`,
     `SettingsScreen.js`
   - progress gesture: `PlayerScreen.js`
   - EQ combined calls: `ios/SySlate/AudioEngine.{swift,m}`, `src/native/AudioEngine.js`,
     `PlaybackContext.js`
   - device EQ / backup / import: `AudioEngine.swift`, `storage.js`
   - modal/layout/comment: `EQModal.js`, `App.js`, `SettingsScreen.js`
   - viz-pending: `PlaybackContext.js`
2. **Resolve the Volume Leveling intent** (problem 2) before building; it decides whether the new
   Swift glide code should stay.
3. **Build and test on a device** via CI or a Mac; run the checklists in problems 3, 6 and 8.
4. **Strip/gate `[SEEK-DEBUG]` and `[RAMP-DEBUG]`**, and fix the stale `AudioEngine.js` header
   comment.
5. **Then** merge to `main` (which publishes a release) and verify the GitHub Release + IPA.
