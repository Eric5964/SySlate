# Handoff: `syslate-update-26.zip` audit

## Status

- Audit complete.
- The 9 files in `C:\Users\david\Downloads\syslate-update-26.zip` were already extracted and byte-identical to the working tree (`SHA256` matched all 9 at audit start).
- No syntax errors: all changed JS files parse with `@babel/parser` (`jsx` plugin).
- Four small fixes were added on top of the update (see below).
- Changes are **uncommitted** (9 update files + `src/components/MiniPlayer.js`).

## What the update changes

| File | Change |
| --- | --- |
| `src/screens/PlayerScreen.js` | Landscape-only **Lyrics Over Cover** option: cover stays behind lyrics, dimmed 50%. Also fixes cover-layer visibility settling, lyrics rotation snap/wake replay/glide rules, per-song `knownDur`, and refreshes the progress-bar display clock on song change. |
| `src/native/AudioEngine.js` | New `noteSongShown(id, qid)` to reset the shared `displaySince` clock for a song that comes back on screen during the same session. |
| `src/context/PreferencesContext.js`, `src/screens/SettingsScreen.js`, `src/utils/storage.js` | Wires `lyricsOverCover` through state/context, Settings toggle, player-cover reset group, AsyncStorage key (`lyrics_over_cover`), export list, and import `ONE_ZERO_KEYS`. |
| `src/App.js`, `src/components/SiriBridge.js` | Siri bridge now receives real restore completion (`restoreDone`), waits for app restore before running commands, and guards the Siri index against loading-time default/empty data. Adds a `[PERF]` JS freeze detector in `App.js`. |
| `ios/SySlate/SiriIntents.swift` | Siri pending commands return an id and wait up to ~9 s for the JS side to ack/run; whole-word-only match bonus fix; updated outcome messages. |
| `ios/SySlate/AudioEngine.swift` | Crossfade outgoing-song log now reads the outgoing file's duration; `runSiriCommand`/`runSiriAction` return queued command ids. |

## Fixes applied during audit

1. **`src/components/MiniPlayer.js` (lines 37-44)** — call `noteSongShown()` when the shown song's slot changes, before `matchProgress()`.
   - Reason: the new `noteSongShown` was only called from `PlayerScreen`, which is not mounted until the Player screen is first opened. `MiniPlayer` is always mounted and shares the same `displaySince` map, so a song shown earlier in the session could re-enter via auto-advance/skip with a stale matcher clock in both the mini player and a later-opened Player.
   - Moved `slotKey` above the `matchProgress` memo so the clock refreshes before the first match for the new song.

2. **`src/screens/PlayerScreen.js` (lines 2029-2032)** — reset `coverDim` alongside `coverFade` when waking with lyrics showing.
   - Reason: in landscape over-cover mode, a dim fade interrupted while backgrounded could leave the cover behind the lyrics at the wrong opacity. `coverFade` was already reset on wake; `coverDim` now matches it.

3. **`src/screens/PlayerScreen.js` (line 1213)** - added `knownDur` to the `lyricsProgressMatched` `useMemo` dependencies.
   - Reason: `knownDur` is now per-song and filled in asynchronously from `pdur:` storage, but the memo did not list it, so the lyrics progress match could keep a result computed with the previous song's/still-zero fallback duration.

4. **`src/utils/storage.js` (line 69)** - `getSiriSettings()` error fallback is now `SIRI_DEFAULTS` itself instead of `{ ...SIRI_DEFAULTS }`.
   - Reason: `SiriBridge` guards the index effect with `siri === SIRI_DEFAULTS` so it does not treat the pre-load default as a real "off" setting. A failed settings read returned a fresh object and bypassed that guard, allowing it to delete the Siri index. Returning the shared default keeps the "unknown" state until a real load or user change.

All edited JS files were re-parsed with `@babel/parser` successfully.

## Not verified here / please check before release

- **Swift cannot be compiled on this Windows machine.** Run the macOS CI build (`.github/workflows/build.yml`) or Xcode to confirm `AudioEngine.swift` / `SiriIntents.swift` compile and link.
- Device checks worth doing:
  - Landscape **Lyrics Over Cover** on/off, rotation while lyrics are visible/disc selected, wake after backgrounding mid-fade, and `showPlayerCover`/`showSongCovers` combinations.
  - Lyrics wake behavior: far wake glide (~1.5 s window is intentional), missed glide replay, rotation snap.
  - Siri/Shortcuts: cold launch, locked-phone allow/deny, play/next/pause, play/queue by song/playlist/artist, shuffle on/off, and expiry of a 90 s stale command.
  - Crossfade/auto-advance to a song already played earlier in the session: check mini-player bar and Player bar for a jump near the end.
  - Settings export/import/reset for `lyrics_over_cover`.
- No local JS bundle run was performed (`react-native` launcher is a POSIX script under this PowerShell environment).

## Remaining minor observations (not changed)

- **Siri ack timing:** `waitUntilRun` waits ~9 s (`36 × 250 ms`), while `appReady` can wait up to 8 s + 300 ms on a cold/failed restore before running a command. A slow command could still be running when the intent reports `notRunning`; the command stays queued up to 90 s for a later retry.
- **Siri index with an empty library:** the index effect skips when `songs.length === 0` (to avoid replacing the index with loading-time empty data), so deleting the last song while Siri is on leaves the previous index file until songs are added again. `LibraryContext` has no "loaded" flag to distinguish truly empty from still loading.
- `lyricsGlide` intentionally allows any-distance glides for ~1.5 s after wake; worth verifying on device that this feels right even for an immediate post-wake seek.
