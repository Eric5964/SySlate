# SySlate

An offline-first iOS music player: local music library, custom audio engine, playlists, EQ, crossfade, lyrics, Picture in Picture, Siri/Shortcuts, and peer-to-peer sync. Distributed as **unsigned IPA** releases for SideStore and AltStore through [`apps.json`](apps.json).

## Development

```bash
npm install --legacy-peer-deps
npm run check     # ESLint + Node unit tests (works on Windows; no Xcode needed)
```

- The app is Expo 51 / React Native 0.74 (old architecture) with a custom Swift playback/sync/PiP/Siri layer in `ios/SySlate/`.
- iOS builds and unsigned IPA releases are produced by GitHub Actions (`.github/workflows/build.yml`). CI is the source of truth for anything touching native code.
- Browser/device debugging on sideloaded builds: **Settings → Debug → Debug Log**, then **Share Log**. Crash and render errors are added to this log automatically.

Architecture, native-bridge contracts, playback/sync invariants, debugging tips, and agent-specific workflows are documented in [`AGENTS.md`](AGENTS.md).

## Releases and bug reports

Each push to `main` runs the checks and macOS build, creates a `v<N>` release, and updates `apps.json` for SideStore/AltStore. Build numbers (`CFBundleVersion`) come from the GitHub Actions run number. When reporting a bug, include the build number, device/iOS version, audio route, and a Debug Log — see the issue template.
