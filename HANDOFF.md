# SySlate Handoff — Dec 31, 2026

This is a complete, self-contained handoff for another chat (e.g. Claude) covering **both**:
1. The maintainability / CI / crash-diagnostics work done earlier in this session.
2. The seven bug-fix files applied from `C:\Users\david\Downloads\SySlate-fixes-dec31.zip`.

**Repo:** `C:\Users\david\Desktop\SySlate`
**Base commit:** `6489363 chore: update apps.json for v264`
**State:** all changes are in the working tree only — **nothing has been committed or pushed.**
**Developer environment:** Windows. There is no local Xcode; iOS compilation/archive happens on GitHub Actions macOS runners. Unsigned IPAs are distributed through SideStore/AltStore via `apps.json`.

Also added for future sessions: `AGENTS.md` (architecture, native bridge contracts, invariants, debugging workflow, editing guidance) and `README.md` (short entry point).

---

## Part 1 — Zip-supplied bug fixes (applied)

Source: `C:\Users\david\Downloads\SySlate-fixes-dec31.zip`. All seven files were applied over the working tree. One merge adjustment was needed in `PlaylistDetailScreen.js` (see below).

### 1. `ios/SySlate/AudioEngine.swift` — crossfade timing during a resume ramp-in

**Diff:** 26 lines changed (9 insertions, 17 deletions), around line 3022 in the crossfade lead-in logic.

**Why:** Earlier behavior, when a Play/resume ramp-in was still in progress as the crossfade window arrived, skipped crossfade and immediately plain-advanced to the next track. That cut the current song off / caused the next song to come in already partway up its ramp (a sudden start).

**New behavior:**
- If a resume/play ramp-in is still under way in the crossfade window, wait for it and then crossfade over whatever time is left.
- Guard: if the remaining time is `<= 0.6s`, do nothing and let the song end naturally; `advance()` handles it.
- Otherwise schedules a 0.2 s one-shot `Timer` calling `fireCrossfadeLeadIn()` on the main run loop, stored in the existing `crossfadeLeadTimer` property (which is invalidated in the existing cleanup paths).
- Removed the old plain-advance/repeat-one special handling that was inside `rampInProgressInCrossfadeWindow()`.

### 2. `ios/SySlate/PipController.swift` — PiP stale first frame and cover corners

**Diff:** 24 lines changed (19 insertions, 5 deletions).

**Why:**
- While PiP is armed in the foreground, nothing is drawn, so the cached frame can be old. When PiP opened, it could briefly show an earlier lyric line.
- The PiP cover was clipped to the Player's cover shape with big dark rounded corners inside a window iOS already rounds.

**New behavior:**
- Registers for `UIApplication.willResignActiveNotification` and calls new `appWillResignActive()`.
- When armed with a controller, it calls `redrawNow()` (clears `rowsKey`, `glideStart`, `lastFrameKey`, runs `tick()` for a fresh, non-gliding frame) and starts the 0.0333 s timer before iOS shows the PiP window.
- Removed the cover `UIBezierPath`/`clip`/`restoreGState` block; the PiP cover now draws edge-to-edge and relies on iOS window rounding.

### 3. `src/components/DJDisc.js` — auto-rotation stop jump

**Diff:** 21 lines changed (13 insertions, 8 deletions), around line 624.

**Why:** The native rotation animation starts slightly after the JS clock's `t0`. On stopping, setting `userRot` from the JS elapsed-time formula caused the disc to jump forward as it returned to normal speed.

**New behavior:**
- When an auto-drive ends:
  - Computes the final curve angle using `uMax` if stopping (`au.to === 0`), else current `u`.
  - If stopping, does **not** call `stopAnimation`; the disc is left to finish its curve.
  - If continuing, calls `userRot.stopAnimation((v) => ...)` to read back the actual angle and sets `userRotVal`/`userRot` to it (unless dragging, a new auto-drive started, or value is non-finite).
- Preserves the prior "finish the flick angle" behavior without overriding the actual native animation position.

### 4. `src/components/SwipeQueueButton.js` — vertical swipe forgiveness

**Diff:** 4 lines changed (3 insertions, 1 deletion).

**Why:** The button sits on a screen with a full-width back swipe; its `FAIL_Y = 4` released the touch too early to the back swipe.

**New behavior:** `FAIL_Y` changed from `4` to `20` to match `ADD_FAIL_Y_OVER_BACK` in `SwipeableRow`. The existing commit angle (`COMMIT_RATIO = 1.2`, ~40°) still prevents steep vertical drags from triggering the action.

### 5. `src/components/SwipeableRow.js` — separate add/remove gesture recognizers

**Diff:** 121 lines changed (76 insertions, 45 deletions).

**Why:** Using one PanGestureHandler with asymmetric offsets made it hard to tune add (right) vs remove (left). On screens with the full-width iOS back swipe, an add drag that drifted vertically could be handed to the back swipe and navigate away instead of scrolling or swiping the row.

**New behavior:**
- Added per-side constants:
  - `LEFT_COMMIT_RATIO = 1.0` (45°, was 2.0 / ~27°)
  - `ADD_START = 4`, `ADD_FAIL_Y = 4`, `ADD_FAIL_Y_OVER_BACK = 20`
  - `REMOVE_START = 12`, `REMOVE_FAIL_Y = 12`
  - `FLICK_DISTANCE = 36`, `FLICK_VELOCITY = 600`
- Added optional prop `overBackSwipe = false`.
- Added a separate `onGestureEventLeft` Animated.event for the remove recognizer (each recognizer needs its own event object for the shared `translateX` value).
- Quick flick left can now commit a remove when `dx < -36` and `vx < -600`, in addition to the normal `dx < -72` distance.
- Replaced single-handler offsets with nested handlers:
  - **Outer:** remove handler, enabled when `onSwipeLeft`, offsets `activeX [-12, 9999]`, `failX [-9999, 6]`, `failY 12`.
  - **Inner:** add handler, enabled when `onSwipeRight`, offsets `activeX [-9999, 4]`, `failX [-6, 9999]`, `failY` = `overBackSwipe ? 20 : 4`.
- Added `offsets(activeX, failX, failY)` helper that converts logical (as-drawn) offsets to screen axes inside the rotated Player frame. Rotated side swipes become vertical screen gestures, including the new per-side fail ranges.
- Both handlers share `onHandlerStateChange` and `hitSlop` via `handlerProps`.
- Visual layers moved inside the inner handler; rendering/structure of glow, "Added" badge, and dim overlay is unchanged.

### 6. `src/screens/PlaylistDetailScreen.js` — use `overBackSwipe` + lint merge

**Zip diff:** 2 lines changed:
- Imports `cardRadius` alongside `squircle` (unused in current code).
- Adds `overBackSwipe` to the song-row `SwipeableRow`:
  `onSwipeRight={() => onQueue(item)} rightColor={theme.accent} overBackSwipe edgeExclude={EDGE_SWIPE_WIDTH} ...`.

**Merge adjustment:** The zip version re-introduced an unused `cardRadius` import that had been removed by the earlier lint cleanup. It was removed again after applying the zip so `npm run lint` stays clean. The `overBackSwipe` fix is retained. This is the only working-tree-vs-zip difference.

### 7. `src/screens/SettingsScreen.js` — Haptics gets its own section

**Diff:** 10 lines changed (7 insertions, 3 deletions).

**Why:** Haptics was buried under "Look"; it now has a top-level section and its own search keywords.

**New behavior:**
- Moved the Haptics toggle out of the end of the "Look" subgroup and into a new `<Section title="Haptics" simple>` with a borderless row.
- Removed the old top border from the row (it is now the first row of its own section).
- Search keyword index updated: removed `haptics`/`vibration`/`feedback` from `Look` and added `'Haptics': 'haptics vibration vibrate feedback buzz taps'`.

---

## Part 2 — Earlier session changes (still present)

### A. ESLint, scripts, and lint-driven fixes

**New:** `eslint.config.mjs`
**Changed:** `package.json`, `package-lock.json`

- Added ESLint 10 flat config with high-signal rules only:
  - `js.configs.recommended`
  - `react-hooks/rules-of-hooks`
  - `no-constant-binary-expression`
  - `no-self-compare`
  - `no-empty` with `allowEmptyCatch: true` (many intentional empty catches in native-bridge/logging code)
  - `no-unused-vars` tuned for JSX/React and existing conventions
  - Ignores `node_modules`, `ios`, `android`, `dist`, `.vs`, `coverage`.
- Added dev dependencies: `eslint`, `@eslint/js`, `globals`, `eslint-plugin-react-hooks`. (ESLint 10 requires Node ^20.19 / ^22.13 / >=24.)
- Added scripts:
  - `npm run lint` → `eslint .`
  - `npm run check` → `npm run lint && npm test`
  - `npm test` remains `node --test` (104 tests).
- `package-lock.json` updated by npm; `npm ci --dry-run --legacy-peer-deps --ignore-scripts` passes.

**Lint cleanup (behavior-preserving except noted):**
- `src/App.js` — removed unused `Easing` import.
- `src/components/LaunchSplash.js` — animation completion now checks the existing `cancelled` flag before `setMounted(false)`, preventing a state update after cleanup/unmount.
- `src/components/SyncSessionBar.js` — removed unused `Platform` import.
- `src/screens/PlaylistsScreen.js` — removed unused `cardRadius`.
- `src/screens/PlaylistDetailScreen.js` — removed unused `cardRadius` import (re-applied after zip merge).
- `src/screens/PlayerScreen.js` — removed unused `TOP_PAD` import and unused `controlsTopLogicalRef`.
- `src/screens/AllSongsScreen.js` — removed dead `{true && (...)}` / `{true ? ... : ...}` JSX wrappers, preserving layout.
- `src/sync/SyncProvider.js` — removed unused `STORAGE_KEYS`/`hashLibrary` and redundant initial `= null` assignments.
- `src/sync/playcounts.js`, `src/utils/files.js`, `src/utils/storage.js` — removed useless initial assignments; regex escape cleanups.
- `src/utils/importMusic.js` — removed unnecessary regex escape; inline eslint disable for an intentional control-character regex.
- `tests/shuffle-reassess.test.mjs` — removed unused `unseenInRound`.

### B. Crash / error diagnostics + Debug Log

**New:** `src/utils/crashLog.js`
**Changed:** `index.js`, `src/ErrorBoundary.js`, `src/utils/debugLog.js`

- `src/utils/debugLog.js`:
  - Added exported `logDebug(line)` to append directly to the ring buffer without depending on the console wrapper.
  - Added exported `flushDebugLog()` to immediately persist dirty log lines (still async/best-effort).
  - Corrected stale header comment (the log **is** persisted; live ring buffer is 1500 lines, rolling last 700 lines saved to `.syslate_lastlog.json` every 8 s / background / memory warning; previous session moved to `.syslate_prevlog.json`).
  - `loadPrevious()` now promotes a short session to "Previous" if any line contains `[CRASH]` even if under 40 lines, so early-crash logs are kept.
- `src/utils/crashLog.js`:
  - `logCrash(context, error)` appends `[CRASH] context: stack/message` and flushes; never throws.
  - `installGlobalErrorLogger()` installs a `global.ErrorUtils` handler that logs fatal/non-fatal JS errors then calls the previous handler (preserves RN dev redboxes/production behavior); guarded against missing `ErrorUtils` and double install.
- `index.js`:
  - Calls `installGlobalErrorLogger()` before `registerRootComponent(App)`.
  - `PlaybackService()` startup failures now log via `logCrash('PlaybackService failed to start', e)` instead of being silently swallowed.
- `src/ErrorBoundary.js`:
  - `componentDidCatch` logs `[CRASH] Render error: ...` plus component stack and flushes.
  - Error screen notes the error was added to the Debug Log and adds a **Share Debug Log** button using existing `compactEntries`/`entryText` helpers, capped at the last 700 entries.
- `src/native/AudioEngine.js` — corrected stale header: it is now the active playback engine wired into `PlaybackService.js`/`PlaybackContext.js`, not a standalone draft; points at `ios/SySlate/AudioEngine.swift`.

**Limitation:** `flushDebugLog()` uses async Expo FileSystem writes, so a hard native crash or immediate fatal JS termination may not wait for persistence. This is best-effort logging, not a full native crash reporter.

### C. CI workflow (`.github/workflows/build.yml`)

- Added `pull_request` trigger for `main`/`master` (same `**.md` paths-ignore).
- Added fast `checks` job on `ubuntu-latest`, Node 22, 15-minute timeout, `contents: read` permission:
  - `npm ci --legacy-peer-deps --ignore-scripts --no-audit --no-fund`
  - `npm run lint`
  - `npm test`
  - production iOS JS bundle build to verify full import/JSX graph.
- `build` job now has `needs: checks`; remains `macos-latest`, Node 20. Release/publish/`apps.json` update remain gated to `refs/heads/main`.
- Added crash symbol artifacts:
  - Metro bundle writes `--sourcemap-output $RUNNER_TEMP/main.jsbundle.packager.map`.
  - `hermesc` now gets `-output-source-map`; workflow asserts `main.hbc.map` + Metro map exist and composes them via `node_modules/react-native/scripts/compose-source-maps.js` → `$RUNNER_TEMP/SySlate.main.jsbundle.map`, then removes `main.hbc.map`.
  - Archive uses `DEBUG_INFORMATION_FORMAT=dwarf-with-dsym` and `GCC_GENERATE_DEBUGGING_SYMBOLS=YES`.
  - After IPA upload, zips `$RUNNER_TEMP/SySlate.xcarchive/dSYMs` and uploads 30-day `SySlate-symbols` artifact with `SySlate.dSYMs.zip` and the composed source map. (IPA artifact `SySlate-unsigned` stays 14 days.)
- Existing iOS 26 compatibility patches (Podfile/source patch + post-bundle `sed` patch) are untouched and still run before Hermes compilation.

### D. Docs / issue template

- `AGENTS.md` — architecture, commands, CI/release details, repo map, native-bridge contracts, playback/sync/persistence/PiP/Siri invariants, debugging workflow, giant-file editing hazards, testing expectations.
- `README.md` — short project overview and Windows-friendly instructions; points to `AGENTS.md`.
- `.github/ISSUE_TEMPLATE/bug_report.yml` — asks for build number, device/iOS, audio route, repro steps, expected/actual, optional Debug Log, and relevant feature toggles.

---

## Verification done after applying the zip fixes

- `npm run check` — **passes**: ESLint clean, **104/104 tests pass**.
- Production iOS JS bundle build (`react-native bundle --platform ios --dev false ... --sourcemap-output ...`) — **passes**.
- Local Hermes compile (`hermesc.exe -emit-binary -O -max-diagnostic-width=80 -output-source-map ...`) + `compose-source-maps.js` — **passes**; produces `main.hbc` and composed `SySlate.main.jsbundle.map`.
- `git diff --check` was clean before the zip apply; rerun if needed.
- Earlier verified: workflow/issue YAML parse, `npm ci --dry-run` passes.

## Not verified / risks

- **Swift changes have not been compiled.** `AudioEngine.swift` and `PipController.swift` fixes were applied on Windows without Xcode/swiftc. They need a GitHub Actions macOS build to confirm compilation and behavior.
- The updated workflow (checks job, Hermes source-map generation, dSYM archive flags, zipped dSYM artifact) has not run on macOS yet; first CI run should verify:
  - `hermesc` on macOS emits `main.hbc.map` with `-output-source-map`.
  - `compose-source-maps.js` argument order produces the expected composed map.
  - `dwarf-with-dsym` archive actually produces `SySlate.xcarchive/dSYMs`.
- Crash logging (ErrorUtils/ErrorBoundary/Debug Log share) has not been tested on device.
- **Gesture changes** (`SwipeableRow.js`, `SwipeQueueButton.js`) and PiP/DJDisc/Settings layout changes need on-device verification, especially:
  - add swipe on PlaylistDetail not triggering back navigation;
  - remove swipe quick flick;
  - rotated Player frame gesture offsets;
  - PiP first frame and edge-to-edge cover;
  - DJDisc stop without angle jump;
  - Haptics section in Settings + search.
- Unit tests cover pure JS modules only; no native/UI tests.

## Suggested next steps

1. Review `git diff` and commit everything on a branch, then push/open a PR to run the new `checks` + macOS build.
2. Confirm PR run does not publish a release or modify `apps.json`; confirm the macOS build succeeds with the Swift fixes and produces `SySlate-unsigned` + `SySlate-symbols`.
3. On a sideloaded build, test the gesture, PiP, crossfade-with-resume-ramp, DJDisc, and Haptics fixes, and verify `[CRASH]` render errors appear in Settings → Debug → Debug Log and survive relaunch.
4. Optional: add tests for `crashLog.js` / debug log previous-session promotion, and document symbolication steps using the uploaded dSYMs + composed JS map.
