# Seppia Runner

A VS Code extension that manages a local [seppia](https://github.com/sfumato-ai/seppia) LLM inference server — start, stop, monitor, and configure it without leaving your editor.

## Features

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
| `seppia.apiKey` | Custom API key (leave empty to auto-generate or use secret storage) | `""` |
| `seppia.apiKeyPath` | Custom path to api.key file (defaults to next to model) | `""` |
| `seppia.startOnStartup` | Start the server when VS Code starts | `false` |
| `seppia.shutdownPolicy` | What happens to the server when VS Code closes: `close` (stop with the window), `lastWindow` (keep until the last window closes), `keep` (never stop automatically) | `close` |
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
| `Seppia: Set API Key` | Set a custom API key (or leave empty to generate) |
| `Seppia: Regenerate API Key` | Generate a new random API key |
| `Seppia: Copy API Key` | Copy the current API key to clipboard |

## Copilot context sync

When the context size changes, the extension updates your
`chatLanguageModels.json` entry for the seppia model:

- `maxInputTokens` = context size − 16384
- `maxOutputTokens` = 16384

so input + output always equals the server's `--ctx` value.

## API key setup

The extension manages API keys automatically. The key is:

1. **Generated once** on first start if `seppia.useApiKeyFile` is true (default), stored in VS Code secret storage
2. **Written to disk** as `api.key` next to your model (or at `seppia.apiKeyPath` if set)
3. **Passed to the server** via `--api-key-file` flag
4. **Synced to Copilot** in your `chatLanguageModels.json` entry under the `apiKey` field

### Managing the API key

- **Set a custom key**: Run "Seppia: Set API Key" from the Command Palette or use the control menu. Leave the input empty to auto-generate.
- **Regenerate**: Run "Seppia: Regenerate API Key" to create a new random key.
- **Copy to clipboard**: Run "Seppia: Copy API Key" to paste it elsewhere.
- **Edit manually**: Set `seppia.apiKey` in VS Code settings (cleared automatically when using commands).

The server process never sees the key in its command-line arguments (it's read from the file), keeping it out of process lists.

### API key file location

By default, the extension writes `api.key` next to your model file:

```
Models/Qwen4-35B-A3B/api.key
```

Set `seppia.apiKeyPath` to use a custom location (e.g., `C:\Users\You\AI\Seppia\api.key`). The extension creates parent directories if needed.

### Copilot integration

When the extension starts the server, it syncs the API key to your `chatLanguageModels.json` entry so Copilot can authenticate. The key lives in VS Code secret storage (Windows Credential Manager) and is never written to disk in plain text except for the `api.key` file that the server reads.

## License

MIT
