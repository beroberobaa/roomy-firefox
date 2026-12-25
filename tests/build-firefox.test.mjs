import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildFirefox,
  transformBackgroundJs,
  transformManifest,
  transformPopupJs
} from '../scripts/build-firefox.mjs';
import { upsertUpdateEntry } from '../scripts/update-manifest.mjs';

const TEST_CONFIG = {
  gecko: {
    id: 'roomy-firefox@beroberobaa.github.io',
    strict_min_version: '142.0',
    update_url: 'https://raw.githubusercontent.com/beroberobaa/roomy-firefox/main/updates.json',
    data_collection_permissions: {
      required: ['none']
    }
  }
};

test('transformManifest converts service_worker to scripts, strips Chrome-only keys, and adds gecko settings', () => {
  const upstreamManifest = {
    manifest_version: 3,
    name: '__MSG_appName__',
    version: '4.0.0',
    version_name: '4.0.0-rc.1',
    minimum_chrome_version: '123',
    background: {
      service_worker: 'background.js'
    }
  };

  const result = transformManifest(upstreamManifest, TEST_CONFIG);

  assert.equal(result.version_name, undefined);
  assert.equal(result.minimum_chrome_version, undefined);
  assert.deepEqual(result.background, {
    scripts: ['background.js']
  });
  assert.deepEqual(result.browser_specific_settings, {
    gecko: {
      id: 'roomy-firefox@beroberobaa.github.io',
      strict_min_version: '142.0',
      update_url: 'https://raw.githubusercontent.com/beroberobaa/roomy-firefox/main/updates.json',
      data_collection_permissions: {
        required: ['none']
      }
    }
  });
  assert.equal(upstreamManifest.version_name, '4.0.0-rc.1');
  assert.equal(upstreamManifest.minimum_chrome_version, '123');
});

test('transformManifest throws when background.service_worker diverges from expected path', () => {
  assert.throws(
    () => transformManifest({ manifest_version: 3, background: { service_worker: 'other.js' } }, TEST_CONFIG),
    /Expected background\.service_worker/
  );
});

test('transformBackgroundJs reconciles all sites on permission change and stubs addHostAccessRequest', () => {
  const input = [
    'async function askForAccess(tabId) {',
    '  if (!chrome.permissions.addHostAccessRequest) return;',
    '  try {',
    '    for (const pattern of missing) await chrome.permissions.addHostAccessRequest({ tabId, pattern });',
    '  } catch (e) {}',
    '}',
    'async function onPermissionsChanged() {',
    '  await Promise.all([reconcileAll(optional()), refreshIntro()]);',
    '}'
  ].join('\n');

  const output = transformBackgroundJs(input);

  assert.match(output, /await Promise\.all\(\[reconcileAll\(SITES\), refreshIntro\(\)\]\);/);
  assert.match(output, /async function askForAccess\(\) \{\}/);
  assert.doesNotMatch(output, /addHostAccessRequest/);
});

test('transformBackgroundJs leaves v4.0.4 native required-site restoration untouched', () => {
  const input = [
    'async function onPermissionsChanged(change = {}) {',
    '  const restored = SITES.filter((site) => site.access === "required" && site.matches.some((match) => change.origins?.includes(match)));',
    '  await Promise.all([reconcileAll([...restored, ...optional()]), refreshIntro()]);',
    '}'
  ].join('\n');

  assert.equal(transformBackgroundJs(input), input);
});

test('transformBackgroundJs throws if onPermissionsChanged body is unexpected', () => {
  assert.throws(
    () => transformBackgroundJs('async function onPermissionsChanged() { return; }'),
    /Expected reconcileAll\(optional\(\)\)/
  );
});

test('transformPopupJs adds chrome.tabs.query fallback when chrome.runtime.getContexts is absent', () => {
  const input = [
    'async function openSettings(hash) {',
    '  const page = chrome.runtime.getURL("options/options.html");',
    '  const contexts = await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.TAB] }).catch(() => []);',
    '}'
  ].join('\n');

  const output = transformPopupJs(input);

  assert.match(output, /typeof chrome\.runtime\.getContexts === "function"/);
  assert.match(output, /chrome\.tabs\.query\(\{ url: `\$\{page\}\*` \}\)/);
  assert.throws(() => transformPopupJs('console.log("no getContexts");'), /Expected chrome\.runtime\.getContexts/);
});

test('buildFirefox copies built v4 files including fonts/options and writes transformed outputs', () => {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'roomy-ff-test-'));
  const upstreamDir = path.join(tempRoot, 'upstream');
  const distDir = path.join(upstreamDir, 'dist');
  const outDir = path.join(tempRoot, 'out');

  try {
    for (const rel of [
      'content/gemini.js',
      'content/gemini.css',
      'popup/popup.html',
      'options/options.html',
      'options/options.js',
      'fonts/fonts.css',
      'ui/theme.js',
      '_locales/en/messages.json',
      'icons/icon16.png',
      'icons/icon48.png',
      'icons/icon128.png',
      'LICENSE'
    ]) {
      const target = path.join(distDir, rel);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, rel === '_locales/en/messages.json' ? '{}' : `// ${rel}\n`, 'utf8');
    }

    writeFileSync(
      path.join(distDir, 'background.js'),
      [
        'async function askForAccess(tabId) { if (!chrome.permissions.addHostAccessRequest) return; }',
        'async function onPermissionsChanged() { await Promise.all([reconcileAll(optional()), refreshIntro()]); }'
      ].join('\n'),
      'utf8'
    );
    writeFileSync(
      path.join(distDir, 'popup/popup.js'),
      'const contexts = await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.TAB] }).catch(() => []);\n',
      'utf8'
    );
    writeFileSync(
      path.join(distDir, 'manifest.json'),
      JSON.stringify({
        manifest_version: 3,
        name: 'Roomy',
        version: '4.0.0',
        minimum_chrome_version: '123',
        background: { service_worker: 'background.js' }
      }),
      'utf8'
    );

    const summary = buildFirefox({ upstreamDir, outDir, config: TEST_CONFIG });

    assert.equal(summary.version, '4.0.0');
    assert.equal(existsSync(path.join(outDir, 'manifest.json')), true);
    assert.equal(existsSync(path.join(outDir, 'background.js')), true);
    assert.equal(existsSync(path.join(outDir, 'options/options.html')), true);
    assert.equal(existsSync(path.join(outDir, 'fonts/fonts.css')), true);

    const builtManifest = JSON.parse(readFileSync(path.join(outDir, 'manifest.json'), 'utf8'));
    assert.deepEqual(builtManifest.background.scripts, ['background.js']);
    assert.equal(builtManifest.minimum_chrome_version, undefined);
    assert.equal(builtManifest.browser_specific_settings.gecko.id, TEST_CONFIG.gecko.id);
    assert.match(readFileSync(path.join(outDir, 'background.js'), 'utf8'), /reconcileAll\(SITES\)/);
    assert.doesNotMatch(readFileSync(path.join(outDir, 'background.js'), 'utf8'), /addHostAccessRequest/);
    assert.match(readFileSync(path.join(outDir, 'popup/popup.js'), 'utf8'), /chrome\.tabs\.query/);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('upsertUpdateEntry appends new versions and updates existing versions idempotently', () => {
  const initial = {
    addons: {
      'roomy-firefox@beroberobaa.github.io': { updates: [] }
    }
  };

  const added = upsertUpdateEntry(initial, {
    id: 'roomy-firefox@beroberobaa.github.io',
    version: '4.0.0',
    updateLink: 'https://example.com/v4.0.0.xpi',
    strictMinVersion: '142.0'
  });

  assert.equal(added.addons['roomy-firefox@beroberobaa.github.io'].updates.length, 1);

  const updated = upsertUpdateEntry(added, {
    id: 'roomy-firefox@beroberobaa.github.io',
    version: '4.0.0',
    updateLink: 'https://example.com/v4.0.0-fixed.xpi',
    strictMinVersion: '142.0'
  });

  const updates = updated.addons['roomy-firefox@beroberobaa.github.io'].updates;
  assert.equal(updates.length, 1);
  assert.equal(updates[0].update_link, 'https://example.com/v4.0.0-fixed.xpi');
});
