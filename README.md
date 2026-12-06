# Roomy for Firefox (MV3)

Automated, zero-conflict Firefox MV3 wrapper for [`Planetes1mal/roomy`](https://github.com/Planetes1mal/roomy).

## How It Works

Instead of modifying upstream Roomy source files directly, [`scripts/build-firefox.mjs`](scripts/build-firefox.mjs) builds or reads the compiled upstream `dist/` bundle (`background.js`, `popup/*`, `options/*`, `content/*`, `fonts/*`, `icons/*`, `_locales/*`) into `dist/firefox/` and applies minimal Firefox MV3 transforms:

- Replaces `background.service_worker` with `background.scripts: ["background.js"]` in `manifest.json`.
- Injects `browser_specific_settings.gecko` (`id`: `roomy-firefox@beroberobaa.github.io`, `strict_min_version`: `142.0`, `data_collection_permissions`, and self-hosted `update_url`).
- Strips Chrome-only manifest keys (`minimum_chrome_version`, `version_name`).
- Updates `onPermissionsChanged()` in `background.js` to reconcile all sites (`SITES`) so granting Gemini host permission immediately injects into open Gemini tabs, and stubs Chrome-only `chrome.permissions.addHostAccessRequest`.
- Wraps `chrome.runtime.getContexts` in `popup/popup.js` with a `chrome.tabs.query` fallback so clicking **Settings** works in Firefox.

## Local Development & Temporary Testing

1. **Install dependencies:**
   ```bash
   npm install
   ```

2. **Build and lint:**
   ```bash
   npm run build
   npm test
   npm run lint
   ```
   *(To build from an existing upstream `dist/` or repo checkout instead of downloading from GitHub, pass `-- --upstream-dir <path>`.)*

3. **Test in Firefox (`about:debugging`):**
   - Open `about:debugging#/runtime/this-firefox` in desktop Firefox.
   - Click **Load Temporary Add-on…** and select `dist/firefox/manifest.json`.
   - Verify:
     - Background event page starts without errors.
     - `gemini.google.com`: width choices (`Original`, presets, slider), text size, spacing (`Original`/`Compact`/`Tighter`/`Custom`), Timeline hover/keyboard navigation, and the **Settings** button opening `options/options.html`.
     - Optional sites (`chatgpt.com`, `claude.ai`, `chat.deepseek.com`, `grok.com`, `google.com/?udm=50`, `notebook.google.com`): grant access via the popup's **Turn on for all sites** or **Only this site** controls and confirm controls apply immediately.

## Automated Signing & Self-Hosted Auto-Updates

The GitHub Actions workflow [`.github/workflows/sync-firefox.yml`](.github/workflows/sync-firefox.yml) runs daily (and manually via **workflow_dispatch**) to sync new stable releases from `Planetes1mal/roomy`, build upstream, apply the Firefox MV3 transforms, sign an unlisted `.xpi` via Mozilla AMO, attach it to a GitHub Release, and update [`updates.json`](updates.json).

### One-Time Setup

1. **Make `beroberobaa/roomy-firefox` public** on GitHub so Firefox can fetch `updates.json` and signed `.xpi` release assets without authentication.
2. **Generate AMO API credentials** at [addons.mozilla.org/developers/addon/api/key/](https://addons.mozilla.org/developers/addon/api/key/).
3. **Add repository secrets** in GitHub (**Settings → Secrets and variables → Actions**):
   - `AMO_JWT_ISSUER`
   - `AMO_JWT_SECRET`
4. **Push this repository to `main`** and trigger **Sync & Sign Firefox Extension** manually from the **Actions** tab.
5. **Install the signed `.xpi` once** from the created GitHub Release (drag and drop into Firefox or open the `.xpi` file). Firefox will automatically check `updates.json` and install future updates in the background.
