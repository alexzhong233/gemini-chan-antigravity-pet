# Repository Notes for AI Agents

## Desktop Runtime `auto` Policy (DO NOT CHANGE WITHOUT BENCHMARKS)
- **`auto` mode is intentionally platform-specific**:
  - **macOS (`darwin`)**: Defaults to **Rust/Tauri (`desktop-rs`)** with Electron fallback. Measured on macOS (including all `com.apple.WebKit.*` XPC processes): Rust + WKWebView + VideoToolbox HEVC `.mov` uses ~2.97% CPU / ~241 MB RSS vs Electron's ~8.57% CPU / ~384 MB RSS (-65% CPU, -143 MB RSS).
  - **Windows (`win32`)**: Defaults to **Electron**. Windows WebView2 is a full Chromium runtime, and `desktop-rs` additionally spawns a separate `node.exe` (`state-worker.mjs`, ~65 MB), making Rust heavier than Electron on Windows.
  - **Linux (`linux`)**: Defaults to **Electron** (X11/XWayland transparent click-through is more reliable than WebKitGTK).
- **Do NOT "unify" runtime launch `auto` to Rust-first on Windows/Linux** in `scripts/desktop-pet.mjs`. Explicit `rust` / `electron` selection remains supported on all three OSes.
- **Installer installs both engines by default**: `scripts/install.mjs` + `scripts/setup-desktop.mjs` install both `rust/` and `electron/` (plus `bin/fast-hook[.exe]`) under `~/.antigravity-gemini-chan/desktop-runtime/` when missing, so users can switch engines immediately without re-downloading.

## Shared Modules & Multi-Runtime Hygiene
- Keep right-click/tray menu definitions in `desktop/menu-template.mjs` as the single source of truth shared by `desktop/main.mjs` and `desktop-rs/state-worker.mjs`.
- Tauri v2 events in `desktop-rs/src-tauri/src/main.rs` and `desktop-rs/bridge.js` must remain scoped by window label (`{target}:{event}`) so `quota`/`context` updates never leak `showPet: false` to `character`.
- On macOS mixed-DPI setups, `app.cursor_position()` scales by `primary_monitor().scale_factor()`, not the secondary monitor's scale.

## Runtime Directory Layout
- All desktop runtime binaries belong under `~/.antigravity-gemini-chan/desktop-runtime/`:
  - `bin/fast-hook[.exe]`
  - `rust/gemini-chan-desktop-rs[.exe]` and `rust/videos-macos/`
  - `electron/` (flattened branded Electron runtime; no leftover `node_modules/` or `package.json`)

## Upstream Merge Guide (`OrangeOrcaDraws/gemini-chan-antigravity-pet`)
When merging `upstream/main` into this fork, **never blindly take upstream ("theirs")** on the files below.

### Fork-Only Files / Directories (keep intact)
- `AGENTS.md`, `.github/workflows/release.yml`
- `desktop-rs/` (entire Rust/Tauri v2 runtime)
- `desktop/menu-template.mjs`, `desktop/{hub,stack}.{html,css,js}`, `desktop/{hub,stack}-preload.cjs`, `desktop/icon.ico`
- `assets/characters/gpt/` (GPT-chan assets, 4-language quotes, 16-direction `look/` PNGs, MIT `LICENSE`)
- `scripts/fork/*`, `scripts/brand-electron*.mjs`, `scripts/conversation-bridge.mjs`, `scripts/convert-macos-videos.mjs`, `scripts/fast-hook.c`, `scripts/run-hook.cmd`
- `sidecars/gemini_chan/fork/*`

### Modified Upstream Files (must preserve fork additions during conflict resolution)
- `desktop/main.mjs`: shared `menu-template.mjs` wiring; on-demand `hubWindow`/`stackWindow` create & destroy-on-hide; `powerMonitor` lock/suspend pause (`systemPaused`); adaptive `pollInput` proximity backoff; `--max-old-space-size=128`; parent-exit watchdog; `GPT-chan` gaze `pet:cursor` forwarding.
- `desktop/renderer.js` / `desktop/preload.cjs` / `desktop/overlay-input.mjs` / `desktop/adapters/antigravity.mjs`: idle 15fps throttle & `systemPaused` handling; `hub`/`stack` IPC hooks; proximity backoff helper; `GPT-chan` 16-direction gaze tracking; `sidecar-pose.json` master-follower pose sync (fallback to local scheduler when sidebar is closed).
- `scripts/character-selection.mjs` & `scripts/character-registry.mjs`: 3rd character `gpt` (GPT-chan) registry, model slug matching (`gpt-*`, `chatgpt-*`, `codex*`, `o1/o3/o4-*`), `gptCoreActions` / `gptFallback`, and `validateCharacterCatalog` validation.
- `scripts/runtime-paths.mjs`: fork config keys (`desktopRuntime`, `autoStartDesktop`, `hubPillDisplay`, `quickApproveEnabled`, `gptSkin`) and `scripts/fork/paths.mjs` re-exports.
- `scripts/desktop-pet.mjs` & `scripts/setup-desktop.mjs`: platform-specific `auto` policy (macOS Rust-first, Windows/Linux Electron-first); flattened `desktop-runtime/{bin,rust,electron}` layout; Release SHA256 downloads + proxy `curl` fallback.
- `scripts/install.mjs`, `scripts/run-hook.sh`, `hooks.json`: `fast-hook` C compilation & `hook.sock` / Windows `run-hook.cmd` Named Pipe dispatch; `excluded` includes `videos-macos` and `fast-hook[.exe]`; T3 Code auto-registration; `NODE_USE_ENV_PROXY=1`.
- `scripts/hook-bridge.mjs` & `scripts/context-engine.mjs`: `scripts/fork/{auto-start,quick-approve}.mjs` hooks.
- `sidecars/gemini_chan/{main.mjs,app.js,index.html,i18n.mjs,quota-client.mjs,update-checker.mjs}`: `fork/{hook-socket,routes}.mjs` wiring; `desktopRuntime` / `hubPillDisplay` / `quickApproveEnabled` / `GPT-chan` UI options, i18n & static route allowlist; fork release repo in `update-checker.mjs`.
- `tests/plugin.test.mjs` & `tests/character-selection.test.mjs`: fork regression tests (keep alongside new upstream tests).

### Post-Merge Verification Checklist
1. Verify all modified upstream files above retain fork hooks and `AGENTS.md` policies.
2. Run `npm test` (and `cd desktop-rs/src-tauri && cargo build --release` if Rust/bridge changed).
3. Run `./scripts/install.sh` and confirm `desktop-runtime/` stays clean (no duplicate `assets/videos-macos/` or `node_modules/`).
