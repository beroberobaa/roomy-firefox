# Roomy for Firefox (MV3)

Automated, zero-conflict Firefox MV3 wrapper for [`Planetes1mal/roomy`](https://github.com/Planetes1mal/roomy).

## How It Works

Instead of modifying upstream Roomy source files directly, [`scripts/build-firefox.mjs`](scripts/build-firefox.mjs) copies the upstream allowlisted extension files into `dist/firefox/` and applies minimal structural transforms:

- Replaces `background.service_worker` with `background.scripts: ["src/shared/sites.js", "src/background.js"]` in `manifest.json`.
- Injects `browser_specific_settings.gecko` (`id`: `roomy-firefox@beroberobaa.github.io`, `strict_min_version`: `142.0`, `data_collection_permissions`, and self-hosted `update_url`).
- Strips `version_name` if present on upstream RC builds.
- Guards `importScripts('shared/sites.js');` in `src/background.js` so it runs cleanly in Firefox's MV3 event page, and injects open tabs (including Gemini) on `permissions.onAdded`.
- Mirrors `widerRoomySites` and `widerGeminiSettings` from `globalThis` onto `window` for Firefox content script sandboxes (`globalThis !== window`).
- Applies a self-healing `capabilities` patch to `src/content/gemini-content.js` when omitted by upstream.
- Checks and requests runtime host permissions for all sites (including `gemini.google.com`) in `src/popup/popup.js` and `src/popup/state.js` so Firefox MV3 users get an explicit **Allow** button if `host_permissions` isn't persistently granted yet.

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
   *(To build from a local upstream checkout instead of downloading from GitHub, pass `-- --upstream-dir <path>`.)*

3. **Test in Firefox (`about:debugging`):**
   - Open `about:debugging#/runtime/this-firefox` in desktop Firefox.
   - Click **Load Temporary Add-on…** and select `dist/firefox/manifest.json`.
   - Verify:
     - Background event page starts without errors.
     - `gemini.google.com`: width slider/presets (`px` and `%`), reading density, font size stepper, code-block wrapping, user full-width toggle, task presets + Undo restore, and message-jump navigation bar.
     - Optional sites (`chatgpt.com`, `claude.ai`, `chat.deepseek.com`, `google.com/?udm=50`): click **Allow** in the popup, accept Firefox's permission prompt (note: Firefox closes the popup when showing the native prompt), reopen the popup, and confirm controls apply immediately.

## Automated Signing & Self-Hosted Auto-Updates

The GitHub Actions workflow [`.github/workflows/sync-firefox.yml`](.github/workflows/sync-firefox.yml) runs daily (and manually via **workflow_dispatch**) to sync new stable releases from `Planetes1mal/roomy`, sign an unlisted `.xpi` via Mozilla AMO, attach it to a GitHub Release, and update [`updates.json`](updates.json).

### One-Time Setup

1. **Make `beroberobaa/roomy-firefox` public** on GitHub so Firefox can fetch `updates.json` and signed `.xpi` release assets without authentication.
2. **Generate AMO API credentials** at [addons.mozilla.org/developers/addon/api/key/](https://addons.mozilla.org/developers/addon/api/key/).
3. **Add repository secrets** in GitHub (**Settings → Secrets and variables → Actions**):
   - `AMO_JWT_ISSUER`
   - `AMO_JWT_SECRET`
4. **Push this repository to `main`** and trigger **Sync & Sign Firefox Extension** manually from the **Actions** tab.
5. **Install the signed `.xpi` once** from the created GitHub Release (drag and drop into Firefox or open the `.xpi` file). Firefox will automatically check `updates.json` and install future updates in the background.
