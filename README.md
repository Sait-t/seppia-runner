# Seppia Runner

A VS Code extension that manages a local [seppia](http://127.0.0.1:8003) LLM inference server — start, stop, monitor, and configure it without leaving your editor.

![status](https://img.shields.io/badge/status-local--first-green) ![platform](https://img.shields.io/badge/platform-Windows-blue)

## Features

- **Status bar control** — a dedicated status bar item with a live status dot:
  - 🟡 yellow — starting
  - 🟢 green — running
  - ⚪ grey — stopped
- **Rich hover tooltip** — a dashboard-style tooltip with:
  - Model, drafter, and context size
  - Decode speed (tok/s) and time-to-first-token (TTFT)
  - KV cache, VRAM, and RAM usage with colored progress bars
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
- **Start on startup** — optionally launch the server when VS Code starts.
- **Open web UI** — one click opens the seppia web interface in the built-in
  browser or your default browser.

## Requirements

- Windows
- `seppia.exe` installed (default: `%LOCALAPPDATA%\seppia\bin\seppia.exe`)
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
| `seppia.contextSize` | Context size in tokens (`0` = auto) | `1048576` |
| `seppia.contextSizeSlider` | Context slider preset (0–10 → 4K–4M) | `8` |
| `seppia.port` | Server port | `8003` |
| `seppia.quant` | Quantization flags (e.g. `kv=seal2`) | `kv=seal2` |
| `seppia.embedHost` | Pass `--embed-host` | `true` |
| `seppia.extraArgs` | Extra CLI arguments | `[]` |
| `seppia.useApiKeyFile` | Use an API key file for auth | `true` |
| `seppia.startOnStartup` | Start the server when VS Code starts | `false` |
| `seppia.showStatusBar` | Show the status bar item | `true` |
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

## Copilot context sync

When the context size changes, the extension updates your
`chatLanguageModels.json` entry for the seppia model:

- `maxInputTokens` = context size − 16384
- `maxOutputTokens` = 16384

so input + output always equals the server's `--ctx` value.

## API key setup

The extension never stores your API key in source control or in the
repository. Keys live only on your machine.

### Server API key (`api.key`) — automatic

When `seppia.useApiKeyFile` is enabled (default), the extension **generates a
random key on first start** and writes it to an `api.key` file next to your
model, then passes `--api-key-file` to the server so the key never appears in
the process command line. The key is also stored in VS Code's secret storage
(Windows Credential Manager), so it survives even if the file is deleted.

No setup is required — just install and start the server. To rotate the key,
delete the `api.key` file next to your model and restart the server.

### Copilot API key (`chatLanguageModels.json`)

The Seppia entry added to `%APPDATA%\Code\User\chatLanguageModels.json` uses a
VS Code secret input placeholder:

```json
"apiKey": "${input:chat.lm.secret.seppia}"
```

The actual value is never written to that file — VS Code prompts for it and
stores it in the OS secret storage (Windows Credential Manager). Set it to the
contents of the `api.key` file next to your model.

> **Note:** `chatLanguageModels.json` lives outside this repository, and the
> extension only ever writes the placeholder — never the secret itself.

## License

MIT
