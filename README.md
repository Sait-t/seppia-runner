# Seppia Runner

![Seppia Runner demo](docs/demo.gif)

A VS Code extension that manages a local [seppia](https://github.com/sfumato-ai/seppia) LLM inference server — start, stop, monitor, and configure it without leaving your editor.

> **Platforms:** the extension runs on Windows, macOS, and Linux, but the
> **seppia server itself is only available on Windows and Linux** — there is no
> macOS build of seppia. Install this extension on a Windows or Linux machine
> to actually run a server.

| Platform | seppia server |
| --- | --- |
| Windows | ✅ available |
| Linux | ✅ available |
| macOS | ❌ not available (no seppia build) |

## Features

- **Rich hover tooltip** — a dashboard-style tooltip with:
  - Model, drafter, and context size
  - Decode speed (tok/s) and time-to-first-token (TTFT)
  - KV cache, VRAM, and RAM usage with colored progress bars
- **Version & updates** — shows the seppia version installed on this machine and,
  when a newer [release](https://github.com/sfumato-ai/seppia/releases) exists,
  offers to download and install it (opt out with `seppia.checkForUpdates`)
- **Quick-pick menu** — click the status bar item for a control menu:
  - Start / Stop / Restart the server
  - Switch model (auto-detected from `~/AI/Models`)
  - Switch drafter (MTP, DFlash2, auto, none, …)
  - Pick context size (4K–4M presets or custom)
  - Open the web UI and output logs
- **Single instance guarantee** — probes the port before starting; adopts an
  already-running server instead of launching a duplicate, and can stop
  externally-started servers too.
- **Copilot integration** — syncs the context size to your
  `chatLanguageModels.json` so Copilot uses the right
  `maxInputTokens` / `maxOutputTokens` for the running server.
- **Continue integration (opt-in)** — `seppia.continue` registers the server
  in `~/.continue/config.yaml` as a chat + tab-autocomplete model; the entry
  follows host/port changes and is removed when you disable it.
- **Start on startup** — optionally launch the server when VS Code starts.
- **Open web UI** — one click opens the seppia web interface in the built-in
  browser or your default browser.

## Requirements

- Windows or Linux (seppia has no macOS build; the extension itself loads
  anywhere VS Code runs)
- `seppia` installed and on your PATH
- At least one model folder containing models (one folder per model, each with
  a `.gguf` file or `model.safetensors`). On first run the extension asks where
  your models are stored; you can add multiple folders via
  `seppia.modelFolders` or the control menu.

## Settings

| Setting | Description | Default |
| --- | --- | --- |
| `seppia.modelFolders` | Folders containing your model folders (asked on first run) | `[]` |
| `seppia.modelPath` | Path to the model GGUF file | auto-detected |
| `seppia.drafter` | Drafter mode: `mtp`, `dflash2`, `auto`, `none`, `dspark`, `suffix`, `hybrid` | `mtp` |
| `seppia.contextSize` | Context cap in tokens (`0` = uncapped) | `1048576` |
| `seppia.contextSizeSlider` | Context slider preset (0–10 → 4K–4M) | `8` |
| `seppia.port` | Server port | `8003` |
| `seppia.host` | Address passed to `--host` (empty = omit) | `""` |
| `seppia.hosts` | Selectable host addresses shown in the control menu | `["127.0.0.1", "0.0.0.0"]` |
| `seppia.syncCopilotUrl` | Keep the Seppia entry's url in `chatLanguageModels.json` in sync with host/port | `true` |
| `seppia.continue` | Register the server in `~/.continue/config.yaml` (chat + tab autocomplete) | `false` |
| `seppia.quant` | Quantization flags (e.g. `kv=seal2`) | `kv=seal2` |
| `seppia.embedHost` | Pass `--embed-host` | `true` |
| `seppia.vision` | Vision tower: `""` (omit), `auto`, `on`, `off` — passed as `--vision=<value>`; a path to mmproj weights also works | `""` |
| `seppia.apiType` | Copilot wire format: `chat-completions` (`/v1/chat/completions`), `responses` (`/v1/responses`), or `messages` (`/v1/messages`, Anthropic-style) | `chat-completions` |
| `seppia.thinkingReserve` | Tokens reserved for the final answer (`--thinking-answer-reserve`); `0` omits it | `0` |
| `seppia.thinkingLoopGuard` | `on` / `off` / `""` (omit `--thinking-loop-guard`) | `""` |
| `seppia.kvQuant` | KV preset (seal2…bf16); rewrites `seppia.quant` as `kv=<value>` | `seal2` |
| `seppia.extraArgs` | Extra CLI arguments | `[]` |
| `seppia.useApiKeyFile` | Use an API key file for auth | `true` |
| `seppia.apiKeyPath` | Path to the `api.key` file (asks on first install; supports `~`) | next to model |
| `seppia.startOnStartup` | Start the server when VS Code starts | `false` |
| `seppia.shutdownPolicy` | What happens to the server when VS Code closes: `close` (stop with the window), `lastWindow` (keep until the last window closes), `keep` (never stop automatically) | `close` |
| `seppia.showStatusBar` | Show the status bar item | `true` |
| `seppia.checkForUpdates` | Check GitHub releases once per session for a newer seppia | `true` |
| `seppia.openInVsCode` | Open the web UI in the built-in browser | `true` |

## Commands

| Command | Description |
| --- | --- |
| `Seppia: Show Menu` | Open the control quick-pick menu |
| `Seppia: Start Server` | Start the server |
| `Seppia: Stop Server` | Stop the server |
| `Seppia: Restart Server` | Restart the server |
| `Seppia: Open Web UI` | Open the seppia web interface |
| `Seppia: Open Settings` | Open extension settings |
| `Seppia: Show Output` | Show the server output log |
| `Seppia: Set API Key` | Set a custom API key (or leave empty to generate) |
| `Seppia: Regenerate API Key` | Generate a new random API key |
| `Seppia: Copy API Key` | Copy the current API key to clipboard |
| `Seppia: Set API Key File Location` | Choose where the `api.key` file lives |

## Copilot context sync

When the context size changes, the extension updates your
`chatLanguageModels.json` entry for the seppia model:

- `maxInputTokens` = context size − 16384
- `maxOutputTokens` = 16384

so input + output always equals the configured context size. The server receives
`--ctx auto:CAP`, so it may fit less than the cap when VRAM is tight; the Copilot
limits above always reflect your configured size.

## Continue integration

When `seppia.continue` is `true` (default `false`), the extension maintains a
`Seppia` entry in `~/.continue/config.yaml` under `models:` with both `chat`
and `autocomplete` roles, so the Continue extension can use the server for
chat and tab completion.

- The entry's `apiBase`, `apiKey`, and `title` track the current host/port and
  API key, so menu toggles and key rotation keep it correct
- Entries written by older versions (without the `# seppia-runner` marker) are
  still recognised and updated in place
- Turning the setting off — via the control menu (`Register in Continue…`) or
  the settings UI — removes the entry again, leaving your other models alone

## API key setup

The extension manages API keys automatically. The key is:

1. **Generated once** on first start if `seppia.useApiKeyFile` is true (default), stored in VS Code secret storage
2. **Written to disk** as `api.key` at `seppia.apiKeyPath` if set (supports `~` and relative paths), otherwise next to your model
3. **Passed to the server** via `--api-key-file` flag
4. **Used for status polling** — the tooltip's decode speed and utilization stats are fetched with the same key

The key is **never** written into `chatLanguageModels.json`. That entry uses a
hidden placeholder (`"apiKey": "${input:seppiaApiKey}"`) and VS Code keeps the
actual value in its own secret storage. Any raw key found in that file is
automatically normalized back to a placeholder.

### Managing the API key

- **First install**: the extension asks where the key file should live and whether to generate a key (`sk-<guid>` format) or enter your own.
- **Set a custom key**: Run "Seppia: Set API Key" from the Command Palette or use the control menu. Quotes and surrounding whitespace are stripped automatically; leave the input empty to auto-generate.
- **Regenerate**: Run "Seppia: Regenerate API Key" to create a new random key (and copy it to the clipboard).
- **Copy to clipboard**: Run "Seppia: Copy API Key" to paste it elsewhere.
- **Change the key file location**: Run "Seppia: Set API Key File Location" (or pick "Key File Location…" in the control menu).

API keys are **never** stored in VS Code settings — they live in VS Code secret
storage (encrypted, per-machine) and in the `api.key` file the server reads.
An older `seppia.apiKey` setting, if present, is migrated into secret storage
and removed from settings automatically.

### One-time paste into VS Code

VS Code's language-model secret storage cannot be written by extensions, so
once per install you paste the key where VS Code asks for it: select the
Seppia model in the model picker, and when prompted for the API key, paste the
value from "Seppia: Copy API Key". After that VS Code remembers it and nothing
else is required. The seppia web UI at `http://127.0.0.1:<port>` asks for the
same key once (it stores it in the browser's localStorage).

### API key file location

By default, the extension writes `api.key` next to your model file:

```
Models/Qwen4-35B-A3B/api.key
```

Set `seppia.apiKeyPath` (or use the Set API Key File Location command) to use a
custom location such as `C:\Users\You\AI\Seppia\api.key`. The extension creates
parent directories if needed and keeps the file in sync with the stored key on
every activation and server start.

## License

MIT
