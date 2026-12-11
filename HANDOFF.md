# SySlate Handoff — Tasks 13–15

Date: 2026-12-10
Commit: 45919dc — "settings cleanup, touch zones, crossfade EQ morph, remove device EQ/autoplay"
State: committed locally, working tree clean. Push failed with a shell error and still needs to be run by hand.
Changed-files zip: C:\Users\david\AppData\Local\Temp\opencode\SySlate-changes.zip
(25 changed files; src/utils/perf.js was deleted and is not in the zip.)

## What is in this change

### Task 13 — existing audio/rotation/layout fixes (already in the same commit)
- Corner system and new corner kinds: mini, sheet, tile, input, swatch, bar.
- Lyrics arrows 1.5x.
- Progress bar re-anchor/frozen fixes after layout swaps; bar-vs-disc jitter fixes.
- DJ disc spin/scratch direction, reverse-audio, flicker fixes.
- Lyrics catch-up stopped.
- Rotated swipe-down dismiss fixed.
- Landscape Player open/close slide direction fixed.
- Edge swipe width 0.15.
- Status bar setting: Show / Hide in Player / Hide everywhere (default Show).
- All per-screen StatusBar components removed; App.js and PlayerScreen own it.

### Task 14 — Settings cleanup
1. Style
   - LOOK chips are the only shadow/outline control in both Simple and Advanced.
   - "Sharp" chip renamed "Outlined" (id remains sharp).
   - No per-item shadow/outline toggles remained in Settings. Reset map, search keywords and chip note were updated.
2. Shape
   - One Shape chip row: Sharp / Default / Round, subtitle "Corners of rows, buttons, covers, the mini player and Settings".
   - Same row in both views.
   - Storage stays `corners`; faviconShape/playlistCoverShape are derived: Sharp → square, otherwise rounded.
   - Migration: stored coverShape square + corners default → corners sharp.
   - Old cover_shape / playlist_cover_shape import keys are still accepted without crashing.
3. Performance Mode
   - Removed preference, Settings section/toggle, search keyword, export/import key, and every performanceMode/perf branch.
   - Deleted src/utils/perf.js.
4. Disc
   - Disc Spins merged into RPM chips as the first "Off" option (id '0').
   - discSpinOn is derived (rpm !== '0'); discRpmValue stays 100/3 when Off.
   - Stored disc spin false migrates to RPM '0'.
   - Scratch/ease maths keeps the 33 1/3 reference and never uses a zero rate.
5. Volume Leveling
   - Advanced row is now Off / Match songs / Even out / Both.
   - Match songs = betweenTrackNorm; Even out = withinTrackNorm; Both = both; Off = neither.
   - Short note per mode.
   - Use Volume Tags shows only for Match songs/Both.
   - Simple Match Volume is unchanged and stays in sync.
   - Pre-amp untouched.

Removed settings/features:
- Performance Mode
- Disc Spins toggle
- Rounded Covers toggle and separate Corners control
- Advanced Volume Normalization, Match Volume and Use Volume Tags switches
- Device EQs switch and device list
- Connected Devices / No Autoplay on Connect
- Device EQ storage functions and import/export keys
- getAutoplayDevices / setAutoplayBlocked native and JS methods
- Per-device blocked-autoplay checks; stored blockAutoplayDevices is cleared once on launch

### Task 15 — Touch and audio smoothness
A. Touch zones
- AllSongs top-right cells: top 6, bottom 0, left 0, right 0.
- Sort and Clear: top 0, bottom 8, left 12, right 12.
- Same no-overlap pattern applied to Playlists, Playlist detail and Stats.
- Settings has no overlapping top-right action row.

B. Crossfade / EQ
- Outgoing natural-fade tail is held at outgoingVolumeStart. Log: "[XFADE] outgoing has a natural fade, outgoing level held".
- EQ changes during a crossfade, or within 0.3 s after, morph band gains and globalGain over the remaining fade:
  - minimum 0.5 s
  - capped at the crossfade length
  - about 60 steps/s on the main thread
  - frequency/bandwidth/filter type apply immediately
  - a second change ramps from the current gains
- Outside a crossfade the old instant behaviour remains.
- Midpoint volume audit: PlaybackService already skips its full-volume fallback while the transition is a crossfade, and native setVolume ignores writes during a crossfade. No midpoint volume/normalization step was found.
- End log added: "[XFADE] done: outgoing pos=X audibleEnd=Y (diff Z), incoming pos=W".

C. Device/autoplay removal
- Device EQ layer removed from PlaybackContext: deviceEQId, deviceRule, deviceEQ state/map, output auto-registration.
- EQ priority is now Song EQ > playlist EQ > base EQ.
- EQModal device name row removed.
- Native output-route detection (getOutputRoute / OutputRouteChanged) is still present but no JS code consumes it. Kept rather than deleting the native event/method.
- Autoplay-blocking logic removed from AudioEngine.swift / .m / native JS.

## Files changed
- ios/SySlate/AudioEngine.m
- ios/SySlate/AudioEngine.swift
- src/App.js
- src/components/BottomSheet.js
- src/components/CustomEQ.js
- src/components/DJDisc.js
- src/components/EQModal.js
- src/components/MiniPlayer.js
- src/components/PlaybackSpeedSheet.js
- src/components/QueueModal.js
- src/components/SleepTimerSheet.js
- src/context/PlaybackContext.js
- src/context/PreferencesContext.js
- src/native/AudioEngine.js
- src/screens/AllSongsScreen.js
- src/screens/DebugLogScreen.js
- src/screens/PlayerScreen.js
- src/screens/PlaylistDetailScreen.js
- src/screens/PlaylistsScreen.js
- src/screens/SettingsScreen.js
- src/screens/StatsScreen.js
- src/utils/corners.js
- src/utils/debugLog.js
- src/utils/layout.js
- src/utils/storage.js
- src/utils/perf.js — deleted

## Validation done
- Every JS file passes node --check.
- Swift was reviewed manually. There is no Swift compiler available on Windows, so it was not compiled.

## Compile / runtime risks
- AudioEngine.swift: new Timer-based EQ morph and the crossfade end-log block are the main unchecked Swift additions.
- Confirm no Swift type error around Timer, RunLoop.main.add, Float arrays, or the local outgoingPos/audibleEnd capture.
- Crossfade natural-tail hold now depends on currentTailIsNaturalFade being true only with Silence Trim on; verify that path.
- On-device behaviour is still unverified for crossfade/EQ audio, disc direction/rotation, landscape slide, status bar, and hit zones.

## Short test list
1. Settings: Style shows only LOOK chips; Outlined label; Shape row identical in Simple and Advanced; Status Bar row works.
2. Settings: Disc RPM row starts with Off; Off stops idle rotation but scratching still works and does not divide by zero.
3. Settings: Volume Leveling chips map correctly; Use Volume Tags appears only for Match songs/Both; Simple Match Volume stays in sync.
4. Settings: Performance Mode, Device EQs, Connected Devices and Disc Spins are gone.
5. All Songs: tap near the gap between EQ/Queue cells and Sort/Clear; each control gets its own taps.
6. Playlists / Playlist detail / Stats: same top-right hit-zone check.
7. Crossfade between two songs with different EQs; switch EQ during the fade and confirm it glides, not jumps.
8. Crossfade into a song whose ending naturally fades; confirm no double fade/dip and the outgoing level is held.
9. Check debug log for both "[XFADE] outgoing has a natural fade..." and "[XFADE] done: outgoing pos=...".
10. Song EQ and playlist EQ still win over the base EQ, and Song > playlist.
11. Status bar Show / Hide in Player / Hide everywhere.
12. Player rotation, lyrics arrows, progress bar after layout swaps, rotated dismiss, landscape open/close.
