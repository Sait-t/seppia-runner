# Seppia Runner API Key Fixes

## Issues Fixed

### 1. **API Key Not Working When Started from Extension**
**Problem**: When running the Seppia server from the extension, the API key wasn't being passed correctly to the server process, causing authentication failures. The user had to manually start the server with `--api-key-file` to get it working.

**Root Cause**: The extension was generating/storing the API key but not ensuring it was properly written to the `api.key` file that gets passed to the server via `--api-key-file`.

**Solution**: 
- Added `syncApiKey()` function that:
  1. Retrieves the API key from settings, secret storage, or generates a new one
  2. Writes it to the `api.key` file (at `seppia.apiKeyPath` or next to the model)
  3. Syncs the key to `chatLanguageModels.json` for Copilot integration
- Called `syncApiKey()` before starting the server to ensure the file exists and matches

### 2. **No User-Facing API Key Management**
**Problem**: Users couldn't set, regenerate, or view their API key from the UI. They had to manually edit files or use PowerShell commands.

**Solution**: Added three new commands:
- **`Seppia: Set API Key`**: Opens an input box to enter a custom key (or leave empty to auto-generate)
- **`Seppia: Regenerate API Key`**: Generates a new random key with confirmation dialog
- **`Seppia: Copy API Key`**: Copies the current key to clipboard for manual use

All commands are also available in the quick-pick menu under "API Key" section.

## New Features

### Configuration Options
- **`seppia.apiKey`**: Custom API key string (leave empty for auto-generation)
- **`seppia.apiKeyPath`**: Custom path for the `api.key` file (defaults to next to model)

### Workflow
1. **First start**: Extension auto-generates a key, writes it to `api.key`, and syncs to Copilot
2. **Manual control**: Users can set/regenerate/copy keys via commands or menu
3. **Server start**: Extension ensures `api.key` file exists and matches the stored key
4. **Copilot sync**: Key is automatically updated in `chatLanguageModels.json`

## Technical Changes

### Modified Files
- `src/extension.ts`:
  - Added `getApiKeyFilePath()` to resolve key file location
  - Added `getApiKey()` to retrieve/generate the current key
  - Added `syncApiKey()` to write the key file and sync to Copilot
  - Added `syncApiKeyToCopilot()` to update `chatLanguageModels.json`
  - Added `setApiKeyDialog()`, `regenerateApiKeyImpl()`, `copyApiKeyToClipboard()` for user commands
  - Registered 3 new commands in `activate()`
  - Added API key section to quick-pick menu
  - Updated `buildArgs()` to call `syncApiKey()` before building server arguments

- `package.json`:
  - Added 3 new command definitions
  - Added command palette entries for the new commands
  - Added `seppia.apiKey` and `seppia.apiKeyPath` configuration options

- `README.md`:
  - Documented new commands
  - Documented new configuration options
  - Rewrote API key setup section to explain the new workflow

## Usage Examples

### Setting a Custom API Key
1. Run "Seppia: Set API Key" from Command Palette
2. Enter your custom key (or leave empty to auto-generate)
3. Key is saved to secret storage and written to `api.key`

### Regenerating the Key
1. Run "Seppia: Regenerate API Key"
2. Confirm the action
3. New random key is generated and synced

### Copying the Key for Manual Use
1. Run "Seppia: Copy API Key"
2. Key is copied to clipboard
3. Paste into manual server startup command if needed

## Testing

The extension now:
✅ Compiles without errors  
✅ Creates `api.key` file on first start  
✅ Passes `--api-key-file` to server correctly  
✅ Syncs key to `chatLanguageModels.json`  
✅ Provides UI for managing the key  

## Migration Notes

Users with existing setups:
- Existing `api.key` files will be preserved
- Existing keys in secret storage will be reused
- No manual intervention required
- The extension will detect and adopt existing keys on first run