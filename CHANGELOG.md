# Changelog

## [0.14.0]
- **Changed**: seppia v0.9.0 KV cache SSOT — the KV preset picker and `seppia.kvQuant` now offer only the 7 standardized formats (`seal2`, `seal3`, `seal4`, `seal42`, `fp8`, `int8`, `bf16`); the legacy `k8v4`/`int4`/`fp4`/`tq4`/`tq3` entries are gone (seppia >= 0.9.0 rejects them at startup with a migration hint)

## [0.13.7]
- **Fixed**: DFlash2 drafter discovery no longer needs the drafter folder to match the model folder name — any folder whose name mentions `dflash` and holds weights is found, closest first (subfolders of the model dir up to 2 deep, then ancestor dirs up to 3 levels), with a single weight-bearing subfolder as last resort
- **Fixed**: drafter-weight folders (e.g. `Qwen4-35B-A3B-Dflash2`) no longer show up as servable models in the model list

## [0.13.1]
- **Fixed**: the "--ple-io ram needs X MiB pinned host RAM, exceeding remaining safe host pin budget" startup failure is no longer mysterious — the runner now parses the required/available MiB, explains that another seppia instance is usually holding the pin budget, and offers a one-click switch of `seppia.pleIo` to auto
- **Added**: pre-spawn free-RAM check — starting with `seppia.pleIo: ram` while less than ~13 GiB of RAM is free warns up front (with "Set PLE IO to auto" / "Start anyway" / cancel) instead of failing mid-load

## [0.13.0]
- Consolidated seppia v0.8.3 compatibility release (supersedes 0.12.0/0.12.1): multi-model presets with live switching + preload, CUDA UMD detection fix, SpillStats telemetry, version-gated v0.8.3 engine flags, embed-host tri-state, Inkling-only KV gating, preset generator fixes (no alias id desync; per-model drafter-path), banner conflict/spec diagnostics — full parity with seppi 1.8

## [0.12.1]
- **Added**: seppi parity — `seppia.pleCache` (`--ple-cache`), `seppia.moeHostBudget` (`--moe-host-budget`; `off` forces full VRAM residency), and tri-state `seppia.embedHost` (`auto`/`on`/`off`, legacy booleans still work) in settings, control menu, serve args, and warmup/bench engine args
- **Fixed**: models.ini generator no longer writes `alias =` (seppia treats alias as the model id, desyncing `load-on-startup`) and now writes per-model `drafter-path` for dflash2 plus `ple-io`/`ple-cache`/`moe-host-budget`/tri-state `embed-host` in `[*]`
- **Added**: startup diagnostics in the output channel — CLI conflict groups and drafter/spec disable reasons are surfaced when the server prints them

## [0.12.0]
- **Added**: seppia v0.8.3 support. Multi-model presets: `seppia.modelsPreset` + "Manage models.ini…" generate a `--models-preset` INI from detected models; the server then serves all of them via `GET /v1/models` with live switching (no restart). "Live Models" menu entries preload a model into VRAM with cold-swap-aware timeouts; `seppia.maxLoadedModels` / `seppia.queueTimeoutS` tune residency and swap patience
- **Fixed**: CUDA variant detection for updates — newer drivers print `CUDA UMD Version:` (the old regex only matched `CUDA Version:` and silently fell back to cu128 on CUDA 13+ machines like RTX 4090 + R580+ drivers). New `seppia.cudaVariant` setting overrides auto-detection (cu134/cu128)
- **Added**: v0.8.3 engine flags, version-gated so older servers never see them: `seppia.spillMode` (`--spill-mode`), `seppia.draftTokens` (`--draft-tokens`), `seppia.minConfidence` (`--min-confidence`), `seppia.kvGrow` (off passes `--no-kv-grow`; elastic KV growth is default-on in 0.8.3)
- **Added**: SpillStats from `/v1/stats` (spill mode + host/disk/gpu bytes) in the status-bar tooltip and control menu
- **Changed**: KV cache presets mark the Inkling-2-only formats (k8v4/tq3/tq4/int4/fp4) and warn when picked for another model family — seppia >= 0.8.3 rejects them there

## [0.11.15]
- **Added**: `seppia.prefillChunk` - prompt tokens per prefill chunk passed as `--prefill-chunk` on serve, warmup, and bench (default `4096`; `0` omits the flag). A single image must fit in one prefill chunk, and the server default (2048) sits below the image-token cap (4096), so screenshots larger than ~2.1MP failed with "single prompt image exceeds prefill_chunk_tokens". Deep setting only - not in the quick control menu

## [0.11.14]
- **Added**: `seppia.kvDisk` - NVMe KV parking passed as `--kv-disk` on serve, warmup, and bench (default `auto` = `~/.cache/seppia/kv`); warm prefixes park on disk instead of being dropped, and the control menu shows/edits the setting
- **Added**: automatic warmup - the warm prefix is re-parked silently (last used preset, default `opencode`) when engine-affecting settings change or the server starts; toggle with `seppia.autoWarmup`, failures go to the Seppia output channel only
- **Changed**: context is now labelled "context size maximum" throughout - it caps the auto-fitted context, it does not force it

## [0.11.11]
- **Changed**: context is now a cap, not a hard size - the server is started with `--ctx auto:<cap>` (or plain `--ctx auto` when the size is `0`) instead of a fixed `--ctx <tokens>`, so seppia fits the context to whatever VRAM is free at startup while never exceeding your configured size. The "KV cache does not fit" rejection and its fallback flows remain as safety nets for older servers

## [0.11.10]
- **Added**: recovery from mid-generation GPU crashes - when the server dies with `cudaErrorIllegalAddress` (illegal GPU memory access, usually VRAM overcommit when no `--vram-budget` cap is set), the runner detects it in stdout/stderr and offers a restart at half the context (or a user-chosen size). The smaller context applies to that run only; the saved preference is never overwritten

## [0.11.7]
- **Added**: `seppia.kvHostBudget` - optional host-RAM KV parking budget passed to `--kv-host-budget` on serve, warmup, and bench. Set it to `auto` or a size (e.g. `8gb`) to let the KV cache exceed VRAM at the cost of PCIe bandwidth; left empty (off) by default for speed

## [0.11.6]
- **Added**: automatic recovery when the server refuses to start because the KV cache does not fit in VRAM ("requested context … exceeds primary VRAM + elastic MoE reclaim") - the runner parses the shortfall from seppia's error, offers the largest context that fits (with 10% headroom) or a custom size, and restarts the server with the new `seppia.contextSize`

## [0.11.5]
- **Fixed**: Copilot warmup was rejected with "prefix has 46 tokens, below --min-park-tokens 256; serve would never restore it" - the synthetic warmup payload now uses a full-length coding-assistant system prompt, so the prefix renders well above the 256-token parking threshold (verified via `--dry-run`)

## [0.11.4]
- **Fixed**: Copilot warmup failed because it passed `--preset none` together with `--messages`, which are mutually exclusive - the warmup now uses `--messages` alone

## [0.11.3]
- **Added**: `Warm Up Model` command - prefill the KV cache with a built-in OpenCode preset or a custom Copilot prompt (`seppia.warmupPrompt`), cached per model and prompt
- **Added**: `Run Bench` command for quick server benchmarks
- **Added**: `seppia.profile` profile setting

## [0.11.2]
- **Added**: VRAM budget control — `seppia.vramBudget` accepts presets (`4gb`, `6gb`, `8gb`, `12gb`, `16gb`, `24gb`) or a manual value (`auto`, or any `SIZE` string), passed to the server as `--vram-budget`. The control menu offers the presets directly
- **Added**: vision tower modes `resident` (keep the tower pinned in RAM) and `dynamic` (load/unload on demand) to `seppia.vision` and the Vision menu
- **Added**: LoRA support — `seppia.loraDir` declares a folder of adapters (`.gguf` / `.safetensors` files, or subfolders containing `adapter_config.json`) and `seppia.loraPaths` lists additional adapters (optional `:SCALE` suffixes) not on disk yet; every selected adapter is passed to the server as `--lora`
- **Fixed**: DFlash2 drafting failed to find checkpoints in nested model folders ("no DFlash2 checkpoint found") — the drafter path probe now walks up to three parent directories and falls back to the user-declared `seppia.drafterPath`, matching the resolution used by the seppi CLI

## [0.11.1]
- **Fixed**: switching the API format to `chat-completions` wrote an endpoint that does not exist. The URL was built by interpolating the setting's name (`/v1/chat-completions`), but seppia serves that format at `/v1/chat/completions`, so Copilot's requests were rejected while the Continue and web clients (which use the correct path) kept working. The endpoint is now looked up from an explicit per-format table, matching the paths already advertised in the control menu

## [0.11.0]
- **Added**: opt-in Continue integration — `seppia.continue` (default `false`) registers the server in `~/.continue/config.yaml` as a `chat` + `autocomplete` model (provider `openai`, `apiBase` pointed at the running server, API key from secret storage). The entry is marked with `# seppia-runner`, updated in place when host/port/key change, and removed again when the setting is turned off; other models in your Continue config are never touched
- Toggle it from the control menu (`Register in Continue…`) or the settings UI

## [0.10.3]
- **Added**: shows the seppia version installed on this machine — in the status-bar tooltip and as a line in the control menu (read from `seppia --version`, so a custom `seppia.executablePath` is honoured)
- **Added**: update check against the latest [seppia release](https://github.com/sfumato-ai/seppia/releases) — when a newer version exists the menu offers `Update seppia → vX`, which downloads the archive for your OS and CUDA variant, verifies it against the release's `SHA256SUMS.txt`, and installs it over the current one. Set `seppia.checkForUpdates` to `false` to skip the check entirely
- The check runs once per session in the background, never prompts on startup, and fails silently when offline

## [0.10.2]
- **Fixed**: rare "An unexpected exception occurred" dialog next to the Seppia button — background promises (config-sync hooks, startup probes, stats sync) that rejected without a handler crashed VS Code's extension host. Failures are now logged to the Seppia Server output channel and the status bar falls back to a consistent state instead of crashing

## [0.10.0]
- **Added**: thinking controls — `seppia.thinkingReserve` (tokens reserved for the final answer, `--thinking-answer-reserve`) and `seppia.thinkingLoopGuard` (`on` / `off` / empty to omit `--thinking-loop-guard`), both reachable from the control menu
- **Added**: KV-cache presets — `seppia.kvQuant` picks among seal2/seal3/seal4/seal42/tq3/tq4/k8v4/fp8/int8/int4/fp4/bf16 and rewrites `seppia.quant` as `kv=<value>`; the raw `seppia.quant` field stays available for fuller specs (e.g. `kv=fp8,dense=int8`)

## [0.9.1]
- **Added**: `seppia.apiType` setting and an "API Format" section in the control menu — switch the Seppia entry between OpenAI Chat Completions (`/v1/chat/completions`), OpenAI Responses (`/v1/responses`), and Anthropic Messages (`/v1/messages`). Seppia serves all three; the setting rewrites the entry's url, `apiType`, and `reasoningEffortFormat` together so Copilot always matches the wire format
- Changing the format takes effect after a window reload (Copilot reads the entry at startup); the server itself needs no restart

## [0.9.0]
- **Added**: vision tower control — `seppia.vision` setting and a "Vision" section in the control menu (`auto` / `on` / `off` / a custom mmproj path), passed to the server as `--vision=<value>` (`off` disables it, saving VRAM/RAM)
- The `Seppia: Set Vision Tower (on / off / auto)` command opens the same picker from the Command Palette
- `chatLanguageModels.json` now follows the setting: with vision `off` the entry's `vision` flag is set to `false`, so Copilot stops offering image attachments for a server that cannot load them
- Changing the setting prompts to restart the server — a running server keeps the vision tower it started with

## [0.8.5]
- **Fixed**: at startup, a server that is still loading its model (started by `seppi`, another window, or autostart) showed a plain "stopped" until it finished answering — now the status shows "Seppia starting…", flips to running the moment the port answers, and resets if the process dies before opening it
- A seppia process is only treated as such while it actually exists (checked via `Get-Process seppia`), so no more phantom "starting" states

## [0.8.4]
- **Fixed**: the status bar now follows servers started outside the extension — e.g. `seppi serve` from a terminal. A background watchdog probes the server port every few seconds, so a CLI-started server flips the status to running (and adopts its stats), and stopping it flips back to stopped
- A server that dies bypassing the exit handler (hard crash) is now detected as crashed within a few seconds instead of looking "running" forever
- Tooltips show "(auto-select)" as the model name before a model is explicitly chosen, instead of "not set"

## [0.8.3]
- **Fixed**: Seppia's vision capability not being recognized by Copilot — existing `chatLanguageModels.json` entries were never repaired on startup, so an entry created with `vision` missing or `false` stayed that way forever. Entry repair now also enforces `vision: true`, `toolCalling: true`, `thinking: true`, and `reasoningEffortFormat: "chat-completions"` (your `supportsReasoningEffort` list and other customizations are left untouched)

## [0.8.2]
- **Fixed**: the Seppia entry in `chatLanguageModels.json` kept the `url` from first install, so Copilot still called the old address after you changed the host. The url now tracks `seppia.host`/`seppia.port`, both from the control menu and from settings edits
- **Fixed**: a host that can't be reached from this machine (a stale or remote IP) no longer makes readiness probing hang until the 2-minute timeout — health and stats checks fall back to loopback, while the address written for Copilot is left untouched
- `seppia.syncCopilotUrl` (default `true`) disables the url/context sync if you'd rather manage that entry yourself
- Changing the host while a server is running now offers to restart it, since a running server keeps its original bind address

## [0.8.1]
- **Fixed**: the server could be running but reported as not ready when `seppia.host` was set to a specific address — the health probe was hardcoded to `127.0.0.1` and now follows the configured host
- The stats poll, Copilot chat-completions URL, and Web UI link use the configured host too (listen-all addresses still resolve to `127.0.0.1`)

## [0.8.0]
- **Added**: `seppia.host` setting — passed to the server as `--host`; leave empty to omit it
- **Added**: "Host" section in the control menu with selectable addresses from `seppia.hosts` (edit that array to add your IPs), plus a custom host entry
- The status bar Web UI link now points at the configured host (`0.0.0.0` still maps to `127.0.0.1`)

## [0.7.1]
- **Fixed**: stopping the server left it running — on Windows the spawn goes through `cmd.exe`, so `proc.kill()` orphaned `seppia.exe` behind the shell. Stop now kills the entire process tree (`taskkill /T /F`)
- After killing, the extension verifies the port actually closed and falls back to killing whatever is still listening
- Window-close shutdown uses the same tree kill (fixes orphaned servers with the default `close` policy)
- macOS/Linux: server spawned in its own process group so stop can SIGKILL the whole group

## [0.7.0]
- **First install**: asks where the API key file should live and whether to generate a key (`sk-<guid>`, same format as the seppia tooling) or enter one manually — skipped when a Seppia entry already exists in `chatLanguageModels.json`
- **Security**: removed the plaintext `seppia.apiKey` setting; keys live only in VS Code secret storage. Any legacy value is migrated and cleared from settings automatically
- **Cross-platform**: `chatLanguageModels.json` path resolved per-OS (`%APPDATA%` / `~/Library/Application Support` / `~/.config`), stopping an external server works via `lsof`/`fuser` on macOS/Linux, and the shutdown policy counts VS Code windows on all platforms
- Generated keys now use the `sk-` GUID format and are written to the key file with no trailing newline

## [0.6.1]
- **Fixed**: tooltip stats (decode speed, KV/VRAM/RAM bars) — `/v1/stats` is behind the API key, so polling now sends the `Authorization: Bearer` header from the key file
- **Fixed**: `seppia.apiKeyPath` now supports `~` and relative paths, and is the single canonical key file location
- **Fixed**: the API key is never written into `chatLanguageModels.json`; the entry uses a `${input:seppiaApiKey}` placeholder and any raw key found there is normalized back to a placeholder
- Keys entered with surrounding quotes/spaces are now trimmed and de-quoted
- Added "Seppia: Set API Key File Location" command and a "Key File Location…" menu item
- Set/Regenerate now tell you exactly what to do next and copy the new key to the clipboard

## [0.6.0]
- **Fixed**: API key not being passed correctly when server is started from extension
- **Fixed**: Now properly syncs API key to `chatLanguageModels.json` for Copilot integration
- **Added**: "Seppia: Set API Key" command to configure custom keys or auto-generate
- **Added**: "Seppia: Regenerate API Key" command to create new random keys
- **Added**: "Seppia: Copy API Key" command to copy current key to clipboard
- **Added**: `seppia.apiKey` configuration option for custom API keys
- **Added**: `seppia.apiKeyPath` configuration option for custom key file location
- **Added**: API key management section in quick-pick control menu
- **Improved**: Key file is now guaranteed to exist and match stored key before server start

## [0.5.10]
- Fixed repository URL (Sait-t/seppia-runner)

## [0.5.9]
- `seppia.shutdownPolicy` setting: `close` (default, stop with the window), `lastWindow` (keep until the last VS Code window closes), `keep` (never stop automatically)

## [0.5.8]
- README fixes (correct seppia link, removed badges)

## [0.5.7]
- First-run setup asks where models are stored (`seppia.modelFolders`, multiple folders supported)
- "Manage Model Folders…" entry in the control menu

## [0.5.6]
- Auto-generates the server `api.key` on first start (stored in VS Code secret storage)
- Adds the Seppia entry to `chatLanguageModels.json` if missing (never overwrites an existing entry)
- README section documenting API key setup

## [0.5.5]
- Progress bars (KV, VRAM, RAM) in the hover tooltip, styled after the seppia web UI
- Decode speed and TTFT shown in tooltip and quick-pick menu
- Extension icon and marketplace detail page

## [0.5.4]
- Copilot context sync: `maxInputTokens = ctx - 16384`, `maxOutputTokens = 16384`

## [0.5.3]
- Context sync writes both input and output token budgets

## [0.5.2]
- Context sync via `contextWindow`

## [0.5.1]
- DFlash2 drafter weights auto-detection (`--drafter-path`)
- Model list scans `~/AI/Models` folders

## [0.5.0]
- Health-poll based start detection (starting → running)
- Single-instance guarantee: probe port, adopt existing server, kill external servers
- Context size slider setting with Copilot `chatLanguageModels.json` sync
- Status dot indicators (grey/yellow/green)

## [0.4.0]
- Dashboard-style MarkdownString hover tooltip

## [0.3.0]
- Replaced webview panel with quick-pick menu + tooltip

## [0.1.0]
- Initial release: status bar item, server lifecycle, webview panel
