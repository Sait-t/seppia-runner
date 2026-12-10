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
- At least one model under `~/AI/Models` (one folder per model, containing a
  `.gguf` file or `model.safetensors`)

## Settings

| Setting | Description | Default |
| --- | --- | --- |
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

## License

MIT
