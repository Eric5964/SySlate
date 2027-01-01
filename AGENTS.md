# AGENTS.md — SySlate

SySlate is an offline-first iOS music player: local files in the app's Documents folder, a custom AVAudioEngine playback engine, playlists, EQ, crossfade, lyrics, Picture in Picture, Siri/Shortcuts, and peer-to-peer library sync. Releases are **unsigned IPAs** built in GitHub Actions and distributed through SideStore/AltStore via `apps.json`.

This file is for AI agents and anyone developing without Xcode. Read it before changing playback, native bridge, sync, or persistence code.

## Fast facts

- **Stack:** Expo 51, React Native 0.74.5, React 18.2. **Old architecture** (`RCT_NEW_ARCH_ENABLED=0` in `ios/Podfile`). iOS deployment target 15.1.
- **Not just JS:** `react-native-track-player` was removed. Playback is a custom native Swift engine (`ios/SySlate/AudioEngine.swift`, ~435 KB) wrapped by `src/native/AudioEngine.js`.
- **Native code:** ~11.7k lines Swift/ObjC in `ios/SySlate/`; **JS:** ~34k lines across 123 files in `src/`.
- **Sideloaded app:** portrait-only in `Info.plist`; the Player rotates its own content sideways using `PlayerFrameContext` / `deviceOrientation`. Do not change supported interface orientations without understanding that layout.
- **Versioning:** user-facing version stays `1.0.0` / `1.0`; the real identifier is the **build number** = `CFBundleVersion` = GitHub `run_number`, released as tag `v<N>` and appended to `apps.json`.
- **No local iOS builds are expected on Windows.** CI is the source of truth. Do not spend time making xtool work with Expo/CocoaPods.

## Commands

Run these from the repo root:

```bash
npm run check          # lint + unit tests (fast; works on Windows)
npm run lint           # ESLint 10 flat config, eslint.config.mjs
npm test               # Node built-in test runner; 104 tests, no RN mocks needed
```

What `npm test` covers: pure JS modules only (playhead/bar timing, queue/search, shuffle reassessment, lyrics/session path rebasing, embedded-art cache keys, sync model/merge/clock/framing/playcounts/deltas). UI, native bridges, AudioEngine.swift, PiP, Siri, and sync transport are **not** covered by unit tests; changing those requires a CI build and on-device verification.

Verify the JS bundle locally (validates the full import/JSX graph; use `npx` on Windows, not `node node_modules/.bin/...`):

```bash
npx react-native bundle --platform ios --dev false --entry-file index.js \
  --bundle-output "$TEMP/main.jsbundle" --assets-dest "$TEMP/assets"
```

CI (`.github/workflows/build.yml`):

- **Every push to main/master and every PR:** `checks` job on Ubuntu (Node 22) runs lint, tests, and an iOS JS bundle build. The macOS `build` job needs `checks` to pass and produces an unsigned IPA. PRs do not publish releases.
- **Push to main only:** creates GitHub Release `v<run_number>`, attaches `SySlate.ipa`, updates `apps.json`, and commits that update back to main.
- **Artifacts:** `SySlate-unsigned` (IPA) and `SySlate-symbols` (`SySlate.dSYMs.zip` + composed Hermes/Metro source map `SySlate.main.jsbundle.map`).
- Do not remove the iOS 26 compatibility patches (the `react-native-screens` source patch and the post-bundle `sed` patch). They run before Hermes compiles `main.jsbundle`.
- macOS build uses Node 20; checks job uses Node 22 (ESLint 10 requires Node >= 20.19).

## Repository map

| Area | Files |
| --- | --- |
| Entry/bootstrap | `index.js` (global crash logger → `registerRootComponent(App)` → starts `PlaybackService`), `src/App.js` (providers, navigation, library scan, splash, engine init) |
| Screens | `src/screens/PlayerScreen.js` (~224 KB), `SettingsScreen.js` (~171 KB), `PlaylistsScreen.js`, `PlaylistDetailScreen.js`, `AllSongsScreen.js`, `StatsScreen.js`, `DebugLogScreen.js` |
| Playback JS | `src/native/AudioEngine.js` (bridge wrapper), `src/context/PlaybackContext.js` (~186 KB), `src/services/PlaybackService.js` (remote commands, fades, preemption), `src/hooks/usePlayhead.js`, `useBarTiming.js`, `src/utils/playhead.js`, `playheadRules.js` |
| Other contexts | `src/context/PreferencesContext.js`, `ThemeContext.js`, `LibraryContext.js`, `PlayerFrameContext.js` |
| Native playback | `ios/SySlate/AudioEngine.swift`, `AudioEngine.m` (exposes `AudioEngine` + `SySlateEdgeView`), `PipController.swift`, `SiriIntents.swift` |
| Sync JS | `src/sync/SyncProvider.js` (orchestration/transport), `model.js`, `merge.js`, `clock.js`, `framing.js`, `playcounts.js`, `gate.js`, `keys.js`, `hash.js`, `deltaFormat.js`, `deltaFile.js`, `store.js`, `native.js` |
| Native sync | `ios/SySlate/SyncBridge.swift`, `SyncBridge.m` |
| Library/files | `src/utils/files.js` (scan Documents), `storage.js` (~137 KB AsyncStorage helpers), `tags.js`, `embeddedArt.js`, `lyrics.js`, `importMusic.js`, `replaceImported.js`, `sessionPaths.js`, `sortedOrder.js`, `shuffle.js` |
| Audio helpers | `src/utils/customEQ.js`, `eq.js`, `transportRamp.js`, `durations.js`, `playhead.js` |
| Debug/diagnostics | `src/utils/debugLog.js`, `debugLogFormat.js`, `crashLog.js`, `src/screens/DebugLogScreen.js` |
| Tests | `tests/*.test.{js,mjs}`; pure modules are loaded directly by Node, no React Native needed |

## Native bridge contract

Keep both sides in sync. JS wrappers intentionally tolerate missing optional native methods for older builds (see the `??`/optional-call guards in `AudioEngine.js`); preserve that pattern when adding optional features.

| JS side | Native side | Notes |
| --- | --- | --- |
| `src/native/AudioEngine.js` (`NativeModules.AudioEngine`, `Event.*`) | `ios/SySlate/AudioEngine.swift` + `AudioEngine.m` (`RCT_EXTERN_MODULE(AudioEngine, RCTEventEmitter)`) | Queue/playback methods, EQ, crossfade, volume ramps, scratch, visualizer, Now Playing/lock screen, saved snapshot, device orientation, **and** PiP/Siri methods below. Method names mirror the old `react-native-track-player` surface intentionally. |
| `src/native/deviceOrientation.js` | `AudioEngine.getDeviceOrientation` + `DeviceOrientationChanged` event | Physical orientation; app UI stays portrait. |
| `src/services/pip.js` + `src/components/PipBridge.js` | `AudioEngine.pipStart/pipStop/pipSetOptions/pipSetSongs` → `PipController.swift` | PiP window is drawn natively and reads song/position from the engine itself; JS sends lyrics/theme/cover config. |
| `src/components/SiriBridge.js` + `src/utils/siri.js` | `AudioEngine.setSiriLibrary/takeSiriPending/ackSiriPending/runSiriPlayback/takeSiriTrace` → `SiriIntents.swift` | Siri intents can arrive before JS is listening; native keeps a pending command + trace file. Acknowledge only after JS executes the command. |
| `src/sync/native.js` (`NativeModules.SyncBridge`, `EVENTS.*`) | `ios/SySlate/SyncBridge.swift` + `SyncBridge.m` (`RCT_EXTERN_MODULE(SyncBridge, RCTEventEmitter)`) | Transport, pairing, keychain, hashing/crypto, QR, Bonjour/Multipeer, compression. Nothing may run while sync is disabled. |

Event names are string literals across the bridge. Changing an event/constant name or payload shape is a cross-platform breaking change; update both JS and Swift and any tests/comments in one change.

## Core invariants and gotchas

Read the detailed comments in these files before touching them; the codebase records many past bug diagnoses inline.

- **Queue indices vs track IDs:** most native queue methods operate on **queue index**, not track ID (`getCurrentTrack()` returns the queue index; `remove()` takes indexes). A song can appear more than once in a queue. Don't "fix" this to IDs without auditing `PlaybackContext.js`, `QueueModal.js`, and `PlaybackService.js`.
- **Queue/session identity:** queue slots have stable IDs; search-only queues hold matches but keep playlist identity and never overwrite the playlist session. Shuffle `reassessQueue` keeps the loaded prefix and appended suffix intact and never drops/duplicates songs inside the current round. See `tests/shuffle-reassess.test.mjs` and `tests/search-queue.test.mjs`.
- **Fade ownership (PlaybackService.js):** only one fade owns the transition at a time (`activeFadeId`); new actions preempt via epochs. `currentTransitionCrossfading` is snapshotted once per transition so toggling crossfade mid-transition cannot alter the in-flight one. Do not add independent `setVolume` ramps outside this ownership model.
- **Crossfade/native vs JS:** native runs the audio crossfade; JS handles remote/skip/pause ramps and reactions to track-change events. Race conditions here are the most common source of glitches. Log tags like `[RAMP-DEBUG]`, `[XFADE]`, `[SEEK-DEBUG]` are captured in the in-app Debug Log.
- **Playhead/bar:** `usePlayhead`, `useBarTiming`, `playhead.js`, and `playheadRules.js` encode rules for stale readings, seeks, pause/resume, crossfades, background wake, and restored seeds. Tests in `tests/playhead*.test.mjs` are the spec; don't replace them with naive polling.
- **App container moves:** iOS can change the app's sandbox UUID on reinstall/update. Saved queue/playlist paths and cover cache keys are rebased to the current Documents folder by `sessionPaths.js` / `storage.js` / `embeddedArt.js`. Never persist absolute old-container paths as identity; cover caches key by `tagKey` (see `tests/art-cache-keys.test.mjs`, `tests/session-paths.test.mjs`).
- **Library storage:** audio files live in `FileSystem.documentDirectory` (`Documents`); metadata/playlists/settings live in AsyncStorage; some library helpers cache tag/art state. Keep hidden folder names in sync with `files.js` and `importMusic.js`.
- **Sync:** master toggle defaults off. While off, no listeners/transport/Bonjour/socket may start (`gate.js` / `SyncProvider`). Merge is deterministic CRDT-style: Lamport per-field metadata, playlist tombstones, event idempotency, baseline = max per device (not additive), contiguous `lastSeenSeq`. Event kinds/shapes live in `model.js`/`merge.js` and are validated in tests. Sync keys are `sync_*`; reset is scoped. Do not log pairing secrets.
- **PiP/Siri:** PiP reads playback state natively; JS only supplies display settings. Siri pending commands are at-most-once/acknowledged and may arrive from a cold launch; preserve the pending/trace handshake. `SiriBridge` must not delete the library index before saved preferences load.
- **Old architecture / Expo 51:** JS is plain JavaScript with JSX, CommonJS `require` in a few lazy paths, and some CommonJS modules in `src/sync` loaded by Node tests. Don't introduce new native dependencies casually: every native dep requires a Pod install, CI rebuild, and changes the IPA.
- **Import direction:** `src/utils/*` and `src/sync/*` pure modules are imported by Node tests (ESM). Keep pure logic free of `react-native`/`expo-*` imports when possible. `src/sync/*.js` mostly uses `module.exports` for Node compatibility; the UI/bridge files use ESM.

## Debugging and bug finding

- **In-app Debug Log:** Settings → Debug → Debug Log. It captures wrapped `console.{log,warn,error}` output, native `DebugLog` events (NSLog wrappers), app state changes, memory warnings, boot/library logs, and Siri traces. The viewer compacts repeated/routine lines; toggle "Routine shown" to see hidden routine entries. "Share Log" / "Last 2 min" are the intended way to get diagnostics off a sideloaded device.
- **Persistence:** the live buffer is in memory (cap 1500 lines); the latest 700 lines are saved to `Documents/.syslate_lastlog.json` every 8 s and on background/memory warning. The next launch promotes the last session to "Previous" (sessions >= 40 lines, **or any session containing a `[CRASH]` line** are kept). Short non-crash sessions don't overwrite a useful previous log.
- **Crash/error hooks now in place:** render errors go through `ErrorBoundary` → `logDebug('[CRASH] Render error: …')` + immediate flush and show a Share button; `index.js` installs a global `ErrorUtils` handler via `src/utils/crashLog.js` and logs `PlaybackService` startup failures. Use `logCrash(context, error)` for other startup/unexpected catches; keep intentional best-effort catches silent.
- **Release symbols:** each CI build uploads `SySlate-symbols`: `SySlate.dSYMs.zip` and the composed Hermes/Metro source map. Use these when symbolication is needed (keep artifacts longer than the 14-day IPA retention if investigating a slow-burning issue). Pod targets are built with `DEBUG_INFORMATION_FORMAT=dwarf` in `Podfile`; the app target uses `dwarf-with-dsym`.
- **Issue reports:** `.github/ISSUE_TEMPLATE/bug_report.yml` asks for build number, device/iOS, audio route, repro steps, relevant toggles, and a Debug Log. Build number is the important identifier (release tag `vN` / SideStore build).
- **On-device-only paths:** audio glitches, lock screen controls, PiP, Siri, background wake, and local-network sync cannot be validated from unit tests. Ask for Debug Log shares and state the exact device/route rather than guessing from JS alone.

## Editing guidance

- **Huge files:** `AudioEngine.swift`, `AudioEngine.js`, `PlaybackContext.js`, `PlaybackService.js`, `PlayerScreen.js`, `SettingsScreen.js`, `QueueModal.js`, `storage.js`, and `tags.js` are very large. Read targeted sections and make scoped edits; never reformat whole files or reorder imports unrelated to the change (it makes review/diffing impossible).
- **Don't trust comments blindly:** some top-of-file handoff comments are older than the code (e.g. `AudioEngine.js` is now the active engine; `debugLog.js` is now persisted). Trust current imports, tests, and behavior when they disagree; fix stale comments when you touch the area.
- **Minimum checks before returning:** run `npm run check`. If you changed JS/JSX or imports, also run a production iOS bundle build locally if possible; for native/Swift changes, push to a branch/PR and wait for the macOS CI build. Report what was and wasn't verified.
- **Style:** 4-space indentation, semicolons, single quotes, JSX. Keep comments explaining *why* (past failure mode) when fixing races/timing bugs. ESLint allows empty catches intentionally (`no-empty` with `allowEmptyCatch`); do not "clean up" silent catches in hot paths.
- **New logic → add a test:** put pure rules in a testable module and add `tests/<name>.test.mjs` using `node:test` + `node:assert/strict` (see existing tests). Tests import source modules directly with relative paths, e.g. `../src/utils/sessionPaths.js`.
- **Avoid scope creep:** this repo is actively worked on in small iterative builds (v264 at the time of writing). Make the minimal change that fixes the root cause and add a regression test when the logic is testable.
